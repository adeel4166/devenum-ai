import { runScript, sq, WORKSPACES_DIR } from "./exec";
import { looksLikeAuthError, reportClaudeAuthFailure, reportClaudeAuthOk } from "./claudeAuth";

/**
 * One-shot conversational Claude Code query, run as the workspace user inside an empty scratch directory.
 * Unlike devenum-worker it does NOT pass --dangerously-skip-permissions, so tools needing approval (edits, shell)
 * are denied: chat and planning can reason and answer, but cannot change files. The prompt goes through stdin.
 */
export interface ChatResult { ok: boolean; text: string; timedOut: boolean; ms: number }

const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const CHAT_MODEL = process.env.CHAT_CLAUDE_MODEL || "";

/**
 * Extra read-only directories are limited to chat attachment folders (/tmp/devenum-chat-*) and single project
 * workspaces (<WORKSPACES_DIR>/<slug>) — never the workspaces root or anything else under /opt/devenum-ai.
 */
const ADD_DIR_RE = /^\/tmp\/devenum-chat-\d+(-[a-z0-9]+)?$/;
const WS_ROOT = WORKSPACES_DIR.replace(/\/+$/, "");
const WORKSPACE_DIR_RE = /^[a-z0-9][a-z0-9-]{0,190}$/;
export const isWorkspaceDir = (d: string) => d.startsWith(`${WS_ROOT}/`) && WORKSPACE_DIR_RE.test(d.slice(WS_ROOT.length + 1));

/**
 * Hard deny rules for every conversational run, enforced by the Claude CLI itself (not just by the prompt):
 * secrets files anywhere, the platform's own code/config outside workspaces, and the run-as user's credentials.
 * "//" = absolute path in Claude Code permission-rule syntax. Read rules also apply to Grep/Glob.
 */
const PLATFORM_ROOT = WS_ROOT.replace(/\/[^/]+$/, "") || "/opt/devenum-ai";
export const SECRET_DENY_RULES = [
  ...[".env", ".env.local", ".env.*.local", ".env.production", ".env.development", ".env.staging", ".env.test", "*.pem", "*.key", "id_rsa", "id_ed25519", ".npmrc", ".netrc", ".git-credentials"]
    .map(f => `Read(//**/${f})`),
  ...["backend", "bot", "worker", "portal", "backups", "deploys", "tools", ".git"].map(d => `Read(/${PLATFORM_ROOT}/${d}/**)`),
  `Read(/${PLATFORM_ROOT}/ecosystem.config.js)`,
  "Read(~/.claude/**)", "Read(~/.claude.json)", "Read(~/.ssh/**)", "Read(~/.config/**)", "Read(~/.pm2/**)",
  "Read(//etc/shadow)", "Read(//root/**)",
];
const DENY_RULE_RE = /^[A-Za-z]+\([A-Za-z0-9_.*~/-]+\)$/;

/**
 * Per-agent Claude model flags. Aliases resolve to the latest model of that family in Claude Code.
 * opus → deep reasoning (--effort high) with sonnet fallback; haiku → fast, with sonnet fallback; sonnet → as is.
 */
export const MODEL_RE = /^(opus|sonnet|haiku|claude-[a-z0-9.-]{3,60})$/;
export function modelFlags(model: string | null | undefined): string[] {
  const m = model && MODEL_RE.test(model) ? model : "";
  if (!m) return [];
  const family = /opus/.test(m) ? "opus" : /haiku/.test(m) ? "haiku" : "sonnet";
  return ["--model", m, ...(family !== "sonnet" ? ["--fallback-model", "sonnet"] : []), ...(family === "opus" ? ["--effort", "high"] : [])];
}

/** Read-only research toolset for conversations: local reading (scratch + attachment dirs only) plus live web access. */
export const CHAT_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch"];

export async function askClaude(prompt: string, timeoutMs = 60_000, opts: { addDirs?: string[]; allowedTools?: string[]; model?: string | null } = {}): Promise<ChatResult> {
  const dirs = (opts.addDirs ?? []).filter(d => ADD_DIR_RE.test(d) || isWorkspaceDir(d));
  const deny = SECRET_DENY_RULES.filter(r => DENY_RULE_RE.test(r));
  const tools = (opts.allowedTools ?? []).filter(t => /^[A-Za-z]+$/.test(t));
  const argv = [CLAUDE_BIN, "-p", "--output-format", "text", ...modelFlags(opts.model || CHAT_MODEL),
    ...(tools.length ? ["--allowedTools", tools.join(",")] : []), "--disallowedTools", ...deny, ...(dirs.length ? ["--add-dir", ...dirs] : [])];
  const r = await runScript(`mkdir -p ~/devenum-chat && cd ~/devenum-chat && exec ${argv.map(sq).join(" ")}`, { input: prompt, timeoutMs });
  const out = r.stdout.trim();
  if (r.timedOut) return { ok: false, text: out, timedOut: true, ms: r.ms };
  if (r.code !== 0 || !out) {
    const failure = `${r.stderr}\n${out}`;
    if (looksLikeAuthError(failure)) {
      await reportClaudeAuthFailure("chat", failure).catch(() => undefined);
      return { ok: false, text: "Claude CLI session expired — run /claude-login in Discord to reconnect.", timedOut: false, ms: r.ms };
    }
    return { ok: false, text: (r.stderr.trim() || out || `exit code ${r.code}`).slice(-500), timedOut: false, ms: r.ms };
  }
  await reportClaudeAuthOk("chat").catch(() => undefined);
  return { ok: true, text: out, timedOut: false, ms: r.ms };
}
