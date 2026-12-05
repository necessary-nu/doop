# Hosted ACP workers (Antigravity, Claude Code, Codex & Mistral Vibe)

Doop is an ACP client. The official **Antigravity CLI** (`agy acp`), **Claude Code ACP**
(`@agentclientprotocol/claude-agent-acp`), **Codex ACP** (`@agentclientprotocol/codex-acp`), and
**Mistral Vibe** (`vibe-acp`) run the model/tool loop inside their own isolated worker containers;
their tools call a temporary authenticated Doop MCP endpoint (`/acp/mcp/:id`). The resident queue
still owns task claiming, canvas access, screenshot review, and completion checks.

Each worker supports **both** deployment modes simultaneously, with separate isolated profile
directories on disk (`${HOME}/profiles/instance` and `${HOME}/profiles/user_<sha256(userId)>`):

1. **Instance-wide (`/admin` → Doop Agent)** — an admin signs in once to provide the Doop Agent
   server tier under `RESIDENT_TASK_LIMIT` (`0` = disabled, `> 0` = per-user allowance, `-1` =
   unlimited). Admins can enable multiple workers, choose one **Default** runtime (for `@mentions`,
   comments, automations, and unpicked tasks), restrict **Allowed models**, and cap the **Max
   thinking level**. Enabled instance workers also appear in the canvas composer's `ModelPicker`
   (labelled `{name} · Instance`, strictly clamped to the admin's policy) for runtimes the user has
   not personally connected.
2. **Per-user (`/settings` → Doop Agent)** — enabled whenever a worker's env vars are configured
   (the same way `MISTRAL_OAUTH_CLIENT_ID` enables Le Chat). Any user can sign in with their own
   Google, Claude, ChatGPT, or Mistral account inline in Settings, pick models/thinking levels in
   Settings or the composer `ModelPicker`, and lift `RESIDENT_TASK_LIMIT` for their own runs.

## Deploy with Docker Compose

`docker-compose.yml` defines `antigravity` (`4402`), `claude-acp` (`4403`), `codex-acp` (`4404`),
and `mistral-acp` (`4405`) behind Compose profiles (`profiles: [acp, <runtime>]`) on the private
Compose network with no host ports published and persistent volumes (`doop-antigravity`,
`doop-claude-acp`, `doop-codex-acp`, `doop-mistral-acp`). Bare `docker compose up` starts only
`doop` and `db`; enable all four ACP workers with `--profile acp` (or pick a single worker such as
`--profile antigravity`):

```sh
BETTER_AUTH_SECRET=$(openssl rand -hex 32) \
DOOP_ANTIGRAVITY_WORKER_URL=http://antigravity:4402 \
DOOP_ANTIGRAVITY_WORKER_TOKEN=$(openssl rand -hex 32) \
DOOP_CLAUDE_ACP_WORKER_URL=http://claude-acp:4403 \
DOOP_CLAUDE_ACP_WORKER_TOKEN=$(openssl rand -hex 32) \
DOOP_CODEX_ACP_WORKER_URL=http://codex-acp:4404 \
DOOP_CODEX_ACP_WORKER_TOKEN=$(openssl rand -hex 32) \
DOOP_MISTRAL_ACP_WORKER_URL=http://mistral-acp:4405 \
DOOP_MISTRAL_ACP_WORKER_TOKEN=$(openssl rand -hex 32) \
RESIDENT_TASK_LIMIT=-1 \
  docker compose --profile acp up -d --build
```

Environment variables:

- **Doop server:**
  - `DOOP_ANTIGRAVITY_WORKER_URL` / `DOOP_ANTIGRAVITY_WORKER_TOKEN` (in Compose: `http://antigravity:4402`)
  - `DOOP_CLAUDE_ACP_WORKER_URL` / `DOOP_CLAUDE_ACP_WORKER_TOKEN` (in Compose: `http://claude-acp:4403`)
  - `DOOP_CODEX_ACP_WORKER_URL` / `DOOP_CODEX_ACP_WORKER_TOKEN` (in Compose: `http://codex-acp:4404`)
  - `DOOP_MISTRAL_ACP_WORKER_URL` / `DOOP_MISTRAL_ACP_WORKER_TOKEN` (in Compose: `http://mistral-acp:4405`)
  - `RESIDENT_TASK_LIMIT` — tasks per account on the instance server tier (`0` = disabled, `> 0` =
    per-user limit, `-1` = unlimited; personal BYO connections lift this limit for their own runs)
- **Each ACP worker (`server/acpWorkerMain.ts`):**
  - `ACP_RUNTIME` — `antigravity`, `claude-acp`, `codex-acp`, or `mistral-acp`
  - `ACP_WORKER_TOKEN` — same ≥32-character secret
  - `DOOP_ORIGIN` — Doop server origin reachable from the worker (default in Compose: `http://doop:4400`)
  - `ACP_MAX_CONCURRENT` — maximum concurrent ACP runs per worker (default `4`, max `16`)
  - `PORT` — listen port (`4402` / `4403` / `4404` / `4405`)

If deploying outside Compose, expose each worker to Doop only over a private network or
authenticated TLS proxy with **proxy buffering disabled** and a **≥30-minute streaming timeout**.
No browser connects directly to any worker.

## Sign in and configure from Doop UI

### Instance-wide (`/admin` → Doop Agent)

1. Sign in to Doop as an instance admin (`ADMIN_EMAILS`) and open **`/admin` → Doop Agent**.
   If `RESIDENT_TASK_LIMIT` is `0`, a notice explains that instance-wide workers will not serve
   users without a personal connection until `RESIDENT_TASK_LIMIT` is set above `0` or to `-1`.
2. On any configured worker card (**Antigravity**, **Claude Code**, **Codex**, or **Mistral Vibe**),
   click its sign-in button:
   - **Antigravity / Claude Code** (`code` flow): opens the OAuth URL (`agy acp --login` / `claude auth login --claudeai` with `NO_BROWSER=true`), then paste the authorization code or redirect URL and click **Finish connecting**.
   - **Codex** (`browser` device-code flow): opens the OpenAI device authorization page and displays the one-time code; Doop polls automatically until approved.
   - **Mistral Vibe** (`browser` delegated ACP auth): opens Mistral's sign-in link in the browser; Doop polls automatically via ACP `authenticate` until approved.
3. Doop completes sign-in inside the worker's `profiles/instance` directory, discovers live models
   and thinking levels, and enables the runtime for the instance.
4. Configure **Allowed models**, **Default model**, **Max thinking level**, **Default thinking
   level**, and (when multiple instance workers are enabled) click **Make default** on the runtime
   that should handle unpicked work.

### Per-user (`/settings` → Doop Agent)

1. Open **`/settings` → Doop Agent**. Any configured ACP worker appears alphabetically under
   **Add an agent** with an **ACP** method chip alongside OAuth, API key, Local CLI, and custom
   providers.
2. Click **Connect** and complete the inline OAuth / device sign-in flow.
3. Once connected, the runtime moves to **Connected** with model and thinking-level selectors,
   on/off switch, **Make default**, **Refresh models**, **Reconnect**, and **Disconnect** (which
   also deletes that user's isolated profile directory from the worker). Account deletion removes
   all personal ACP connections and profile directories as well.

Credentials stay inside each worker's persistent `/home/node/profiles/<profileKey>` directory;
Doop never extracts OAuth refresh tokens or sends credentials to browsers.

## Isolation and permission policy

All four worker images run as unprivileged `node` with `cap_drop: ALL`, `no-new-privileges`, and
`pids_limit: 256`, pinning `@agentclientprotocol/sdk` **2.12.1**:

- **Antigravity** ([workers/antigravity/Dockerfile](../workers/antigravity/Dockerfile)):
  pins official Antigravity CLI **1.5.24** (SHA-512 verified). Before every catalog probe, sign-in,
  or run, inspects the profile's `~/.gemini` and `~/.agents` paths and rejects global customizations
  or third-party MCP servers.
- **Claude Code ACP** ([workers/claude/Dockerfile](../workers/claude/Dockerfile)):
  pins `@agentclientprotocol/claude-agent-acp` **0.114.0** (bundling the official `claude` binary).
  Isolates credentials per profile via `CLAUDE_CONFIG_DIR=<profileHome>/.claude`, disables all
  built-in Claude Code tools (`tools: []`, `settingSources: []`, `allowDangerouslySkipPermissions: false`),
  and allows only the run's `mcp__doop__<tool>` allowlist.
- **Codex ACP** ([workers/codex/Dockerfile](../workers/codex/Dockerfile)):
  pins `@agentclientprotocol/codex-acp` **2.13.0** (bundling `codex`). Isolates credentials per
  profile via `CODEX_HOME=<profileHome>/.codex` and writes a clean baseline `config.toml` that
  disables shell/filesystem/web tools.
- **Mistral Vibe ACP** ([workers/mistral/Dockerfile](../workers/mistral/Dockerfile)):
  pins `mistral-vibe` **3.2.1** (`vibe-acp`) on Python 3.12 via `uv`. Isolates credentials per
  profile via `VIBE_HOME=<profileHome>/.vibe` and writes a clean baseline `config.toml` that
  restricts tools to Doop's MCP allowlist.

Each run gets:

- Its own temporary workspace and isolated profile `HOME`, with no client filesystem or terminal
  capabilities.
- A short-lived per-run MCP bearer token bound to that run's runtime, owner, requester, canvas,
  and active connection generation. Every MCP tool call rechecks requester canvas edit access and
  ban state.
- Strict `session/request_permission` enforcement (`server/acpPermissions.ts`): `allow_once` only
  for exact Doop MCP tool calls in the current verified session and tool allowlist; all other
  requests abort the run.
- Minimal child environment (`PATH`, `HOME`, `LANG`, `NO_BROWSER`, `BROWSER`, plus the runtime's
  profile home env var) — worker secrets and Doop API keys are never inherited.

## Runtime behavior

- Runs execute concurrently up to `ACP_MAX_CONCURRENT` (default `4`), each in its own process
  group and workspace. Overflow returns HTTP `409` with a clear busy message.
- Fresh ACP session per resident sweep; follow-ups receive current Doop context.
- Canvas tasks only: repository imports return `409` upfront when a user's active route is an ACP
  runtime, and ACP runtimes are not used for image descriptions or image generation.
- Changing model, thinking level, allowed models, or max thinking level affects future runs without
  cancelling active ones. Disabling or disconnecting revokes that connection's generation and
  cancels its active runs while preserving already-completed canvas edits.
- Wall-clock limit is 30 minutes (15-second handshake deadline). Streaming responses use NDJSON
  (`application/x-ndjson`) with 10-second blank-line heartbeats, bounded text/event/stream limits,
  and transient live progress (cleared once a task finishes, fails, or is retried).

## Validation

Opt-in local probes (real model calls occur only with `--roundtrip` or `--restrictions`):

```sh
node scripts/probe-antigravity-acp.ts
node scripts/probe-antigravity-acp.ts --session
node scripts/probe-antigravity-acp.ts --roundtrip
node scripts/probe-antigravity-acp.ts --restrictions
```

Opt-in live resident acceptance test against a signed-in Docker volume:

```sh
DOOP_ACP_LIVE_VOLUME=doop-antigravity \
  DOOP_ACP_LIVE_IMAGE=doop-antigravity:1.5.24 \
  bun run test tests/antigravityLive.server.test.ts
```
