# Devenum AI — Autonomous Virtual Software House

Monorepo with four apps:

- `backend/` — Express + Prisma + MySQL REST API (port **4200**)
- `portal/` — Next.js (App Router) + Tailwind management portal (port **4201**)
- `worker/` — execution worker (PM2 `devenum-worker`): runs READY tasks through Claude Code CLI in git workspaces
- `bot/` — Discord Command Center (PM2 `devenum-bot`)

## Run locally

1. Create the database (MySQL 8+ running locally):

   ```sql
   CREATE DATABASE devenum_ai CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
   ```

2. Backend:

   ```bash
   cd backend
   npm install
   cp .env.example .env        # edit DATABASE_URL password and set a real JWT_SECRET
   npx prisma migrate dev --name init
   npm run seed
   npm run dev                 # http://localhost:4200
   ```

3. Portal (second terminal):

   ```bash
   cd portal
   npm install
   cp .env.example .env.local
   npm run dev                 # http://localhost:4201
   ```

4. Open http://localhost:4201 and sign in with `ceo@devenum.com` / `Admin@12345`. Change this password before any real use.

## Verify

```bash
cd backend && npm run typecheck
cd portal && npm run typecheck && npm run build
```

## Notes

- Roles: `CEO` can do everything including deciding proposals; `ADMIN` can manage agents/projects/tasks/settings; `AUDITOR` is read-only.
- Every mutation (approvals, agent pause/disable, manifest edits, settings, emergency pause) writes an `AuditEvent`. The API exposes no update/delete for audit data.
- `ProposalStatus` includes an extra `CHANGES_REQUESTED` value so "Request Changes" decisions are represented on the proposal itself.
- All agents default to `CLAUDE_CODE`. An agent switched to `GEMINI_API` in the Portal uses Gemini only while `geminiApiKey` is set; otherwise the worker falls back to Claude Code.
- The Gemini API key is stored server-side in the `Setting` table and returned masked.

## Upgrading from v1 to v2

v2 adds `User.isActive` (default `true`), so run a new migration against your existing database:

```bash
cd backend
npx prisma migrate dev --name v2_user_active
npm run dev
```

The Claude CLI setting key is now `claudeCliEnabled` (previously `claudeCliMode`); re-save it once on the Settings page.

## Phase 3: execution worker and Discord bot

Schema changes are additive. Apply them with `cd backend && npx prisma db push` (this project uses `db push`, not migration files), then run `npm run agents:claude-code` once to set every agent's provider to Claude Code.

### Worker (`worker/`)

- Every 5 s it claims the highest-priority `READY` task whose agent is `AVAILABLE` and whose dependencies are `DONE`. It respects `globalPaused`, `maxConcurrentAgents` and `claudeCliEnabled`, and runs one task per project workspace at a time.
- Workspaces live in `/opt/devenum-ai/workspaces/<project.slug>`, with branch `main` and task branches `task/<taskId>`. When the worker runs as root, git and `claude -p` run as `devenum` via `su - devenum -c`, and the prompt is passed on stdin.
- Run timeout is `min(manifest.timeoutSeconds, Setting.maxRunTimeoutSeconds)`. On timeout or pause, the whole process session is killed.
- When a run finishes, the AgentRun is set to `SUCCEEDED`/`FAILED`, the task moves to `AWAITING_APPROVAL`, and a `PENDING` proposal is created with the summary, changed files, risk, rollback plan and validation plan. Runs that fail with no changes go to `BLOCKED`; cancelled runs go back to `READY`.
- Merge hook: `APPROVED` proposals that have a `branchName` are merged into `main` with `--no-ff`. The task becomes `DONE` and a `TASK_BRANCH_MERGED` audit event is written. On a merge conflict the merge is aborted, the task becomes `BLOCKED` and `mergeError` is recorded.
- If a proposal is rejected or changes are requested, set the task back to `READY`. The next run continues on the same branch and gets the CEO's comments in its prompt.

### Bot (`bot/`)

Slash commands: `/project-create`, `/task-add`, `/status`, `/approvals`. New `PENDING` proposals are posted to `DISCORD_APPROVAL_CHANNEL_ID` with Approve/Reject buttons; Reject opens a modal for the reason. The bot talks to the backend's `/api/bot/*` endpoints using `BOT_SERVICE_TOKEN`. Decisions are attributed to the CEO user and audited with `actorType: DISCORD_CEO`. Only the users listed in `DISCORD_ALLOWED_USER_IDS` can act; if the list is empty, only server Administrators can. `/status` is open to everyone.

### Agent chat: live context, workspace access and actions

Every agent conversation (dedicated channel, `@mention`, `/chat-agent`, `/ask`, and the portal chat) is built by the backend (`backend/src/services/agentContext.ts`):

- **Live state** — active projects, the agent's own tasks first, other open tasks, pending proposals, the agent fleet, and all pinned project decisions.
- **Active project** — the channel's project (`#proj-<slug>`), else one named in the conversation, else the agent's current/newest task, else the most recently active project. Its workspace (`workspaces/<slug>`) is passed to the Claude CLI with `--add-dir`, together with a file-tree summary and the last 10 commits, so agents read the real source with `Read` / `Glob` / `Grep`. Chat tools stay read-only.
- **Guardrails enforced by the CLI, not only by the prompt** — `--disallowedTools` deny rules (`SECRET_DENY_RULES` in `services/claude.ts`) block `.env` files, key files, the platform's own directories outside `workspaces/`, and the run-as user's credentials.

On Discord an agent can append a ` ```devenum-actions ` JSON block. `bot/src/chat.ts` validates each action against the agent's role, executes the permitted ones through `/api/bot/*` as the CEO who is chatting (audited with `viaAgent`), strips the JSON from the message and appends an **Execution summary** footer with the real results.

| Role | Actions |
| --- | --- |
| Project Manager | `CREATE_PROJECT`, `CREATE_TASK`, `UPDATE_TASK`, `RETRY_TASK`, `CANCEL_TASK`, `PAUSE_OR_RESUME_AGENT`, `UPDATE_AGENT_MODEL`, `PIN_DECISION`, `TRIGGER_GITHUB_PUSH`, `AUDIT_PROJECT` |
| Software Architect, UI/UX Designer | `SAVE_PROJECT_DOC`, `CREATE_TASK` (to developers), `PIN_DECISION` |
| Backend, Frontend, DevOps, Mobile, Game | `CREATE_TASK`, `HANDOFF_TO_AGENT`, `RETRY_TASK` and `UPDATE_TASK` (own tasks; blocked/ready), `AUDIT_PROJECT` |
| QA Engineer, Security Engineer | `RUN_WORKSPACE_CHECK` (`typecheck`, `test`, `git_status`), `CREATE_TASK` (to backend/frontend) |
| Executive Assistant | `SAVE_PROJECT_DOC`, `CREATE_TASK` (to PM/Architect), `PIN_DECISION` |

Approval gates are unchanged: no action merges, deploys or deletes. `TRIGGER_GITHUB_PUSH` only shows the CEO the push buttons; `CANCEL_TASK` moves a task to `BACKLOG` (nothing is deleted); tasks that are running, awaiting approval or done cannot be edited from chat; `SAVE_PROJECT_DOC` can only write Markdown under `docs/` (committed to `main` as the agent, refused if the content contains a secret); `RUN_WORKSPACE_CHECK` runs a fixed command list as `RUN_AS_USER`.

### `#platform-upgrades`: Claude Code on the server, from Discord

A message in any channel named `platform-upgrades` (or matching `PLATFORM_CHANNEL_NAME` / `PLATFORM_CHANNEL_ID`) runs `claude --print --permission-mode bypassPermissions --allowedTools "Bash,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch"` in `/opt/devenum-ai` as the bot's own OS user, without the workspace-only deny rules of the agent channels (`bot/src/platform.ts`). Treat it as a root shell:

- Only user ids in `DISCORD_ALLOWED_USER_IDS` are served — Administrators are not enough, and an empty list disables the channel. Keep the channel private.
- Uncommitted changes to tracked files are committed as a `checkpoint:` commit before each run. One run at a time; limit `PLATFORM_TIMEOUT_SECONDS` (default 1 h).
- A message containing a token or `NAME_TOKEN=value` is deleted from the channel (needs **Manage Messages**) and its secret values are redacted from every reply.
- Attachments go through the same pipeline as agent chat; replies are split into chunks of at most 1950 characters.
- The run is detached from the bot, so it survives `pm2 restart devenum-bot`; the restarted bot posts the result.

### Run

```bash
cd worker && npm install && npm run build
cd ../bot && npm install && npm run build      # fill in bot/.env first
cd .. && pm2 start ecosystem.config.js --only devenum-worker,devenum-bot && pm2 save
```
