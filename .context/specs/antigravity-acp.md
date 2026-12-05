# Antigravity ACP for the Doop Agent

Status: implemented and validated in the worktree, 2026-12-04. This specifies an instance-wide isolated
execution backend for the built-in Doop Agent, managed from `/admin` and shipped in `docker-compose.yml`.
Plan: [../plans/antigravity-acp.md](../plans/antigravity-acp.md).

## Product intent

An instance admin deploys Doop alongside the isolated `antigravity` worker container (wired by
`docker-compose.yml` via `DOOP_ANTIGRAVITY_WORKER_URL` and `DOOP_ANTIGRAVITY_WORKER_TOKEN`), signs
in with Google right from `/admin → Doop Agent`, and enables it for the instance. The resident agent
sends canvas tasks and design context to Antigravity, which edits and inspects canvases through
per-run requester-scoped Doop MCP tools. Progress and final replies appear in the existing Agents UI.

Users who connect their own personal model account in Settings (ChatGPT, Le Chat, Claude Plan, API
keys) continue to run on theirs; everyone else on the instance uses Antigravity as the server tier
under `RESIDENT_TASK_LIMIT` (identical metering to Mistral/Anthropic/Azure).

Antigravity is the first ACP runtime. Supporting it does not depend on first converting Gemini CLI,
Claude, or every model provider. Doop is the ACP client; its existing MCP interface supplies the
canvas tools. This feature does not expose the Doop Agent as an ACP server for other editors.

Expected benefits are access to the person's Antigravity account and agent runtime, structured
progress, and model/effort choices reported by that runtime. Account limits still apply. Persistent
conversations and steering are later capabilities; the first release runs a fresh session per sweep.

## Existing implementation

| Area                   | Existing code                                                                | Reuse or change                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Resident orchestration | `server/resident.ts`                                                         | Keep queue claiming, role instructions, design context, tool execution, and completion checks.          |
| Whole-agent execution  | `AgentModel.runHarness` in `server/agentModel.ts`                            | Add an Antigravity implementation; Antigravity owns the model/tool loop for its run.                    |
| Harness contract       | `LocalHarnessRequest` in `server/localAgentRuns.ts`                          | Extract shared types when needed; avoid making Antigravity depend on Claude model aliases.              |
| Run-scoped tools       | `server/localAgent.ts`, `server/geminiCloudMcp.ts`                           | Reuse the authorization and resident-tool pattern, with independent Antigravity run ownership.          |
| Runner selection       | `shared/agentRunner.ts`, `server/agentRunners.ts`, `server/agentDefaults.ts` | Add Antigravity as an explicit connection and default candidate.                                        |
| Local execution        | `src/lib/localAgent.ts`, `desktop/src-tauri/src/claude.rs`                   | A possible host; current jobs, commands, and preferences are Claude-specific.                           |
| Hosted execution       | `server/geminiCloudWorker.ts`, `server/geminiCloudRuns.ts`                   | A possible host; current worker returns one final JSON result and needs an event channel for streaming. |

The [Gemini pilot](../../docs/gemini-cloud-pilot.md) provides useful isolation and lifecycle patterns.
Its operator override of provider selection is not the selection model for this feature.

## Execution location

The first release targets Antigravity as a backend for the built-in Doop Agent, running in a hosted
worker. The user selected hosted execution on 2026-12-04. Local desktop execution is deferred.

- **Local:** the desktop bridge launches the person's installed CLI. Execution requires the desktop
  app to remain open; the web server cannot directly launch a CLI on the person's machine.
- **Hosted:** an isolated worker and credential store belong to one Doop user. The dispatcher owns
  the job independently of any browser connection, allowing it to finish after the browser closes.
  Provisioning and interactive login are additional work. The initial pilot may be operator-managed.

The first release implements one host. It must state its availability limits in Settings. The other
host remains deferred. Browser input cannot specify executable
paths, environment variables, or worker destinations on a hosted server.

## Instance and per-user ownership, routing, and metering

- Configure each worker once per instance (`DOOP_ANTIGRAVITY_WORKER_URL` / `TOKEN`,
  `DOOP_CLAUDE_ACP_WORKER_URL` / `TOKEN`, `DOOP_CODEX_ACP_WORKER_URL` / `TOKEN`, and
  `DOOP_MISTRAL_ACP_WORKER_URL` / `TOKEN`; opt-in via Compose `profiles: [acp, <runtime>]`). Store
  connections in `acp_connections` keyed by `(runtime, owner_id)` where `owner_id` is `'__instance__'`
  for `/admin` or the Doop `user.id` for `/settings`.
- Each worker isolates credentials per profile under `${HOME}/profiles/instance` and
  `${HOME}/profiles/user_<sha256(userId)>`.
- **Admin (`/admin` → Doop Agent, `/api/admin/acp/*`, 404 to non-admins):** manages the
  instance-wide server tier (`userId: undefined`), including which enabled runtime is the instance
  default (`PUT /api/admin/acp/default`), which models users may pick (`allowedModels`), and the
  maximum thinking level (`maxEffort`). Enabled instance-wide workers appear in the composer
  `ModelPicker` (filtered strictly to `allowedModels` and `maxEffort`) for runtimes the user has
  not personally connected, and obey `RESIDENT_TASK_LIMIT` (`0` = disabled, `> 0` = per-user
  allowance, `-1` = unlimited) even if the user also has a personal account on another provider.
- **Settings (`/settings` → Doop Agent, `/api/acp/*`):** enabled whenever the worker env vars are
  set (matching `MISTRAL_OAUTH_CLIENT_ID` for Le Chat). Users sign in with their own Google,
  Claude, ChatGPT, or Mistral account inline, appear in `GET /api/agent-runners` and the composer
  `ModelPicker`, and run as personal BYO (`userId: payerId`), lifting `RESIDENT_TASK_LIMIT` and
  taking priority over the instance tier.
- Every run still isolates credentials and canvas access per requester: fresh temp workspace,
  profile-scoped `HOME`, and a short-lived MCP token whose tool calls recheck the requester's
  canvas edit access and ban state plus the connection's active generation.
- Changing model or thinking level applies to future runs without cancelling active ones; disabling
  or disconnecting invalidates the generation, cancels active runs, and (on disconnect) deletes
  that profile directory on the worker.
- Canvas tasks only: repository imports fail with `409` upfront when routed to an ACP runtime, and
  ACP runtimes are not used for image descriptions or image generation.

## ACP session and tool flow

```text
Doop composer / @mention / automation
  -> resident queue and requester-specific runner resolution
  -> selected local bridge or hosted worker
  -> ACP v1 over stdio -> agy acp --process-per-session
                           |
                           +-> temporary Doop MCP endpoint -> resident tools -> canvas
  <- normalized progress and final result
```

1. Launch a configured, version-checked executable with argument arrays and an explicit working
   directory. Use the supported ACP SDK for framing and typed messages. Pin the SDK and tested CLI
   versions. Identify the client as Doop; do not impersonate another editor to obtain capabilities.
2. Negotiate protocol version and capabilities. Distinguish process availability, authentication
   readiness, and successful task execution. A successful health probe does not establish a login.
3. Create a fresh ACP session for the resident sweep. Supply only the run's approved MCP server
   configuration, including its short-lived bearer credential. Verify support for HTTP MCP, text
   prompts, and screenshot image results before offering the connection for normal visual work.
4. Deliver the resident's role, guidelines, invoked skills, tokens, components, references, and task
   scope. Verify the supported instruction mechanism on the pinned CLI. Use negotiated system-prompt
   support or a documented Antigravity customization; otherwise explicitly package the context in
   the task prompt. Record the chosen mechanism and its limits rather than assuming all agents accept
   the same system-prompt override.
5. Apply the requested model and effort through supported session configuration, send the prompt,
   and consume session updates. Handle method requests concurrently with notifications and the
   outstanding prompt; waiting for the prompt response before handling requests can deadlock a run.
6. Antigravity executes MCP calls through the run endpoint. Tool events received over ACP are display
   data and must never cause Doop to execute the operation a second time.
7. Map the prompt stop reason, process outcome, and accumulated reply into the harness result.
   Preserve the resident's existing screenshot-review and completion checks. A successful ACP turn
   is not sufficient evidence that the requested canvas work is complete.
8. Revoke the run credential, settle in-flight tool operations, close the session where supported,
   and reap its processes. Late updates cannot change a terminal run or a newer run.

Antigravity's guide requires `--process-per-session` for client-configured HTTP MCP servers. This
creates child processes; cancellation and cleanup must cover the process tree, not just the ACP
front process. See the [official ACP guide](https://antigravity.google/docs/ide/extensions/acp/).

## Tool access and authentication

Keep the current resident tool boundary. An MCP request must match an active run and credential,
the recorded requester, the still-enabled connection generation, and current canvas membership and
ban state. Recheck access immediately before a queued tool executes. Only the run's tool list may
execute, using the existing tool implementations and their scope rules. Existing authorized,
read-only reference-canvas access remains subject to those rules.

The first release provides no client filesystem or terminal capabilities for task execution. This
alone does not restrict Antigravity's own tools: ACP does not sandbox its agent. The compatibility
probe must establish a supported configuration that excludes unrelated shell/filesystem tools,
hooks, plugins, and MCP servers from canvas runs, with host isolation as appropriate. Do not copy
Gemini CLI settings and assume Antigravity interprets them identically. If the restriction cannot be
established, revise the execution design before enabling unattended canvas tasks.

For `session/request_permission`, allow only operations covered by the run's verified Doop-tool
policy. Actual authorization belongs to the authenticated MCP endpoint and its per-tool checks.
CLI 1.5.24 supplies no structured MCP permission metadata. Its exact display label may select a
one-call handshake only after the pinned runtime handshake, clean-profile check, restricted custom
agent, sole Doop MCP server, current session ID and dispatcher tool allowlist are established.
The label grants no authority at the endpoint. Do not enable this policy for arbitrary ACP agents
or imported profiles. Reject all requests outside it with an unsupported-permission result.
Pending requests receive cancelled outcomes on stop. General permission dialogs and terminal-based
work are outside the first release; the UI must not imply that denying an ACP request sandboxes a
malicious agent. [ACP security model](https://agentclientprotocol.com/protocol/v1/security)

Authentication stays in the official CLI on its execution host. The initial connection flow may
require a preauthenticated CLI and must show how to reconnect when authentication expires. Hosted
users have separate credential stores; local users explicitly bind their local login to their Doop
connection. Doop does not extract Google refresh tokens or call private model endpoints. Credentials,
login codes, raw stderr, and MCP headers never enter canvas events, model context, or shared logs.

## Progress, lifecycle, and failures

Define a small host-neutral event envelope with a schema version, run ID, monotonic sequence, event
kind, and bounded payload. Start with assistant text deltas, tool status, supported plan updates,
and terminal outcome. Keep provider messages separate from Doop-authored failures. Optional usage
fields are shown only when supplied; they are not Doop billing records.

The run registry binds events to the requester and canvas. Project only canvas-relevant progress to
the existing authorized room; connection details and authentication errors are requester-private.
Do not forward raw ACP messages, tool arguments/results, local paths, private reasoning, or credentials
to collaborators. Escape/sanitize display text and bound buffered text, message size, and update rate.
Coalesce tool updates by tool-call ID and ignore duplicate/out-of-order sequence numbers. Progress
must not manufacture completed tasks, duplicate activity, or mark a frame approved.

Use the existing final reply and task status persistence. Live progress can be transient in the
first release; a reconnecting browser receives the current snapshot and eventual terminal result.
One terminal transition wins across completion, cancellation, timeout, and process-exit races.

- Honor the resident abort signal promptly with `session/cancel`, then bounded process termination
  and reaping if the agent does not stop. Use the existing 30-minute harness deadline as the initial
  maximum, with shorter launch/handshake deadlines and explicit output limits.
- Do not assume ACP has a portable `maxTurns` control. Record whether the runtime can enforce the
  harness request's turn limit; otherwise retain the wall-clock bound and document that difference.
- Preserve ordering and access revocation for in-flight MCP operations. Cancellation cannot promise
  rollback of canvas edits already made, nor release ownership while a tool can still mutate it.
- Authentication failure, quota exhaustion, worker loss, protocol error, and unexpected process exit
  surface as failures on the selected connection. No automatic replay of a partially executed prompt.
  A human retry gets a new run, session, and credential and receives current canvas state.
- A hosted browser disconnect leaves its dispatcher-owned run alive. A worker/dispatcher disconnect
  or restart ends or times out the run and revokes access. Durable restart recovery is not included.
  A local host disappearing is reported as unavailable under the local lease rules.

## Compatibility evidence

Observed on 2026-12-04 with CLI **1.5.24** and SDK **2.12.1**:

- ACP v1 initialization and authenticated session creation succeeded as client `doop`.
- The account advertised eight model IDs and four thinking levels through session config options.
- A real model called the authenticated HTTP MCP fixture's read tool, made exactly one disposable
  mutation, and correctly described its screenshot as red-orange. It repeated the instruction
  marker supplied through `_meta.antigravity.systemPrompt.append`.
- A custom main agent with `tools: []` could not read a disposable marker file, create a file or
  run `pwd`. Internal resource/task helpers remain available.
- The negative probe revealed that global MCP servers remain discoverable despite
  `--include-default-customizations=false`. The hosted worker now rejects profiles with global
  customizations, `~/.agents/` entries, or configured MCP servers before starting a session, while
  allowing CLI-created bootstrap/project state without modifying user files. A clean profile needs
  its own official CLI sign-in; copying a local development profile is unsupported.
- The Linux arm64 Docker image built with the pinned official binary/checksum. Without login its
  process health returned 200 and authenticated catalog discovery returned 503, correctly.

The opt-in hosted resident acceptance test also passed with the isolated account: explicit/default
routing, frame creation and screenshot review, selected-element edit against an attached visual
reference, fresh-session feedback, progress and reply reload, continuation with the browser room
closed, two-user membership revocation, stop/disconnect, worker restart and reconnect. Free-task
usage remained unchanged. The resulting 480×320 frame was also rendered and visually inspected.
Full evidence and regression exceptions are recorded in the plan.

Implementation uses fresh sessions, the system-prompt append extension, and no client filesystem or
terminal capabilities. Unlike the original desktop-profile probe, the isolated hosted login asks
permission for ordinary MCP calls. On CLI 1.5.24, kind `other` and the exact title
`Run mcp_doop_<dispatcher-listed tool>` in the current verified session map to `allow_once`.
No structured MCP permission metadata is supplied by this version. Narrow native permission rules
in `settings.json` did not suppress these ACP prompts in the fixture, so they are not relied upon.
Inherited CLI settings, including blanket permission bypasses, are rejected by the profile check.
The authenticated run endpoint independently checks every actual call;
all other permission requests stop the run. This version-specific mapping must be revalidated on
upgrades. The custom profile has no built-in mutation
tools; internal resource helpers can only see servers present in that clean profile. The 30-minute
deadline is enforced; no portable Antigravity model-turn limit was established. See
[worker setup](../../docs/antigravity-worker.md) for deployment and stream framing.

The [Antigravity CLI documentation](https://antigravity.google/docs/cli/acp/) describes the native
stdio server and cached sign-in. Its [v1.5.1 changelog](https://antigravity.google/docs/changelog/)
states that all account-available models are offered to all ACP clients; the editor guide still
describes older editor restrictions. Discover the installed runtime's actual catalog and capabilities
instead of promising a fixed vendor/model list or relying on editor-name checks.

Hosted delivery starts with an operator-provisioned worker and a CLI-owned login for each user.
The probe and live test establish HTTP MCP/images, instructions, model configuration and the
restricted runtime boundary on that version. Expired login and exhausted quota were not induced
on the live account; deterministic failure handling and the unsigned-worker check cover those
boundaries without claiming a forced live quota test. Linux amd64 execution was not tested.

## Acceptance

1. **Selection:** a task explicitly assigned to Antigravity, and an eligible unpicked task with that
   Settings default, use the requester's connection. Offline, disconnected, or failed connections
   cannot charge or invoke another provider.
2. **Canvas work:** a real supported CLI receives Doop's context, creates or edits the intended frame,
   consumes a screenshot result, and passes the resident's existing completion checks.
3. **Isolation:** two users and two canvases cannot exchange credentials, sessions, events, or write
   authority; reference reads obey the normal tool permissions.
4. **Progress:** streamed text/tool updates appear on the correct task without raw protocol leakage,
   duplicated tool execution, or premature completion. Final reply survives page reload.
5. **Stop:** cancellation, timeout, access revocation, and host failure terminate pending requests,
   invalidate tool access, and leave one truthful terminal outcome. Earlier edits remain visible.
6. **Configuration:** account-advertised model/effort choices round-trip; stale or unsupported picks
   produce an explicit outcome, and no UI promises models absent from the live catalog.
7. **Host behavior:** the chosen host passes its documented availability and reconnect tests. A
   hosted task finishes after the browser closes; a local task requires the desktop host to stay open.
8. **Regression:** existing local Claude, API providers, Gemini pilot routing, approval rules, task
   attribution, and image/import restrictions retain their documented behavior.

## Deferred scope

Session resumption across sweeps, mid-turn steering, general file/terminal permissions, an ACP agent
registry, other ACP runtimes, the second execution host, self-service cloud provisioning, and durable
job recovery are later work. Session persistence must eventually be scoped by user, connection,
canvas, and role, with fresh MCP credentials on every attachment; an ACP session ID grants no access.
