import type { Attachment } from "discord.js";
import { ApiError } from "./api";
import type { ActiveProjectRef, Actor, AgentRow, BackendApi, ChatTurn, TeamPlan } from "./api";
import { downloadAttachments } from "./attachments";

/** Short-term memory per channel + agent (last 10 messages) for Discord chat; the backend runs the actual Claude call. */
const HISTORY_LIMIT = 10;
const history = new Map<string, ChatTurn[]>();

function remember(key: string, turn: ChatTurn) {
  const h = history.get(key) ?? [];
  h.push({ ...turn, content: turn.content.slice(0, 2000) });
  while (h.length > HISTORY_LIMIT) h.shift();
  history.set(key, h);
}

/* ------------------------------------------------------------------ role permissions */

/**
 * Structured actions an agent can request from a conversation by appending a ```devenum-actions block to its reply.
 * The model only *asks*: this module checks every action against the agent's role, runs the permitted ones through
 * the backend's bot API as the CEO who is chatting (audit-logged with the agent's slug), strips the raw JSON from
 * the Discord message and appends an Execution Summary with what really happened.
 *
 * Approval gates are never bypassed: nothing here merges, deploys or deletes, and TRIGGER_GITHUB_PUSH only puts the
 * CEO's own push buttons under the reply.
 */
export const ACTION_TYPES = [
  "CREATE_PROJECT", "CREATE_TASK", "HANDOFF_TO_AGENT", "UPDATE_TASK", "RETRY_TASK", "CANCEL_TASK", "PAUSE_OR_RESUME_AGENT",
  "UPDATE_AGENT_MODEL", "PIN_DECISION", "TRIGGER_GITHUB_PUSH", "AUDIT_PROJECT", "SAVE_PROJECT_DOC", "RUN_WORKSPACE_CHECK",
] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

type RoleGroup = "pm" | "design" | "engineering" | "quality" | "research";
const ENGINEERS = ["backend-developer", "frontend-developer", "devops-engineer", "mobile-developer", "game-developer"];
const ROLE_GROUP: Record<string, RoleGroup> = {
  "project-manager": "pm",
  "software-architect": "design", "ui-ux-designer": "design",
  ...Object.fromEntries(ENGINEERS.map(s => [s, "engineering" as const])),
  "qa-engineer": "quality", "security-engineer": "quality",
  "executive-assistant": "research", "research-analyst": "research",
};

interface RolePolicy {
  actions: ActionType[];
  /** Agents this role may assign tasks to ("any" = every enabled agent). */
  assignees: string[] | "any";
  /** RETRY_TASK / UPDATE_TASK limited to tasks assigned to the agent itself, and UPDATE_TASK to blocked/ready + note. */
  ownTasksOnly: boolean;
}
const POLICY: Record<RoleGroup, RolePolicy> = {
  pm: {
    actions: ["CREATE_PROJECT", "CREATE_TASK", "UPDATE_TASK", "RETRY_TASK", "CANCEL_TASK", "PAUSE_OR_RESUME_AGENT", "UPDATE_AGENT_MODEL", "PIN_DECISION", "TRIGGER_GITHUB_PUSH", "AUDIT_PROJECT"],
    assignees: "any", ownTasksOnly: false,
  },
  design: { actions: ["SAVE_PROJECT_DOC", "CREATE_TASK", "PIN_DECISION"], assignees: ENGINEERS, ownTasksOnly: true },
  engineering: {
    actions: ["CREATE_TASK", "HANDOFF_TO_AGENT", "RETRY_TASK", "UPDATE_TASK", "AUDIT_PROJECT"],
    assignees: [...ENGINEERS, "software-architect", "ui-ux-designer", "qa-engineer", "security-engineer"], ownTasksOnly: true,
  },
  quality: { actions: ["RUN_WORKSPACE_CHECK", "CREATE_TASK"], assignees: ["backend-developer", "frontend-developer"], ownTasksOnly: true },
  research: { actions: ["SAVE_PROJECT_DOC", "CREATE_TASK", "PIN_DECISION"], assignees: ["project-manager", "software-architect"], ownTasksOnly: true },
};
export const policyFor = (slug: string): RolePolicy | null => (ROLE_GROUP[slug] ? POLICY[ROLE_GROUP[slug]] : null);

const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
const CHECKS = ["typecheck", "test", "git_status"];
const MAX_ACTIONS = 8;

const ACTION_DOC: Record<ActionType, (p: RolePolicy) => string> = {
  CREATE_PROJECT: () => `{"type":"CREATE_PROJECT","name":"...","category":"WEB|MOBILE_APP|GAME","description":"..."} — creates a new project; later actions in the same block default to it.`,
  CREATE_TASK: p => `{"type":"CREATE_TASK","projectId":12,"agent":"<slug>","title":"...","description":"scope + acceptance criteria","priority":"LOW|MEDIUM|HIGH|CRITICAL","dependencies":[41]} — queues a READY task. You may assign to: ${p.assignees === "any" ? "any enabled agent" : p.assignees.join(", ")}.`,
  HANDOFF_TO_AGENT: p => `{"type":"HANDOFF_TO_AGENT","projectId":12,"agent":"<slug>","title":"...","description":"what you need","context":"what you already know / files involved","priority":"MEDIUM"} — hands work to a teammate as a READY task (${p.assignees === "any" ? "any enabled agent" : p.assignees.join(", ")}).`,
  UPDATE_TASK: p => p.ownTasksOnly
    ? `{"type":"UPDATE_TASK","taskId":41,"status":"BLOCKED|READY","note":"why"} — only tasks assigned to you; only blocked/ready.`
    : `{"type":"UPDATE_TASK","taskId":41,"status":"BACKLOG|READY|BLOCKED","priority":"HIGH","agent":"<slug to reassign>","title":"...","description":"...","note":"why"} — any field is optional; running, awaiting-approval and done tasks cannot be changed.`,
  RETRY_TASK: p => `{"type":"RETRY_TASK","taskId":41} — re-queues a NEEDS_RETRY / BLOCKED / BACKLOG task${p.ownTasksOnly ? " assigned to you" : ""}.`,
  CANCEL_TASK: () => `{"type":"CANCEL_TASK","taskId":41,"reason":"..."} — takes a queued/blocked task out of the queue (moves it to BACKLOG; nothing is deleted).`,
  PAUSE_OR_RESUME_AGENT: () => `{"type":"PAUSE_OR_RESUME_AGENT","agent":"<slug>","action":"pause|resume"} — pausing stops that agent's current run and re-queues its task.`,
  UPDATE_AGENT_MODEL: () => `{"type":"UPDATE_AGENT_MODEL","agent":"<slug>","model":"opus|sonnet|haiku"} — switches the agent's Claude model.`,
  PIN_DECISION: () => `{"type":"PIN_DECISION","projectId":12,"title":"...","decision":"the canonical rule","rationale":"why"} — pins a decision every agent must follow on that project. Only pin what the CEO has actually decided or just approved in this conversation.`,
  TRIGGER_GITHUB_PUSH: () => `{"type":"TRIGGER_GITHUB_PUSH","projectId":12} — asks the CEO to confirm a push of main to GitHub (shows them the push buttons; you can never push yourself).`,
  AUDIT_PROJECT: () => `{"type":"AUDIT_PROJECT","projectId":12} — runs a real read-only health audit (stuck/blocked tasks, waiting approvals, failed runs, workspace state) and shows the findings.`,
  SAVE_PROJECT_DOC: () => `{"type":"SAVE_PROJECT_DOC","projectId":12,"path":"docs/architecture/api-contract.md","content":"# Full Markdown document..."} — writes the Markdown file under the workspace's docs/ folder and commits it. Markdown under docs/ only; never put secrets in it.`,
  RUN_WORKSPACE_CHECK: () => `{"type":"RUN_WORKSPACE_CHECK","projectId":12,"check":"typecheck|test|git_status","dir":"optional sub-folder with its own package.json"} — runs npm run typecheck / npm test / git status in the project workspace and shows the real output.`,
};

/** Prompt section telling this agent which actions it has; undefined for roles without actions. */
export function actionsGuide(slug: string): string | undefined {
  const p = policyFor(slug);
  if (!p) return undefined;
  return `## ACTIONS YOU CAN EXECUTE (${slug})
You are not a chatbot that only describes work: when the CEO asks for something below, or clearly agrees to it, request it by appending exactly one fenced block AFTER your normal reply:
\`\`\`devenum-actions
[{"type":"...", ...}, {"type":"...", ...}]
\`\`\`
Available to your role:
${p.actions.map(a => `- ${ACTION_DOC[a](p)}`).join("\n")}
Rules:
- The block must be a valid JSON array (max ${MAX_ACTIONS} actions; escape newlines inside strings as \\n). "projectId" may be omitted to mean the ACTIVE PROJECT. Use only real ids and slugs from the live state above.
- The platform validates each action against your role, executes it after your reply, removes the block from the message and appends an Execution Summary with the real results (ids, output, errors). So write "I'm creating…" / "I'm running…", never claim an outcome or invent output; results of earlier actions appear in the conversation history.
- Any other action type, or one outside your role, is rejected — if the CEO needs it, name the teammate who can do it (the Project Manager has full operational control).
- No block when the CEO is only asking a question or chatting. Never use actions to work around an approval: merges, deploys, pushes and deletions are always the CEO's own click.`;
}

/* ------------------------------------------------------------------ parsing */

type Raw = Record<string, unknown>;
const FENCE = /```\s*devenum-actions\s*([\s\S]*?)```/gi;
const OPEN_FENCE = /```\s*devenum-actions[\s\S]*$/i;

/** Extracts every devenum-actions block and returns the reply without them. */
export function parseActions(text: string): { reply: string; actions: Raw[]; errors: string[] } {
  const actions: Raw[] = [], errors: string[] = [];
  let reply = text.replace(FENCE, (_m, body: string) => {
    try {
      const j: unknown = JSON.parse(body.trim());
      const list = Array.isArray(j) ? j : j && typeof j === "object" && Array.isArray((j as Raw).actions) ? (j as Raw).actions as unknown[] : [j];
      for (const a of list) {
        if (a && typeof a === "object" && !Array.isArray(a)) actions.push(a as Raw);
        else errors.push("an entry in the action block was not an object");
      }
    } catch { errors.push("the action block was not valid JSON — nothing in it was executed"); }
    return "";
  });
  if (OPEN_FENCE.test(reply)) { reply = reply.replace(OPEN_FENCE, ""); errors.push("the action block was cut off — nothing in it was executed"); }
  return { reply: reply.replace(/\n{3,}/g, "\n\n").trim(), actions, errors };
}

/* ------------------------------------------------------------------ execution */

export interface ActionResult { type: string; status: "ok" | "failed" | "denied" | "pending"; text: string; detail?: string }
interface ExecContext { api: BackendApi; slug: string; agent: AgentRow | undefined; agents: AgentRow[]; actor: Actor; author: string; projectId: number | null; githubEnabled: boolean; confirmPush: number[] }

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : typeof v === "number" ? String(v) : "");
const pick = (a: Raw, ...keys: string[]) => keys.map(k => a[k]).find(v => v !== undefined && v !== null && v !== "");
const num = (v: unknown) => { const n = typeof v === "number" ? v : typeof v === "string" && /^#?\d{1,9}$/.test(v.trim()) ? Number(v.trim().replace("#", "")) : NaN; return Number.isInteger(n) && n > 0 ? n : null; };
/** One line of user-visible text: no newlines, backticks, or mention/markdown tricks from model-supplied strings. */
const plain = (s: string, max = 90) => { const t = s.replace(/[`*_~|>\n\r]+/g, " ").replace(/@/g, "@​").replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
const plainType = (a: Raw) => str(pick(a, "type", "action_type", "actionType"), 40).toUpperCase().replace(/[^A-Z0-9_]+/g, "_") || "ACTION";

class Denied extends Error {}
class Invalid extends Error {}

function projectOf(a: Raw, c: ExecContext): number {
  const id = num(pick(a, "projectId", "project_id", "project")) ?? c.projectId;
  if (!id) throw new Invalid("no projectId given and there is no active project");
  return id;
}
function taskOf(a: Raw): number {
  const id = num(pick(a, "taskId", "task_id", "task", "id"));
  if (!id) throw new Invalid("taskId is missing");
  return id;
}
function assigneeOf(a: Raw, c: ExecContext, policy: RolePolicy): AgentRow {
  const slug = str(pick(a, "agent", "agentSlug", "agent_slug", "assignee", "to"), 60).toLowerCase();
  const target = c.agents.find(x => x.slug === slug);
  if (!target) throw new Invalid(`unknown agent "${plain(slug, 40)}"`);
  if (target.status === "DISABLED") throw new Invalid(`${target.name} is disabled`);
  if (policy.assignees !== "any" && !policy.assignees.includes(slug)) throw new Denied(`${c.agent?.name ?? c.slug} may only assign tasks to ${policy.assignees.join(", ")}`);
  return target;
}
const priorityOf = (a: Raw) => { const p = str(a.priority, 12).toUpperCase(); return PRIORITIES.includes(p) ? p : "MEDIUM"; };
const provenance = (c: ExecContext, verb: string) => `\n\n---\n${verb} by the ${c.agent?.name ?? c.slug} in a Discord conversation with ${c.author}.`;

async function runOne(type: ActionType, a: Raw, c: ExecContext, policy: RolePolicy): Promise<ActionResult> {
  const { api, actor } = c;
  const ok = (text: string, detail?: string): ActionResult => ({ type, status: "ok", text, detail });
  switch (type) {
    case "CREATE_PROJECT": {
      const name = str(a.name, 120), category = str(a.category, 20).toUpperCase() || "WEB";
      if (name.length < 2) throw new Invalid("name is missing");
      if (!["WEB", "MOBILE_APP", "GAME"].includes(category)) throw new Invalid("category must be WEB, MOBILE_APP or GAME");
      const p = await api.createProject({ name, category, description: str(a.description, 5000) }, actor);
      c.projectId = p.id;
      return ok(`project #${p.id} "${plain(p.name)}" created (${category})`);
    }
    case "CREATE_TASK":
    case "HANDOFF_TO_AGENT": {
      const target = assigneeOf(a, c, policy);
      const title = str(a.title, 170);
      if (title.length < 2) throw new Invalid("title is missing");
      const handoff = type === "HANDOFF_TO_AGENT";
      if (handoff && target.slug === c.slug) throw new Invalid("you cannot hand a task off to yourself");
      const context = str(pick(a, "context", "notes"), 3000);
      const description = `${str(a.description, 6000) || title}${context ? `\n\nContext from ${c.agent?.name ?? c.slug}:\n${context}` : ""}${provenance(c, handoff ? "Handed off" : "Requested")}`;
      const deps = Array.isArray(a.dependencies) ? a.dependencies.map(num).filter((n): n is number => !!n).slice(0, 20) : [];
      const t = await api.createTask({ projectId: projectOf(a, c), title: handoff ? `Handoff from ${c.agent?.name ?? c.slug}: ${title}`.slice(0, 200) : title, agentSlug: target.slug, priority: priorityOf(a), description, dependencies: deps }, actor);
      return ok(`task #${t.id} "${plain(t.title)}" → ${t.assignedAgent.name} (${t.status}, ${t.priority}) in ${plain(t.project.name, 50)}${t.assignedAgent.status === "PAUSED" ? " — note: that agent is paused" : ""}`);
    }
    case "UPDATE_TASK": {
      const status = str(a.status, 12).toUpperCase() || undefined, note = str(pick(a, "note", "reason"), 2000) || undefined;
      if (policy.ownTasksOnly) {
        if (!status || !["BLOCKED", "READY"].includes(status)) throw new Denied("you can only mark your own task BLOCKED or READY");
        const t = await api.updateTask(taskOf(a), { status, note, ownerSlug: c.slug }, actor);
        return ok(`task #${t.id} "${plain(t.title)}" ${t.previousStatus} → ${t.status}`);
      }
      if (status && !["BACKLOG", "READY", "BLOCKED"].includes(status)) throw new Invalid("status can only be set to BACKLOG, READY or BLOCKED — DONE is reached only through CEO approval");
      const priority = a.priority ? priorityOf(a) : undefined;
      const reassign = pick(a, "agent", "agentSlug", "agent_slug", "assignee") ? assigneeOf(a, c, policy).slug : undefined;
      const t = await api.updateTask(taskOf(a), { status, priority, note, agentSlug: reassign, title: str(a.title, 200) || undefined, description: str(a.description, 10000) || undefined }, actor);
      return ok(`task #${t.id} "${plain(t.title)}" updated — ${t.previousStatus !== t.status ? `${t.previousStatus} → ${t.status}` : t.status}, ${t.priority}${t.agent ? `, ${t.agent}` : ""}`);
    }
    case "RETRY_TASK": {
      const t = await api.retryOwnTask(taskOf(a), policy.ownTasksOnly ? c.slug : undefined, actor);
      return ok(`task #${t.id} "${plain(t.title)}" re-queued (READY)`);
    }
    case "CANCEL_TASK": {
      const t = await api.cancelTask(taskOf(a), str(a.reason, 500) || "No reason given", actor);
      return ok(`task #${t.id} "${plain(t.title)}" taken out of the queue (${t.previousStatus} → BACKLOG)${t.dependents.length ? ` — task(s) ${t.dependents.map(d => `#${d}`).join(", ")} depend on it and will wait` : ""}`);
    }
    case "PAUSE_OR_RESUME_AGENT": {
      const slug = str(pick(a, "agent", "agentSlug", "agent_slug"), 60).toLowerCase(), action = str(pick(a, "action", "state"), 10).toLowerCase();
      if (!c.agents.some(x => x.slug === slug)) throw new Invalid(`unknown agent "${plain(slug, 40)}"`);
      if (!["pause", "resume"].includes(action)) throw new Invalid(`action must be "pause" or "resume"`);
      const r = await api.pauseAgent(slug, action === "pause", actor);
      return ok(`${r.name} ${action === "pause" ? "paused" : "resumed"} (${r.from} → ${r.status})`);
    }
    case "UPDATE_AGENT_MODEL": {
      const slug = str(pick(a, "agent", "agentSlug", "agent_slug"), 60).toLowerCase(), model = str(a.model, 70).toLowerCase();
      if (!c.agents.some(x => x.slug === slug)) throw new Invalid(`unknown agent "${plain(slug, 40)}"`);
      if (!/^(opus|sonnet|haiku|claude-[a-z0-9.-]{3,60})$/.test(model)) throw new Invalid("model must be opus, sonnet, haiku or a full claude-* model ID");
      const r = await api.setAgentModel(slug, model, actor);
      return ok(`${r.name} model ${r.from} → ${r.model}`);
    }
    case "PIN_DECISION": {
      const title = str(a.title, 190), decision = str(a.decision, 4000);
      if (title.length < 2 || decision.length < 2) throw new Invalid("title and decision are required");
      const d = await api.pinDecision(projectOf(a, c), { title, decision, rationale: str(a.rationale, 2000) || undefined }, actor);
      return ok(`decision #${d.id} "${plain(d.title)}" pinned to ${plain(d.project.name, 50)} — every agent follows it from now on`);
    }
    case "TRIGGER_GITHUB_PUSH": {
      const id = projectOf(a, c);
      if (!c.githubEnabled) return { type, status: "failed", text: "GitHub is not configured on the backend (GITHUB_TOKEN)" };
      const p = await api.project(id);
      if (!c.confirmPush.includes(id)) c.confirmPush.push(id);
      return { type, status: "pending", text: `push of "${plain(p.name, 50)}" (#${id}) to GitHub is waiting for your confirmation — use the push buttons below` };
    }
    case "AUDIT_PROJECT": {
      const r = await api.auditProject(projectOf(a, c), actor);
      const high = r.findings.filter(f => f.severity === "HIGH").length;
      const counts = Object.entries(r.tasks.byStatus).map(([k, v]) => `${v} ${k}`).join(", ") || "no tasks";
      const icon = { HIGH: "🔴", MEDIUM: "🟠", LOW: "🟡" } as const;
      const detail = [
        `${plain(r.project.name, 60)} (#${r.project.id}) · ${r.project.status} · ${r.project.progressPercent}%${r.project.isFrozen ? " · FROZEN" : ""}`,
        `Tasks: ${counts} · ${r.pendingProposals} proposal(s) waiting · ${r.pinnedDecisions} pinned decision(s) · ${r.failedRuns7d} failed run(s) in 7 days`,
        r.workspace.exists ? `Workspace: branch ${plain(r.workspace.branch ?? "?", 40)}, ${r.workspace.dirtyFiles} uncommitted file(s), last commit ${plain(r.workspace.lastCommit || "none", 120)}` : "Workspace: not initialised",
        ...(r.findings.length ? r.findings.slice(0, 12).map(f => `${icon[f.severity]} ${plain(f.message, 260)}`) : ["🟢 No issues found."]),
        ...(r.findings.length > 12 ? [`… ${r.findings.length - 12} more finding(s)`] : []),
      ].join("\n");
      return ok(`audit of "${plain(r.project.name, 50)}" — ${r.findings.length} finding(s)${high ? `, ${high} high` : ""}`, detail);
    }
    case "SAVE_PROJECT_DOC": {
      const path = str(pick(a, "path", "file", "filename"), 300), content = typeof a.content === "string" ? a.content : "";
      if (!path) throw new Invalid("path is missing");
      if (!content.trim()) throw new Invalid("content is empty");
      const r = await api.saveDoc(projectOf(a, c), { path, content, agentSlug: c.slug }, actor);
      return ok(`${plain(r.path, 120)} saved to ${plain(r.project.name, 50)} (${(r.bytes / 1024).toFixed(1)} KB${r.commit ? `, commit ${r.commit}` : ", unchanged"})`);
    }
    case "RUN_WORKSPACE_CHECK": {
      const check = str(pick(a, "check", "command"), 40).toLowerCase().replace(/^npm (run )?/, "").replace(/\s+/g, "_");
      if (!CHECKS.includes(check)) throw new Denied(`only these checks are allowed: ${CHECKS.join(", ")}`);
      const r = await api.workspaceCheck(projectOf(a, c), check, str(a.dir, 200) || undefined, actor);
      const where = `${plain(r.project.name, 40)}${r.dir !== "." ? `/${plain(r.dir, 40)}` : ""} @ ${plain(r.branch, 40)}`;
      const tail = r.output.length > 1100 ? `…${r.output.slice(-1100)}` : r.output;
      const detail = `\`\`\`\n${tail.replace(/```/g, "'''")}\n\`\`\``;
      if (r.skipped) return { type, status: "failed", text: `${r.command} in ${where} was not run — ${plain(r.output, 200)}` };
      if (r.passed) return ok(`${r.command} in ${where} passed (exit 0, ${(r.ms / 1000).toFixed(1)} s)`, detail);
      return { type, status: "failed", text: `${r.command} in ${where} ${r.timedOut ? "timed out" : `FAILED (exit ${r.exitCode})`} after ${(r.ms / 1000).toFixed(1)} s — real output below`, detail };
    }
  }
}

/** Validates each requested action against the agent's role and executes the permitted ones in order. */
export async function executeActions(raw: Raw[], c: ExecContext): Promise<ActionResult[]> {
  const policy = policyFor(c.slug);
  const results: ActionResult[] = [];
  for (const [i, a] of raw.entries()) {
    const type = str(pick(a, "type", "action_type", "actionType"), 40).toUpperCase().replace(/[\s-]+/g, "_");
    if (i >= MAX_ACTIONS) { results.push({ type: plainType(a), status: "denied", text: `skipped — at most ${MAX_ACTIONS} actions per reply` }); continue; }
    if (!(ACTION_TYPES as readonly string[]).includes(type)) { results.push({ type: plainType(a), status: "denied", text: "not a Devenum action" }); continue; }
    if (!policy || !policy.actions.includes(type as ActionType)) { results.push({ type, status: "denied", text: `not permitted for the ${plain(c.agent?.roleTitle ?? c.slug, 60)} role` }); continue; }
    try {
      results.push(await runOne(type as ActionType, a, c, policy));
    } catch (e) {
      if (e instanceof Denied) results.push({ type, status: "denied", text: e.message });
      else results.push({ type, status: "failed", text: plain(e instanceof ApiError || e instanceof Invalid ? e.message : `error: ${(e as Error).message}`, 300) });
    }
  }
  return results;
}

const ICON = { ok: "✅", failed: "❌", denied: "⛔", pending: "🔒" } as const;

/** Discord footer listing every action that was really executed (or refused), with real output where there is some. */
export function executionFooter(results: ActionResult[], errors: string[]): string {
  if (!results.length && !errors.length) return "";
  const n = (s: ActionResult["status"]) => results.filter(r => r.status === s).length;
  const tally = [n("ok") && `${n("ok")} executed`, n("pending") && `${n("pending")} awaiting your confirmation`, n("failed") && `${n("failed")} failed`, n("denied") && `${n("denied")} refused`].filter(Boolean).join(" · ");
  const lines = [`-# ⚙️ **Execution summary**${tally ? ` — ${tally}` : ""}`];
  for (const r of results) {
    lines.push(`-# ${ICON[r.status]} **${r.type}** — ${r.text}`);
    if (r.detail) lines.push(r.detail);
  }
  for (const e of errors) lines.push(`-# ⚠️ ${e}`);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ secrets */

const SECRET_RES = [
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, /\bsk-[A-Za-z0-9_-]{24,}\b/g, /\bAKIA[0-9A-Z]{16}\b/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b[MN][A-Za-z\d]{23,25}\.[\w-]{6}\.[\w-]{27,}\b/g,
];
const CREDENTIAL_URL = /\b((?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:)[^\s@/]+@/gi;
/** Last line of defence: token-looking strings never reach Discord, whatever the model wrote. */
export function scrubSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_RES) out = out.replace(re, "[REDACTED]");
  return out.replace(CREDENTIAL_URL, "$1[REDACTED]@");
}

/* ------------------------------------------------------------------ chat turn */

export interface ChatOptions {
  /** The authorised Discord user who is chatting; actions run on their behalf. Without it, actions are disabled. */
  actor?: Actor;
  /** Project implied by the channel (#proj-<slug>); otherwise the backend resolves the active project. */
  projectId?: number;
  agents?: AgentRow[];
  githubEnabled?: boolean;
}
export interface ChatOutcome {
  reply: string; filesUsed: string[]; skipped: string[]; plan: TeamPlan | null;
  /** Execution Summary to append to the Discord message ("" when the agent requested nothing). */
  footer: string; actions: ActionResult[];
  /** Projects whose GitHub push the agent requested — show the CEO's push buttons for these. */
  confirmPush: number[];
  project: ActiveProjectRef | null;
}

/**
 * One chat turn with any agent: downloads attachments to /tmp/devenum-chat-<ts>/, asks the backend (which injects the
 * live software-house state and mounts the active project's workspace read-only), then validates and executes the
 * agent's devenum-actions block. The folder is always cleaned up. Memory is kept per channel AND agent.
 */
export async function chat(api: BackendApi, channelId: string, author: string, message: string, attachments: Attachment[] = [], agentSlug = "executive-assistant", o: ChatOptions = {}): Promise<ChatOutcome> {
  const key = `${channelId}:${agentSlug}`;
  const dl = await downloadAttachments(attachments);
  try {
    const files = dl?.files ?? [];
    const dir = files.length ? dl!.dir : undefined;
    const guide = o.actor ? actionsGuide(agentSlug) : undefined;
    const ctx = { ...(o.projectId ? { projectId: o.projectId } : {}), ...(guide ? { actionsGuide: guide } : {}) };
    const r = agentSlug === "project-manager"
      ? await api.pmChat(message, history.get(key) ?? [], author, files, dir, ctx)
      : { ...(await api.chat(message, history.get(key) ?? [], author, files, dir, agentSlug, ctx)), plan: null };
    const project = r.project ?? null;

    const parsed = parseActions(r.reply);
    let results: ActionResult[] = [];
    const confirmPush: number[] = [];
    if (parsed.actions.length) {
      if (!o.actor) results = parsed.actions.map(a => ({ type: plainType(a), status: "denied" as const, text: "actions are not available in this conversation" }));
      else {
        const agents = o.agents ?? await api.agents();
        results = await executeActions(parsed.actions, {
          api, slug: agentSlug, agent: agents.find(a => a.slug === agentSlug), agents, actor: { ...o.actor, via: agentSlug }, author,
          projectId: o.projectId ?? project?.id ?? null, githubEnabled: !!o.githubEnabled, confirmPush,
        });
      }
    }
    const footer = scrubSecrets(executionFooter(results, parsed.errors));
    const reply = scrubSecrets(parsed.reply) || (footer ? "On it — see the execution summary below." : "(empty reply)");

    const names = files.map(f => f.name);
    remember(key, { role: "user", author, content: `${message}${names.length ? `\n[attached: ${names.join(", ")}]` : ""}` });
    const memo = results.length ? `\n[Platform execution results — real]\n${results.map(x => `${x.status.toUpperCase()} ${x.type}: ${x.text}${x.detail ? `\n${x.detail.slice(-500)}` : ""}`).join("\n")}`.slice(0, 1500) : "";
    remember(key, { role: "assistant", content: `${reply.slice(0, 1900 - memo.length)}${r.plan ? `\n[proposed team plan #${r.plan.id}: ${r.plan.tasks.length} tasks]` : ""}${memo}` });
    return { reply, filesUsed: names, skipped: dl?.skipped ?? [], plan: r.plan, footer, actions: results, confirmPush, project };
  } finally {
    dl?.cleanup();
  }
}

/** Splits text into Discord-sized chunks (<1900 chars), preferring paragraph/line breaks and keeping code fences balanced. */
export function chunks(text: string, size = 1900): string[] {
  const out: string[] = [];
  let rest = text.trim();
  let openFence: string | null = null;
  while (rest.length) {
    const budget = size - (openFence ? openFence.length + 1 : 0) - 4;
    let piece: string;
    if (rest.length <= budget) { piece = rest; rest = ""; }
    else {
      let cut = rest.lastIndexOf("\n\n", budget);
      if (cut < budget * 0.5) cut = rest.lastIndexOf("\n", budget);
      if (cut < budget * 0.5) cut = rest.lastIndexOf(" ", budget);
      if (cut < budget * 0.5) cut = budget;
      piece = rest.slice(0, cut);
      rest = rest.slice(cut).replace(/^\s*\n/, "");
    }
    let chunk = (openFence ? `${openFence}\n` : "") + piece;
    const fences = piece.match(/^```.*$/gm) ?? [];
    let fenceOpenAfter: string | null = openFence;
    for (const f of fences) fenceOpenAfter = fenceOpenAfter ? null : f.trim();
    if (fenceOpenAfter && rest) chunk += "\n```";
    openFence = rest ? fenceOpenAfter : null;
    out.push(chunk);
  }
  return out.length ? out : ["(empty reply)"];
}
