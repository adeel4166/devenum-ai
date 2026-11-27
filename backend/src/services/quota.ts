import fs from "fs/promises";
import path from "path";
import { prisma } from "../db";

/**
 * Live Claude plan quota + internal agent usage for the portal's "Plan Quota & Reset Tracker".
 *
 *  - External: the plan's 5-hour session and 7-day weekly utilisation, read from Anthropic's OAuth usage endpoint
 *    with the Claude CLI's own login (~RUN_AS/.claude/.credentials.json). The token is only ever sent to
 *    api.anthropic.com and never appears in the response. We never refresh it ourselves: rotating the refresh
 *    token here would log the CLI out, so an expired token is reported as "unavailable" until the CLI's next run.
 *  - Internal: run counts / execution time per agent from MySQL (AgentRun), plus token totals parsed from the Claude
 *    CLI session transcripts (~RUN_AS/.claude/projects/**.jsonl) — runs use `--output-format text`, so MySQL has no
 *    token columns and the transcripts are the only real source of token counts.
 */

const RUN_AS = process.env.CHAT_RUN_AS_USER || process.env.RUN_AS_USER || "devenum";
const CLAUDE_HOME = process.env.CLAUDE_CONFIG_HOME || `/home/${RUN_AS}/.claude`;
const CREDENTIALS = process.env.CLAUDE_CREDENTIALS_PATH || path.join(CLAUDE_HOME, ".credentials.json");
const TRANSCRIPTS = process.env.CLAUDE_TRANSCRIPTS_DIR || path.join(CLAUDE_HOME, "projects");
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CACHE_MS = 60_000;
const MIN_REFRESH_MS = 10_000; // ?refresh=true still can't hit Anthropic more than once every 10s
const DAY = 86_400_000;

export interface Window { utilization: number; resetsAt: string | null }
export interface TokenTotals { input: number; output: number; cacheCreation: number; cacheRead: number; total: number }
export interface UsageBucket { runs: number; succeeded: number; failed: number; running: number; executionMs: number; tokens: TokenTotals | null }
export interface QuotaResponse {
  generatedAt: string;
  cached: boolean;
  plan: { subscriptionType: string | null; rateLimitTier: string | null; label: string } | null;
  external: {
    status: "ok" | "unavailable" | "not_configured";
    error: string | null;
    fetchedAt: string | null;
    session: Window | null;   // 5-hour rolling window; null = no window open right now (0% used)
    weekly: Window | null;    // 7-day window, all models
    weeklyOpus: Window | null;
    weeklySonnet: Window | null;
    scoped: { label: string; percent: number; resetsAt: string | null; active: boolean }[];
  };
  internal: {
    today: UsageBucket;
    last7d: UsageBucket;
    perAgent: { agentId: number; slug: string; name: string; runsToday: number; runs7d: number; succeeded7d: number; failed7d: number; executionMs7d: number }[];
    tokenSource: { kind: "claude-transcripts"; available: boolean; note: string };
  };
}

/* ------------------------------------------------------------------ external (Anthropic) */

const planLabel = (sub: string | null, tier: string | null) => {
  const mult = tier?.match(/(\d+)x/i)?.[1];
  const base = sub ? sub.charAt(0).toUpperCase() + sub.slice(1) : "Unknown";
  return mult ? `${base} ${mult}x` : base;
};

async function readCredentials() {
  const raw = JSON.parse(await fs.readFile(CREDENTIALS, "utf8")) as { claudeAiOauth?: { accessToken?: string; expiresAt?: number; subscriptionType?: string; rateLimitTier?: string } };
  const o = raw.claudeAiOauth ?? {};
  return { token: o.accessToken ?? null, expiresAt: o.expiresAt ?? null, subscriptionType: o.subscriptionType ?? null, rateLimitTier: o.rateLimitTier ?? null };
}

const win = (w: unknown): Window | null => {
  const x = w as { utilization?: number | null; resets_at?: string | null } | null;
  return x && typeof x.utilization === "number" ? { utilization: Math.round(x.utilization * 10) / 10, resetsAt: x.resets_at ?? null } : null;
};

async function fetchExternal(): Promise<{ plan: QuotaResponse["plan"]; external: QuotaResponse["external"] }> {
  const empty = { session: null, weekly: null, weeklyOpus: null, weeklySonnet: null, scoped: [] };
  let creds: Awaited<ReturnType<typeof readCredentials>>;
  try { creds = await readCredentials(); } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    return { plan: null, external: { status: missing ? "not_configured" : "unavailable", error: missing ? "Claude CLI is not logged in on this server" : "Could not read Claude CLI credentials", fetchedAt: null, ...empty } };
  }
  const plan = { subscriptionType: creds.subscriptionType, rateLimitTier: creds.rateLimitTier, label: planLabel(creds.subscriptionType, creds.rateLimitTier) };
  if (!creds.token) return { plan, external: { status: "not_configured", error: "No Claude OAuth login found", fetchedAt: null, ...empty } };
  if (creds.expiresAt && creds.expiresAt < Date.now()) return { plan, external: { status: "unavailable", error: "Claude login token expired — it refreshes on the CLI's next run", fetchedAt: null, ...empty } };
  try {
    const r = await fetch(USAGE_URL, {
      headers: { Authorization: `Bearer ${creds.token}`, "anthropic-beta": "oauth-2025-04-20", "Content-Type": "application/json", "User-Agent": "devenum-portal" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return { plan, external: { status: "unavailable", error: `Anthropic usage API returned HTTP ${r.status}`, fetchedAt: null, ...empty } };
    const d = await r.json() as Record<string, unknown>;
    const limits = Array.isArray(d.limits) ? d.limits as { kind?: string; percent?: number; resets_at?: string; is_active?: boolean; scope?: { model?: { display_name?: string } } | null }[] : [];
    const scoped = limits.filter(l => l.scope && typeof l.percent === "number").map(l => ({
      label: l.scope?.model?.display_name ? `${l.scope.model.display_name} (weekly)` : (l.kind ?? "scoped"), percent: l.percent!, resetsAt: l.resets_at ?? null, active: !!l.is_active,
    }));
    return {
      plan,
      external: { status: "ok", error: null, fetchedAt: new Date().toISOString(), session: win(d.five_hour), weekly: win(d.seven_day), weeklyOpus: win(d.seven_day_opus), weeklySonnet: win(d.seven_day_sonnet), scoped },
    };
  } catch (e) {
    const msg = (e as Error).name === "TimeoutError" ? "Anthropic usage API timed out" : "Could not reach the Anthropic usage API";
    return { plan, external: { status: "unavailable", error: msg, fetchedAt: null, ...empty } };
  }
}

/* ------------------------------------------------------------------ tokens (CLI transcripts) */

interface Entry { ts: number; input: number; output: number; cacheCreation: number; cacheRead: number }
const fileCache = new Map<string, { mtimeMs: number; size: number; entries: Entry[] }>();

async function listJsonl(dir: string, since: number, out: string[] = []): Promise<string[]> {
  let items: import("fs").Dirent[];
  try { items = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const it of items) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) await listJsonl(p, since, out);
    else if (it.name.endsWith(".jsonl")) { try { if ((await fs.stat(p)).mtimeMs >= since) out.push(p); } catch { /* vanished */ } }
  }
  return out;
}

function parseTranscript(text: string): Entry[] {
  // Streaming writes the same assistant message several times; keep the last (cumulative) usage per message id.
  const byId = new Map<string, Entry>();
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    try {
      const d = JSON.parse(line) as { type?: string; timestamp?: string; requestId?: string; message?: { id?: string; model?: string; usage?: Record<string, number> } };
      const u = d.message?.usage;
      if (d.type !== "assistant" || !u || d.message?.model === "<synthetic>" || !d.timestamp) continue;
      byId.set(d.message?.id ?? d.requestId ?? `${d.timestamp}`, {
        ts: Date.parse(d.timestamp), input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
        cacheCreation: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0,
      });
    } catch { /* partial line */ }
  }
  return [...byId.values()];
}

async function tokenTotals(todayStart: number, weekStart: number): Promise<{ today: TokenTotals; last7d: TokenTotals } | null> {
  const files = await listJsonl(TRANSCRIPTS, weekStart);
  if (!files.length) { try { await fs.access(TRANSCRIPTS); } catch { return null; } }
  const zero = (): TokenTotals => ({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0, total: 0 });
  const today = zero(), last7d = zero();
  const live = new Set(files);
  for (const k of fileCache.keys()) if (!live.has(k)) fileCache.delete(k);
  for (const f of files) {
    let entries: Entry[];
    try {
      const st = await fs.stat(f);
      const hit = fileCache.get(f);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) entries = hit.entries;
      else { entries = parseTranscript(await fs.readFile(f, "utf8")); fileCache.set(f, { mtimeMs: st.mtimeMs, size: st.size, entries }); }
    } catch { continue; }
    for (const e of entries) {
      if (e.ts < weekStart) continue;
      for (const b of e.ts >= todayStart ? [today, last7d] : [last7d]) {
        b.input += e.input; b.output += e.output; b.cacheCreation += e.cacheCreation; b.cacheRead += e.cacheRead;
      }
    }
  }
  // "total" = billable-style tokens; cache reads are shown separately because they dwarf everything else.
  for (const b of [today, last7d]) b.total = b.input + b.output + b.cacheCreation;
  return { today, last7d };
}

/* ------------------------------------------------------------------ internal (MySQL) */

async function internalUsage(): Promise<QuotaResponse["internal"]> {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(); // server-local midnight
  const weekStart = now.getTime() - 7 * DAY;
  const [agents, today, week, tokens] = await Promise.all([
    prisma.agent.findMany({ select: { id: true, slug: true, name: true } }),
    prisma.agentRun.groupBy({ by: ["agentId", "status"], where: { startedAt: { gte: new Date(todayStart) } }, _count: true, _sum: { executionMs: true } }),
    prisma.agentRun.groupBy({ by: ["agentId", "status"], where: { startedAt: { gte: new Date(weekStart) } }, _count: true, _sum: { executionMs: true } }),
    tokenTotals(todayStart, weekStart).catch(() => null),
  ]);
  type Row = (typeof today)[number];
  const bucket = (rows: Row[], t: TokenTotals | null): UsageBucket => ({
    runs: rows.reduce((s, r) => s + r._count, 0),
    succeeded: rows.filter(r => r.status === "SUCCEEDED").reduce((s, r) => s + r._count, 0),
    failed: rows.filter(r => r.status === "FAILED" || r.status === "TIMED_OUT").reduce((s, r) => s + r._count, 0),
    running: rows.filter(r => r.status === "RUNNING" || r.status === "QUEUED").reduce((s, r) => s + r._count, 0),
    executionMs: rows.reduce((s, r) => s + (r._sum.executionMs ?? 0), 0),
    tokens: t,
  });
  const perAgent = agents.map(a => {
    const w = week.filter(r => r.agentId === a.id), d = today.filter(r => r.agentId === a.id);
    const b = bucket(w, null);
    return { agentId: a.id, slug: a.slug, name: a.name, runsToday: d.reduce((s, r) => s + r._count, 0), runs7d: b.runs, succeeded7d: b.succeeded, failed7d: b.failed, executionMs7d: b.executionMs };
  }).filter(a => a.runs7d > 0).sort((x, y) => y.runs7d - x.runs7d || y.executionMs7d - x.executionMs7d);
  return {
    today: bucket(today, tokens?.today ?? null),
    last7d: bucket(week, tokens?.last7d ?? null),
    perAgent,
    tokenSource: {
      kind: "claude-transcripts", available: !!tokens,
      note: "Token totals cover every Claude CLI session on this server (agent runs, chat and platform runs); per-agent figures are runs and execution time from MySQL.",
    },
  };
}

/* ------------------------------------------------------------------ cache */

let cache: { at: number; value: QuotaResponse } | null = null;
let inflight: Promise<QuotaResponse> | null = null;

export async function getQuota(refresh = false): Promise<QuotaResponse> {
  const age = cache ? Date.now() - cache.at : Infinity;
  if (cache && (age < (refresh ? MIN_REFRESH_MS : CACHE_MS))) return { ...cache.value, cached: true };
  if (inflight) return inflight;
  inflight = (async () => {
    const [ext, internal] = await Promise.all([fetchExternal(), internalUsage()]);
    const value: QuotaResponse = { generatedAt: new Date().toISOString(), cached: false, plan: ext.plan, external: ext.external, internal };
    cache = { at: Date.now(), value };
    return value;
  })().finally(() => { inflight = null; });
  return inflight;
}
