# Plan: Antigravity ACP for the Doop Agent

Spec: [../specs/antigravity-acp.md](../specs/antigravity-acp.md).

Status: implemented and validated in the worktree, 2026-12-04. Antigravity is the first runtime;
the built-in Doop Agent is the consumer. Hosted worker delivery was selected by the user.
The implementation uses fresh sessions and retains the resident queue, tools, and completion checks.

Worktree: `/private/tmp/doop-antigravity-acp`, branch `feat/antigravity-acp`, based on
`feat/integration-packages` at `7cd0ac55`. The numbered breakdown below records the original plan;
this evidence table identifies the implemented test surfaces where proposed filenames changed.

## Completion and evidence — 2026-12-04

| Tasks | Status                      | Evidence                                                                                                                                                                                                                                                                                                                        |
| ----- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1–4   | Complete                    | Official CLI 1.5.24/SDK 2.12.1 handshake, catalog, authenticated read/mutation/image fixture and context marker; isolated-worker negative file/shell/MCP probe; hosted delivery selected.                                                                                                                                       |
| 5–8   | Complete                    | `acpClient`, `acpEvents`, `acpStream`, `antigravityHarness` and `antigravityPermissions` suites cover transport, output bounds, session configuration, permission handling and cleanup.                                                                                                                                         |
| 9–12  | Complete                    | Routing, connection, run-registry, MCP, runner and metering tests; actual resident tasks and screenshot completion checks exercised through the hosted worker.                                                                                                                                                                  |
| 13    | Deferred                    | Local desktop delivery was not selected.                                                                                                                                                                                                                                                                                        |
| 14–17 | Complete                    | Pinned Docker worker in `docker-compose.yml`, concurrent authenticated streaming dispatcher, interactive `agy acp --login` flow, `/admin → Doop Agent` UI, instance-wide server-tier routing & `RESIDENT_TASK_LIMIT` metering, localized progress and cleanup (`antigravityProgressLifecycle`), and isolation/revocation tests. |
| 18    | Complete, with limits below | `antigravityLive.server.test.ts` passed on the final worker: explicit/default selection, image reference and selected-element edit, fresh-session feedback, progress/reload, browser-close continuation, two-user access revocation, stop/disconnect/restart, reconnect and unchanged free-task usage.                          |
| 19    | Checks completed            | 150 focused ACP/resident tests pass; typecheck, lint, knip, production build and doc lint pass. Full-run exception is recorded below.                                                                                                                                                                                           |
| 20    | Complete                    | README, TECHSTACK, both indexes, this spec/plan and `docs/antigravity-worker.md` updated. Production rollout remains an operator action.                                                                                                                                                                                        |

The full regression run reported 5,841 passing tests and three failures. The two browser-related
failures (`prototype.browser` and `frameFit`) passed on a focused rerun (101 tests including the
stream checks). `leftovers.test.ts` still fails its own-process launcher assertion and also fails
in the untouched original checkout. It is an existing process-inventory issue, not an ACP change.
The successful browser rerun also reported a Vite teardown timeout. Neither issue is concealed as
a clean full-suite result.

Live limits: quota exhaustion and expiry of the newly authenticated login were not deliberately
induced; authentication failure and interrupted/invalid streams have deterministic coverage, and a
fresh unsigned worker returned catalog 503. Linux arm64 was built and run; amd64 has a pinned image
recipe/checksum but was not executed here. The 30-minute deadline is exercised with shorter fixture
deadlines. Self-service provisioning, durable restart recovery and local delivery remain deferred.

Compatibility decisions: the CLI creates bootstrap configuration after its first session, so the
profile guard permits only those exact defaults and rejects inherited CLI permission settings.
The isolated account asks permission for MCP calls. Scoped native permission rules did not suppress
ACP prompts, and no structured MCP permission metadata was supplied. The verified runtime/session,
restricted agent, sole Doop server and dispatcher tool allowlist gate a one-call handshake; the run
endpoint independently enforces actual authorization. See the spec's tool policy for the full
boundary. A broad wildcard diagnostic was rejected before execution and was not applied.

No real model calls run in the default automated suite. The live test is opt-in and removes its
disposable worker/server/canvases while retaining the user's isolated login volume.

The final requirement audit also exercises a fake ACP subprocess through the real worker,
dispatcher, resident and HTTP MCP tools (`antigravityResident.server.test.ts`). It verifies one
mutation despite repeated display events, screenshot-gated completion, reply persistence across
a server restart, and sanitized quota failure without free-task charges. Additional fixtures cover
permission/completion cancellation races, a child that ignores SIGTERM, temporary workspace cleanup,
run expiry, safe progress rendering and valid integration tool names containing hyphens.

## Phase 1 — Prove the Antigravity boundary

1. **CLI compatibility probe.** Add an opt-in probe under `scripts/` that initializes the installed
   official `agy acp --process-per-session` as client `doop` in a temporary working directory.
   Record CLI/SDK versions and sanitized capability/configuration summaries. Keep authentication
   and prompts separate from an initialization-only check. Version/help checks already observed
   `1.5.24`; they do not complete this task.
2. **Real MCP round trip.** Exercise a temporary authenticated HTTP MCP fixture with one read tool,
   one harmless mutation, and one image result. Verify client-provided headers reach only that
   endpoint, screenshots reach the model, and the process-per-session launch works. Use a disposable
   canvas for the later resident integration. Retain sanitized outcomes, never tokens or raw logs.
3. **Instructions and restrictions.** Establish the supported way to supply Doop's design context
   and limit the run to its intended tools. Verify unrelated built-in tools, hooks, customizations,
   and MCP servers are unavailable. Inspect permission requests to establish a reliable mapping to
   the run's allowed operations. Confirm cancellation reaps child workers. Record unsupported
   capabilities and the effective timeout/turn-limit behavior in the spec.
4. **Choose delivery host — decided: hosted worker.** Record whether the first release uses the local desktop bridge or a
   per-user hosted worker, and the minimum login flow. Implement only that branch in Phase 4. The
   shared ACP contract should not depend on that choice. Verify the account's live model catalog;
   the vendor guide and changelog disagree about older editor-based model restrictions.

Exit: a documented, repeatable real-runtime result establishes the required MCP, instruction, tool
restriction, and cancellation behavior. If a capability is missing, revise the scoped design before
claiming support; do not conceal it behind a generic success result or provider fallback.

## Phase 2 — ACP engine and event contract

5. **Protocol fixture.** `tests/fixtures/acp/` and `tests/acpClient.test.ts`: a fake stdio agent handles
   negotiation, session creation, interleaved updates and permission requests, prompt completion,
   and cancellation. Cases cover split/coalesced JSON messages, malformed/oversized output, unknown
   optional updates, unsupported protocol versions, failed authentication, and EOF mid-prompt.
   Add the official `@agentclientprotocol/sdk` dependency and pin the tested version in `bun.lock`.
6. **Harness types.** `tests/antigravityHarness.test.ts`: preserve prompt, role/context, tool list,
   cancellation signal, and existing harness-result semantics. Extract shared harness types from
   `server/localAgentRuns.ts` only as needed; keep existing Claude job/model validation intact.
   Place Node process work in a focused `server/acpClient.ts`/`server/antigravityAgent.ts` boundary,
   or the equivalent host module chosen after Phase 1. Browser code must not import it.
7. **Normalized updates.** `tests/acpEvents.test.ts`: validate run IDs, sequence numbers and payload
   bounds; merge tool updates by ID; discard stale/duplicate events; handle unknown optional kinds.
   Define the host-neutral contract in `shared/acp.ts`. Produce bounded assistant text, tool status,
   supported plan updates, and one final result. Raw arguments, MCP headers, stderr, local paths,
   and private reasoning are excluded from the projection sent to canvas collaborators.
8. **Lifecycle.** `tests/antigravityHarness.test.ts`: cover permission requests while prompt is
   outstanding, permission rejection, cancellation while a request is pending, cancellation racing
   completion, launch timeout, hanging output, nonzero exit, and a child surviving its front process.
   Implement bounded shutdown, process-tree cleanup, temporary-file cleanup, and a single terminal
   transition. No failed prompt is automatically replayed.

Exit: deterministic tests prove the client can drive the negotiated protocol without deadlock,
unbounded output, duplicate execution, or process leaks. These tests do not establish live login.

## Phase 3 — Resident routing, ownership, and tools

9. **Selection.** Extend `tests/agentRunner.test.ts`, `tests/agentRunners.test.ts`, and add
   `tests/antigravityRouting.test.ts`: explicit picks and Settings defaults route to the requester's
   connection; another user's account cannot be selected; offline/disconnected/expired connections
   never fall through to API providers. Cover the existing Gemini pilot override interacting with
   an explicit Antigravity selection. Update `shared/agentRunner.ts`, `server/agentDefaults.ts`,
   `server/agentRunners.ts`, and `server/agentModel.ts` with a dedicated `runHarness` implementation.
10. **Connection state.** `tests/antigravityConnections.server.test.ts`: round-trip enabled/default
    choices and model/effort selections, invalidate a connection generation on disconnect, reject
    client-supplied host destinations, and distinguish host liveness from authenticated readiness.
    Add host-neutral preferences and a host binding using a focused schema/migration and routes.
    Keep Google credentials in the selected execution host, outside browser responses and Doop's
    generic API-key storage. Do not change the default merely because a connection was added.
11. **Run authorization.** `tests/antigravityMcp.test.ts`: real HTTP/MCP transports verify correct
    run credentials, per-user/per-canvas isolation, allowed tools, image content, queued-call
    serialization, membership/ban/connection revocation, expiry, and denied late calls. Build the
    run registry and temporary MCP endpoint using the existing local/Gemini patterns. Recheck
    authorization at execution time and retain ownership until in-flight mutations have settled.
12. **Resident completion and metering.** Extend `tests/residentChecks.test.ts`,
    `tests/residentApproval.test.ts`, and the harness queue tests: Antigravity receives all applicable
    design context; a completed ACP turn still undergoes resident validation; quota/auth errors
    produce connection-specific failures; screenshot/tool activity is counted once. Test that the
    user's harness does not consume server-funded free-task credit or become an implicit image
    describer/import provider. Guard unsupported routes before work is queued or billed.

Exit: a fake Antigravity subprocess completes a real resident task through MCP with the same canvas
rules as other harnesses. Existing provider-routing and metering suites remain green.

## Phase 4 — Deliver the chosen execution host

13. **Local branch, if selected.** Add native lifecycle tests and browser bridge tests for launch,
    progress, cancel, account switching, lease expiry, and closing the app. Add Antigravity-specific
    native commands alongside the Claude bridge, using the Phase 2 event contract. Reuse shell-path
    discovery and cleanup patterns without broadening arbitrary-command access. Decide explicitly
    whether to use the Rust ACP SDK or a packaged Node helper; account for Windows/Linux and the
    macOS Chromium target. Do not assume system Node is installed or rewrite working Claude support.
    Initial onboarding can use an installed, already authenticated `agy` and expose clear reconnect
    instructions. A cloud browser cannot launch this local connection without its desktop host.
14. **Hosted branch, if selected.** `tests/antigravityWorker.test.ts`: authenticate dispatcher requests,
    bind the worker to one user, reject a second concurrent run, stream bounded normalized events,
    cancel on dispatcher loss, and clean up on shutdown. Add an Antigravity worker image and
    dispatcher integration using the Gemini pilot as a reference. Use an authenticated streamed
    response or equivalent defined channel; document framing, limits, and terminal/error semantics.
    The dispatcher, not a browser request, owns that connection. Test browser-close continuation
    separately from dispatcher-close cancellation. Pin the CLI, isolate credentials per user,
    allowlist subprocess environment, and document operator login, enrollment, removal, and cleanup.

Exit: the selected host satisfies spec acceptance 7. The unselected branch stays deferred; shipping
one branch does not depend on completing both or on self-service cloud provisioning.

## Phase 5 — Connection picker and live progress

15. **Connection and settings.** `tests/antigravityConnection.test.tsx`: list the connection and host
    availability, enable/disable it, choose it as default, and show reconnect/quota/unavailable states
    without exposing authentication data. Add the connection to `src/components/ModelAccount.tsx`
    or a dedicated row composed there. `tests/antigravityModels.test.ts` verifies opaque option IDs,
    refreshed catalogs after reconnect, invalid picks, and agent-reported changes. Extend the
    existing picker using advertised options rather than a hard-coded Antigravity model roster.
16. **Task progress.** `tests/antigravityProgress.test.tsx` and server room tests: bind updates to
    the right run/tasks, render streamed text and tool status, preserve final replies after reload,
    keep connection errors private, and ignore stale updates after cancel/reconnect. Extend
    `shared/types.ts`, the room broadcaster, `src/lib/ws.ts`, and `src/components/AgentChat.tsx`
    as needed. Do not turn ACP tool reports into extra calls or completed Doop activity entries.
17. **Controls and wording.** Test stop while running and while a permission response is pending.
    Show rejected unsupported operations as actionable failures; a general permission dialog is
    deferred. Make local-open-app or hosted-background behavior explicit. Add English and pt-BR
    strings and run the existing locale checks.

Exit: a person can select Antigravity, submit a task, observe its progress, stop it, and read its
final result using the normal Doop Agent interface.

## Phase 6 — Live acceptance and release documentation

18. **Live smoke test.** On the pinned CLI and a real eligible account, run every numbered acceptance
    case in the spec on disposable canvases. Include a selected-element edit with a visual reference,
    screenshot inspection, a follow-up that receives current context in a fresh session, revoked
    access during a run, cancellation, expired login/quota failure when reproducible, and a host
    restart. Record actual observed results and unexercised cases separately. For hosted delivery,
    verify that closing the browser does not stop the job. Do not claim automatic restart recovery.
19. **Regression checks.** Run the new focused suites and existing local-agent, Gemini-cloud,
    runner-selection, resident queue/check/approval, and relevant metering/import tests. Run
    `bun run typecheck`, `bun run lint`, `bun run knip`, `bun run test`, and `bun run doc-lint` as
    required by the changed surfaces. Local delivery also runs native tests/builds for affected
    desktop targets. The documentation-only change requires formatting and doc lint, not these suites.
20. **Docs and rollout.** Update this spec with verified behavior and the chosen host. Mark only
    completed tasks in this plan. Document setup, supported CLI/SDK versions, model discovery,
    availability, cancellation/partial edits, and disconnect in README and the relevant host guide.
    Add the implementation to `.context/TECHSTACK.md`; keep both child indexes current. Make the
    connection opt-in and retain existing providers. Deployment and live-account validation are
    separate from merging code or passing fake-agent tests.

Exit: spec acceptance is backed by test results and real-runtime evidence. Deferred capabilities
remain explicitly deferred; they are not requirements for this first Antigravity integration.
