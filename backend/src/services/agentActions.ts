import fs from "fs";
import path from "path";
import { Prisma, Priority } from "@prisma/client";
import { prisma } from "../db";
import { audit } from "../audit";
import { HttpError } from "../http";
import { MODEL_RE } from "./claude";
import { runScript, sq } from "./exec";
import { startJob } from "./jobs";
import { OpsActor, retryTask } from "./ops";
import { projectBusy, requireWorkspace, safeResolve, workspaceExists } from "./workspace";

/**
 * Backend side of the agents' chat actions (the ```devenum-actions block parsed by devenum-bot). The bot enforces
 * which role may use which action; this module enforces everything that must hold no matter who asks:
 * - nothing here merges, pushes, deploys or deletes — those stay behind the CEO's own buttons;
 * - task edits can never move work past the approval gate (no DONE / AWAITING_APPROVAL / IN_PROGRESS writes);
 * - documents are confined to <workspace>/docs/**.md and may not contain secrets;
 * - workspace checks are a fixed allow-list of commands, run as the unprivileged workspace user.
 * Every action is audit-logged with the Discord user and the agent it came through (context.viaAgent).
 */
const log = (a: OpsActor, action: string, target: string, details: Prisma.InputJsonObject = {}) =>
  audit(a.actorType, a.actorId, action, target, { ...details, ...(a.context ?? {}) });

async function projectOr404(id: number) {
  const p = await prisma.project.findUnique({ where: { id } });
  if (!p) throw new HttpError(404, `Project #${id} not found`);
  return p;
}

/* ---------- secrets ---------- */

const SECRET_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, /\bsk-[A-Za-z0-9_-]{24,}\b/g, /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, /\bAIza[0-9A-Za-z_-]{30,}\b/g, /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b[MN][A-Za-z\d]{23,25}\.[\w-]{6}\.[\w-]{27,}\b/g, // Discord bot tokens
  /\b(mysql|postgres(ql)?|mongodb(\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/gi,
];
export const containsSecret = (s: string) => SECRET_PATTERNS.some(re => { re.lastIndex = 0; return re.test(s); });
/** Masks token-looking strings and the platform's own secrets in command output before it leaves the backend. */
export function redactSecrets(s: string) {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  for (const k of ["GITHUB_TOKEN", "BOT_SERVICE_TOKEN", "JWT_SECRET", "DATABASE_URL"]) {
    const v = process.env[k]?.trim();
    if (v && v.length >= 8) out = out.split(v).join("[REDACTED]");
  }
  return out;
}

/* ---------- tasks ---------- */

const LOCKED = ["IN_PROGRESS", "AWAITING_APPROVAL", "IN_REVIEW", "DONE"];
export interface TaskPatch { status?: "BACKLOG" | "READY" | "BLOCKED"; priority?: Priority; title?: string; description?: string; agentSlug?: string; note?: string; ownerSlug?: string }

async function taskOr404(id: number, ownerSlug?: string) {
  const t = await prisma.task.findUnique({ where: { id }, include: { assignedAgent: { select: { slug: true, name: true } }, project: { select: { id: true, name: true } } } });
  if (!t) throw new HttpError(404, `Task #${id} not found`);
  if (ownerSlug && t.assignedAgent?.slug !== ownerSlug) throw new HttpError(403, `Task #${id} is assigned to ${t.assignedAgent?.slug ?? "nobody"}, not to ${ownerSlug}`);
  return t;
}

/** Edits a task that is not running and not past the approval gate. Status can only become BACKLOG, READY or BLOCKED. */
export async function updateTaskFromChat(id: number, b: TaskPatch, a: OpsActor) {
  const t = await taskOr404(id, b.ownerSlug);
  if (LOCKED.includes(t.status)) throw new HttpError(409, `Task #${id} is ${t.status} and cannot be changed from chat${t.status === "IN_PROGRESS" ? " (pause the agent first)" : t.status === "AWAITING_APPROVAL" ? " (the CEO decides its proposal)" : ""}`);
  const agent = b.agentSlug ? await prisma.agent.findUnique({ where: { slug: b.agentSlug } }) : null;
  if (b.agentSlug && !agent) throw new HttpError(404, `No agent "${b.agentSlug}"`);
  const requeue = b.status === "READY" && t.status !== "READY";
  const data: Prisma.TaskUncheckedUpdateInput = {
    ...(b.status ? { status: b.status } : {}), ...(b.priority ? { priority: b.priority } : {}), ...(b.title ? { title: b.title.slice(0, 200) } : {}),
    ...(b.description ? { description: b.description.slice(0, 10000) } : {}), ...(agent ? { assignedAgentId: agent.id } : {}),
    ...(b.note ? { outputSummary: b.note.slice(0, 2000) } : {}),
    ...(requeue ? { queuedAt: new Date(), startedAt: null, completedAt: null, approvedAt: null } : {}),
  };
  if (!Object.keys(data).length) throw new HttpError(400, "Nothing to update");
  const u = await prisma.task.update({ where: { id }, data });
  await log(a, "TASK_UPDATED", `task:${id}`, { changed: Object.keys(data), before: { status: t.status, priority: t.priority, agent: t.assignedAgent?.slug ?? null } });
  return { id, title: u.title, status: u.status, priority: u.priority, previousStatus: t.status, agent: agent?.slug ?? t.assignedAgent?.slug ?? null, project: t.project };
}

/**
 * "Cancel" = take the task out of the queue (BACKLOG) with a note. Nothing is deleted — deleting stays a CEO
 * action — and running / awaiting-approval tasks are refused so the approval gate is never side-stepped.
 */
export async function cancelTask(id: number, reason: string, a: OpsActor) {
  const t = await taskOr404(id);
  if (LOCKED.includes(t.status)) throw new HttpError(409, `Task #${id} is ${t.status} — ${t.status === "IN_PROGRESS" ? "pause its agent to stop the run" : t.status === "AWAITING_APPROVAL" ? "reject its proposal instead" : "it cannot be cancelled"}`);
  if (t.status === "BACKLOG") throw new HttpError(409, `Task #${id} is already in the backlog (not queued)`);
  const open = await prisma.task.findMany({ where: { projectId: t.projectId, status: { not: "DONE" }, id: { not: id } }, select: { id: true, dependencies: true } });
  const dependents = open.filter(d => Array.isArray(d.dependencies) && (d.dependencies as unknown[]).includes(id)).map(d => d.id);
  await prisma.task.update({ where: { id }, data: { status: "BACKLOG", outputSummary: `Cancelled from chat: ${reason}`.slice(0, 2000) } });
  await log(a, "TASK_CANCELLED", `task:${id}`, { previousStatus: t.status, reason: reason.slice(0, 500), dependents });
  return { id, title: t.title, previousStatus: t.status, status: "BACKLOG", dependents, project: t.project };
}

export async function retryTaskFromChat(id: number, ownerSlug: string | undefined, a: OpsActor) {
  await taskOr404(id, ownerSlug);
  return retryTask(id, a);
}

/* ---------- agents ---------- */

export async function setAgentPaused(slug: string, paused: boolean, a: OpsActor) {
  const agent = await prisma.agent.findUnique({ where: { slug } });
  if (!agent) throw new HttpError(404, `No agent "${slug}"`);
  if (agent.status === "DISABLED") throw new HttpError(409, `${agent.name} is disabled — only the CEO can enable it in the portal`);
  if (paused && agent.status === "PAUSED") throw new HttpError(409, `${agent.name} is already paused`);
  if (!paused && agent.status !== "PAUSED") throw new HttpError(409, `${agent.name} is not paused (${agent.status})`);
  // Same transitions as the portal: the worker cancels a paused agent's run and re-queues its task.
  const next = paused ? "PAUSED" : agent.currentTaskId ? "RUNNING" : "AVAILABLE";
  await prisma.agent.update({ where: { id: agent.id }, data: { status: next } });
  await log(a, paused ? "AGENT_PAUSE" : "AGENT_RESUME", `agent:${slug}`, { from: agent.status, to: next });
  return { slug, name: agent.name, from: agent.status, status: next };
}

export async function setAgentModel(slug: string, model: string, a: OpsActor) {
  if (!MODEL_RE.test(model)) throw new HttpError(400, "Use opus, sonnet, haiku or a full claude-* model ID");
  const agent = await prisma.agent.findUnique({ where: { slug } });
  if (!agent) throw new HttpError(404, `No agent "${slug}"`);
  await prisma.agent.update({ where: { id: agent.id }, data: { model } });
  await log(a, "AGENT_UPDATED", `agent:${slug}`, { changed: ["model"], before: { model: agent.model }, after: { model } });
  return { slug, name: agent.name, from: agent.model, model };
}

/* ---------- project documents ---------- */

const DOC_PATH_RE = /^docs\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,80}\/){0,4}[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.md$/;
const MAX_DOC = 200 * 1024;

/**
 * Saves a Markdown document under <workspace>/docs/ and commits just that file to main, authored by the agent.
 * Documentation only: the path is confined to docs/**.md, so no code, config or secret file can be written this way.
 */
export async function saveProjectDoc(projectId: number, d: { path: string; content: string; agentSlug: string }, a: OpsActor) {
  const project = await projectOr404(projectId);
  const agent = await prisma.agent.findUnique({ where: { slug: d.agentSlug } });
  if (!agent) throw new HttpError(404, `No agent "${d.agentSlug}"`);
  const rel0 = d.path.trim().replace(/\\/g, "/").replace(/^\.?\/+/, "");
  const wanted = rel0.startsWith("docs/") ? rel0 : `docs/${rel0}`;
  if (!DOC_PATH_RE.test(wanted) || wanted.includes("..")) throw new HttpError(400, "Documents must be Markdown files under docs/ (e.g. docs/architecture/api-contract.md)");
  if (!d.content.trim()) throw new HttpError(400, "The document is empty");
  if (Buffer.byteLength(d.content) > MAX_DOC) throw new HttpError(413, "Document too large (200 KB max)");
  if (containsSecret(d.content)) throw new HttpError(400, "The document appears to contain a secret (token, key or credentialed URL) — remove it and refer to the variable name instead");
  const ws = requireWorkspace(project.slug);
  const { rel } = safeResolve(ws, wanted);
  if (project.isFrozen) throw new HttpError(409, "This project is frozen by the CEO");
  if (await projectBusy(projectId)) throw new HttpError(409, "An agent run is using this workspace right now — try again when it finishes");
  const branch = (await runScript(`cd ${sq(ws)} && git rev-parse --abbrev-ref HEAD`, { timeoutMs: 20_000 })).stdout.trim();
  if (branch !== "main") throw new HttpError(409, `Workspace is on ${branch}, not main — try again in a moment`);
  const name = `Devenum ${agent.name}`.replace(/[^\w .@-]/g, "").slice(0, 60);
  const script = [
    `cd ${sq(ws)}`, `mkdir -p "$(dirname ${sq(rel)})"`, `cat > ${sq(rel)}`, `git add -- ${sq(rel)}`,
    `if git diff --cached --quiet; then echo NOCHANGE; else git -c user.name=${sq(name)} -c user.email=${sq(`${agent.slug}@devenum.local`)} commit -q -m ${sq(`docs: ${rel} (${agent.slug}, from chat)`)} -- ${sq(rel)} && git rev-parse --short HEAD; fi`,
  ].join(" && ");
  const res = await runScript(script, { input: d.content.endsWith("\n") ? d.content : `${d.content}\n`, timeoutMs: 60_000 });
  if (res.code !== 0) throw new HttpError(500, `Save failed: ${redactSecrets(res.stderr || res.stdout).trim().slice(-300)}`);
  const out = res.stdout.trim();
  const commit = out === "NOCHANGE" ? null : out.split("\n").pop() ?? null;
  await log(a, "PROJECT_DOC_SAVED", `project:${project.slug}`, { path: rel, bytes: Buffer.byteLength(d.content), commit, agent: agent.slug });
  return { path: rel, bytes: Buffer.byteLength(d.content), committed: !!commit, commit, project: { id: project.id, name: project.name } };
}

/* ---------- workspace checks ---------- */

export const WORKSPACE_CHECKS = ["typecheck", "test", "git_status"] as const;
export type WorkspaceCheck = (typeof WORKSPACE_CHECKS)[number];
export interface CheckResult { check: WorkspaceCheck; command: string; dir: string; branch: string; exitCode: number | null; passed: boolean; skipped: boolean; timedOut: boolean; ms: number; output: string; project: { id: number; name: string } }

/** Runs one allow-listed check in the workspace (or a sub-package of it) as the workspace user and returns the real output. */
export async function workspaceCheckJob(projectId: number, check: WorkspaceCheck, dir: string | undefined, a: OpsActor) {
  const project = await projectOr404(projectId);
  const ws = requireWorkspace(project.slug);
  let cwd = ws, relDir = ".";
  if (dir && dir.trim() && dir.trim() !== ".") {
    const r = safeResolve(ws, dir.trim());
    if (!fs.existsSync(r.abs) || !fs.statSync(r.abs).isDirectory()) throw new HttpError(404, `No directory "${r.rel}" in the workspace`);
    cwd = r.abs; relDir = r.rel;
  }
  return startJob<CheckResult>("workspace-check", async progress => {
    const base = { check, dir: relDir, project: { id: project.id, name: project.name } };
    const branch = (await runScript(`cd ${sq(ws)} && git rev-parse --abbrev-ref HEAD`, { timeoutMs: 20_000 })).stdout.trim() || "unknown";
    let command: string, timeoutMs = 30_000;
    if (check === "git_status") command = "git status --short --branch && git log -n 5 --oneline";
    else {
      const script = check === "typecheck" ? "typecheck" : "test";
      let scripts: Record<string, string> = {};
      try { scripts = (JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {}; }
      catch { return { ...base, command: `npm run ${script}`, branch, exitCode: null, passed: false, skipped: true, timedOut: false, ms: 0, output: `No readable package.json in ${relDir} — nothing was run.` }; }
      if (!scripts[script]) return { ...base, command: `npm run ${script}`, branch, exitCode: null, passed: false, skipped: true, timedOut: false, ms: 0, output: `package.json in ${relDir} has no "${script}" script — nothing was run. Available scripts: ${Object.keys(scripts).join(", ") || "none"}.` };
      if (!fs.existsSync(path.join(cwd, "node_modules"))) return { ...base, command: `npm run ${script}`, branch, exitCode: null, passed: false, skipped: true, timedOut: false, ms: 0, output: `Dependencies are not installed in ${relDir} (no node_modules) — nothing was run. Start a preview or run a task first.` };
      command = check === "typecheck" ? "npm run typecheck" : "npm test";
      timeoutMs = Number(process.env.WORKSPACE_CHECK_TIMEOUT_MS || 240_000);
    }
    progress(`Running \`${command}\` in ${project.slug}${relDir === "." ? "" : `/${relDir}`}…`);
    const r = await runScript(`cd ${sq(cwd)} && export CI=1 NO_COLOR=1 FORCE_COLOR=0 && ${command} 2>&1 </dev/null`, { timeoutMs });
    // eslint-disable-next-line no-control-regex
    const output = redactSecrets(`${r.stdout}${r.stderr}`).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim().slice(-6000) || "(no output)";
    await log(a, "WORKSPACE_CHECK_RUN", `project:${project.slug}`, { check, dir: relDir, branch, exitCode: r.code, timedOut: r.timedOut, ms: r.ms });
    return { ...base, command, branch, exitCode: r.code, passed: r.code === 0 && !r.timedOut, skipped: false, timedOut: r.timedOut, ms: r.ms, output };
  });
}

/* ---------- project audit ---------- */

/** Read-only health audit of one project from the database and its workspace. Changes nothing. */
export async function auditProject(projectId: number, a: OpsActor) {
  const project = await projectOr404(projectId);
  const [tasks, proposals, failedRuns, decisions] = await Promise.all([
    prisma.task.findMany({ where: { projectId }, orderBy: { id: "asc" }, include: { assignedAgent: { select: { slug: true, status: true } } } }),
    prisma.proposal.findMany({ where: { projectId, status: "PENDING" }, orderBy: { id: "asc" }, select: { id: true, riskLevel: true, createdAt: true, expiresAt: true, taskId: true, qaReport: true } }),
    prisma.agentRun.count({ where: { task: { projectId }, status: { in: ["FAILED", "TIMED_OUT"] }, startedAt: { gt: new Date(Date.now() - 7 * 86400_000) } } }),
    prisma.projectDecision.count({ where: { projectId } }),
  ]);
  const counts: Record<string, number> = {};
  for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
  const done = new Set(tasks.filter(t => t.status === "DONE").map(t => t.id));
  const known = new Set(tasks.map(t => t.id));
  const findings: { severity: "HIGH" | "MEDIUM" | "LOW"; message: string }[] = [];
  const add = (severity: "HIGH" | "MEDIUM" | "LOW", message: string) => findings.push({ severity, message });

  if (project.isFrozen) add("MEDIUM", "Project is FROZEN — the worker skips its tasks and holds its merges.");
  for (const t of tasks) {
    const deps = Array.isArray(t.dependencies) ? (t.dependencies as unknown[]).map(Number).filter(Number.isInteger) : [];
    if (t.status === "BLOCKED") add("HIGH", `Task #${t.id} "${t.title.slice(0, 70)}" is BLOCKED${t.outputSummary ? `: ${t.outputSummary.replace(/\s+/g, " ").slice(0, 140)}` : ""}`);
    if (t.status === "NEEDS_RETRY") add("HIGH", `Task #${t.id} "${t.title.slice(0, 70)}" timed out and NEEDS_RETRY.`);
    if (t.status === "READY") {
      const waiting = deps.filter(d => !done.has(d));
      const missing = waiting.filter(d => !known.has(d));
      if (missing.length) add("HIGH", `Task #${t.id} depends on task(s) ${missing.map(d => `#${d}`).join(", ")} that no longer exist in this project — it can never start.`);
      else if (waiting.length) add("LOW", `Task #${t.id} is READY but waits for ${waiting.map(d => `#${d}`).join(", ")}.`);
      if (!t.assignedAgent) add("MEDIUM", `Task #${t.id} is READY but unassigned.`);
      else if (["PAUSED", "DISABLED", "FAILED", "BLOCKED"].includes(t.assignedAgent.status)) add("MEDIUM", `Task #${t.id} is READY but its agent ${t.assignedAgent.slug} is ${t.assignedAgent.status}.`);
    }
    if (t.status === "IN_PROGRESS" && t.startedAt && Date.now() - t.startedAt.getTime() > 2 * 3600_000) add("MEDIUM", `Task #${t.id} has been IN_PROGRESS for ${Math.round((Date.now() - t.startedAt.getTime()) / 3600_000)} h.`);
  }
  for (const p of proposals) {
    const hours = Math.round((Date.now() - p.createdAt.getTime()) / 3600_000);
    const qa = p.qaReport as { status?: string; score?: number } | null;
    add(hours >= 12 ? "MEDIUM" : "LOW", `Proposal #${p.id} (${p.riskLevel} risk${p.taskId ? `, task #${p.taskId}` : ""}${qa?.status ? `, QA ${qa.status} ${qa.score ?? "?"}/100` : ""}) has waited ${hours} h for CEO approval.`);
  }
  if (failedRuns) add("MEDIUM", `${failedRuns} failed or timed-out agent run(s) in the last 7 days.`);
  if (!decisions) add("LOW", "No pinned decisions yet — stack and architecture choices are not locked in.");

  let workspace: { exists: boolean; branch?: string; dirtyFiles?: number; lastCommit?: string } = { exists: workspaceExists(project.slug) };
  if (workspace.exists) {
    const ws = requireWorkspace(project.slug);
    const r = await runScript(`cd ${sq(ws)} && git rev-parse --abbrev-ref HEAD && git status --porcelain | wc -l && git log -n 1 --date=short --pretty=format:'%h %ad %s'`, { timeoutMs: 20_000 });
    const [branch, dirty, ...last] = r.stdout.trim().split("\n");
    workspace = { exists: true, branch, dirtyFiles: Number(dirty) || 0, lastCommit: last.join(" ").slice(0, 160) };
    const busy = await projectBusy(projectId);
    if (branch !== "main" && !busy) add("MEDIUM", `Workspace is on branch ${branch} although no agent run is active.`);
    if (workspace.dirtyFiles && !busy) add("LOW", `Workspace has ${workspace.dirtyFiles} uncommitted file(s) while no agent run is active.`);
    if (!project.githubRepoUrl) add("LOW", "Not pushed to GitHub yet.");
  } else if (tasks.length) add("LOW", "Workspace is not initialised yet (created when the first task runs).");

  const order = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  findings.sort((x, y) => order[x.severity] - order[y.severity]);
  await log(a, "PROJECT_AUDITED", `project:${project.slug}`, { findings: findings.length, high: findings.filter(f => f.severity === "HIGH").length });
  return {
    project: { id: project.id, name: project.name, slug: project.slug, status: project.status, progressPercent: project.progressPercent, isFrozen: project.isFrozen },
    tasks: { total: tasks.length, byStatus: counts }, pendingProposals: proposals.length, pinnedDecisions: decisions, failedRuns7d: failedRuns, workspace, findings,
  };
}
