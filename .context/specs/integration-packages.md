# Integration packages

Why: a self-hosted instance runs integrations Doop does not ship, written and released outside this repo. The first
two are a localisation manager (flip a page or layer between languages) and a planning-tool integration (link
layers, or elements inside them, to tickets). This spec is the contract their authors build against; their own
designs live in their repos. Plan: [../plans/integration-packages.md](../plans/integration-packages.md).

## Model

- A package is prebuilt code the operator mounts into the server. It is trusted: it runs in the server process and
  in the editor page with the access the built-in integrations (Linear, Slack, Storybook) have. There is no sandbox
  and no permission prompt; installing one is the operator taking responsibility for it.
- It fills the registries the built-ins fill: `ServerExtension` in `server/extensions.ts` and `ClientIntegration`
  in `src/integrations/index.tsx`, and it shows on the Integrations page.
- Switches are where they are for the built-ins today: the instance runs what is in its directory, and a person
  connects a package that has a connection. Nothing is set per workspace.
- Installing, updating and removing a package is a change to the mounted directory and a restart. Doop is never
  rebuilt.

## Package

```
integrations/<id>/
  manifest.json
  server.js       optional
  client.js       optional
  client.css      optional
  migrations/     optional
```

- `manifest.json`: `id`, `name`, `version`, `apiVersion`, and which of the files it has.
  - `id`: lowercase letters, digits and single dashes, starting with a letter and not ending with a dash
    (`[a-z][a-z0-9]*(-[a-z0-9]+)*`), at most 40 characters, unique on the instance and not one Doop keeps (`RESERVED_INTEGRATION_IDS`): a
    built-in's, `packages`, the core's automation step types (`agent`, `pull`; a package's step's `type` is its id),
    and every first segment of Doop's own routes below `/api/canvases/:id/` (`frames`, `components`, `comments`,
    `tokens`, `pages`, `guides`, `members`, …; `tests/integrationManifest.test.ts` reads the server's routes and fails
    on one not listed). As for a built-in it is the URL segment (`/api/integrations/<id>/…`,
    `/api/canvases/:id/<id>/…`, `/webhooks/<id>`) and the package's key in the Integrations status object.
  - `apiVersion`: the version of Doop the package was built against, `<major>.<minor>.<patch>` (`"0.17.0"`): the
    APIs below are Doop's and are versioned with it, one version line. The server's is Doop's own version
    (`INTEGRATION_API_VERSION` in `shared/integrationManifest.ts`, the root `package.json`'s, which release-please
    bumps), and it loads a package as a caret range (`^apiVersion`) would: the server is that Doop or newer, on its
    line, the same minor while Doop is 0.x (where a breaking change bumps the minor) and the same major from 1.0.
    Anything else is refused naming both versions (`apiVersion 0.18.0 is newer than this server, Doop 0.17.2: …`,
    `apiVersion 0.16.4 is not supported: this server is Doop 0.17.2, which loads packages built for Doop 0.17.0 up
to 0.17.2`).
- `server.js`: an ES module for Node 26 with its dependencies bundled. Its default export is a function the loader
  calls with the server API: `(doop: IntegrationServerApi) => ServerExtension`. A mounted folder cannot resolve
  Doop's modules (Node has no import map), so everything it needs from Doop comes through that argument; its types
  come from `import type`, which nothing resolves at runtime.
- `client.js`: an ES module for the browser with its dependencies bundled except `react`, `react/jsx-runtime`,
  `react-dom` and `@doop-design/integration-api`, which the page's import map resolves to Doop's own copies. Its
  default export is the `ClientIntegration`.
- `client.css`: loaded with the page. It can use the design tokens (the custom properties of `src/styles.css` are
  global). Tailwind classes Doop's own build does not use do not exist.
- `migrations/`: a drizzle-kit output folder (SQL files and `meta/_journal.json`). Tables are named `<id>__…`: the
  id's dashes as underscores, then two underscores (`tablePrefix`, `server/integrationMigrations.ts`), so no
  package's tables can be another's (an id has no two dashes in a row) or Doop's (none of Doop's has two
  underscores in a row).
- Code both sides run (a compose transform, below) is bundled into both files.

## Installing

- `DOOP_INTEGRATIONS_DIR` (`server/env.ts`), default `integrations` under the working directory, so
  `/app/integrations` in the image. `docker-compose.yml` mounts `./integrations` there.
- Restart to install, update or remove a package. Removing a folder leaves its tables in place.
- One process per database (One process, below).

## One process

Doop runs as one process per database. Its canvases, frames, rooms, workspace membership and write boundary live
in that process's memory (`server/store.ts`, `server/journal.ts`), and packages rely on it as Doop does: what a
package's `loadPages` reads for `compose` is in this process's memory, `doop.broadcast` reaches the rooms of this
process, notices queue in it in commit order, `doop.getCanvas` is the canvas as this process holds it, and a
package's own in-memory state (a cache, a queue, a worker's timer) is the only copy. A second process on the same
database would have a store of its own that the first's writes never reach. Packages therefore need no
cross-process coordination of their own, and must not be written as if Doop scaled out.

The one moment two processes meet is a deploy that starts the new process before the old one has stopped. Both run
migrations at boot, so each package's migrations run under a Postgres advisory lock (`pg_advisory_xact_lock`, one
key for every package, `MIGRATIONS_LOCK` in `server/integrationMigrations.ts`), taken as the first statement of
their transaction: the second process waits, then finds them run. One key rather than one per package, so no other
package's tables appear while a package's are compared (Server loading, step 3). PGlite is one process's by
construction.

## Server loading (`server/integrationLoader.ts`)

At boot, before anything reads `extensions`, for each folder in id order (two folders giving one id, by folder
name), everything that can be refused without the database first, so a package that cannot load never migrates:

1. Read the manifest (`shared/integrationManifest.ts`, zod). Refuse it when it is invalid, names a file the folder
   does not have, takes an id already in use (a built-in's, or one an earlier folder gave, loaded or not: `id "…" is
already the package's in the folder "…"`), or carries an `apiVersion` this server does not support
   (`INTEGRATION_API_VERSION`: a newer Doop, or another line). A manifest that cannot be read for any reason but its absence is refused with the
   error (`manifest.json could not be read: …`, the error for admins alone).
2. Read `client.js` and `client.css` into memory (`… could not be read: …`), and import `server.js` (bounded by
   `DOOP_INTEGRATIONS_HOOK_MS`, 5 s, the bound of every package hook Doop waits on, `withinHookBound` in
   `server/integrationHooks.ts`) and check its default export is a function. Its top level runs before the
   migrations: it is handed nothing of Doop's, so it cannot reach the database.
3. Run its migrations (`migratePackage`, `server/integrationMigrations.ts`), on Postgres and PGlite alike: the
   pending ones of its folder, by drizzle-kit's `when`, journaled in `drizzle.__integration_<id>` in the format
   drizzle's migrator keeps, all in one transaction Doop holds, under the advisory lock (One process). A journal holding a migration the folder does not
   have (by its `when`) is a version older than one that ran here, whose code would not match the tables: the
   package is refused (`the database ran 1 migration of it that its folder does not have …`) before anything runs,
   and so is a package with no `migrations` whose journal has any. Before it commits, the database's tables
   (`information_schema.tables`, every schema but the system ones) are compared with what they were before the
   first statement: a table made or dropped (a rename is both) anywhere but the current schema, or there under a
   name without the package's prefix, refuses the package (`its migrations made "…", outside its tables (named
"<prefix>…")`), and the transaction is undone, so nothing of them stays. Postgres's DDL is transactional, so
   the check sees exactly what the migrations did and the undo takes all of it back; reading the SQL for
   `CREATE TABLE` names would miss a `DO` block, `CREATE TABLE AS`, `SELECT INTO`, a quoted or qualified name.
   What it does not see is a change to a table that stays (a column added to one of Doop's): a package is
   trusted not to.
4. Call `server.js`'s default export, bounded too: a factory that has not answered by then refuses the package.
5. Check its extension (`extensionProblems` in `server/extensions.ts`, which a test holds the built-ins to as well)
   and its MCP tools (MCP tools, below), and refuse it for any problem with them (`its extension is refused: …`,
   `its MCP tools are refused: …`).

What an operator can get wrong in the directory is said rather than skipped: a link to a folder that is not there is
listed as not loaded (`the folder is a link to …, which is not there`, the path for admins alone), a plain file
beside the packages is left out, and a `DOOP_INTEGRATIONS_DIR` that does not exist is logged once
(`[integrations] no integration packages: … does not exist`).

The factory runs before the package is checked, so it should only build its `ServerExtension`. What it subscribes
to through the API (`onCanvasEvent`) is held until the package is accepted and dropped if it is refused
(`integrationApi` answers the API with `accept` and `refuse`); anything else it starts is beyond the loader's reach.
Long-running work (timers, polling, queues) belongs in `startWorker`, which only an accepted package's extension is
asked for.

Loading is a boot step, not a top-level `await` in `server/extensions.ts`: migrations need the database, which
`initDb()` opens in `server/index.ts` once every module has loaded. Right after it, `loadIntegrationPackages()`
(handed the names of Doop's own tools, `doopMcpToolNames()` and the resident's `RESIDENT_TOOL_NAMES`) appends each
loaded package's `ServerExtension` to `extensions`, after the built-ins, and `mountIntegrationRoutes()` mounts the
OAuth round trips and connect routes `server/integrations.ts` used to mount as it loaded. Everything else reads
`extensions` when it runs: the webhook and canvas routes and the workers `server/index.ts` starts after that point,
`server/mcp.ts` per request, `server/resident.ts` per Doop Agent run, `server/automations.ts` per run. A package that
fails a step is skipped and logged (`[integrations] <id> not loaded: <reason>`); the server starts without it, and
`GET /api/integrations` lists every folder as `packages`, with whether it loaded and why not (by its folder name when
its manifest could not be read), which the Integrations page shows. The reason is given in full to an instance admin
(`isAdmin`) and kept in the log; anyone else is told which step failed without what its error said (`server.js could
not be imported`, `server.js failed`, `migrations failed`), since Node's, the database's and a package's own errors
can name the server's paths or a statement. A reason Doop words itself (a manifest problem, a refused tool, a bound
run past) is the same for everyone.

## Hooks that fail (`server/integrationHooks.ts`)

A package's mistake costs what that hook would have given and nothing else, for the built-ins too (they are called
the same way, so a built-in whose worker or status throws on a misconfigured instance does not take the server or
the Integrations page down either):

- `webhookRouter`, `canvasRouter` and `connectRouter` that throw, or answer something Express cannot mount (a
  promise, an object, nothing; `routerHook`): the router is not mounted, and its routes answer 404. Every `/api/…`
  and `/webhooks/…` path no route takes answers a JSON 404 (`{ error: 'not found' }`), a package's included, never
  the app's page, which in production would answer such a GET with a 200. A router hook that
  is not a function, or is an async function (whose answer is always a promise of a router), refuses the package as
  it loads (`extensionProblems`).
- `startWorker` that throws or rejects (`awaitedHook`): the server goes on without that worker.
- `connectionStatus` that throws, rejects, runs past `DOOP_INTEGRATIONS_HOOK_MS` or answers what JSON cannot carry
  (`jsonCopy`): `GET /api/integrations` answers, with `{ error: 'its connection status could not be read' }` under
  the extension's id. Every extension's is asked at once, so a slow one holds up no other.
- A notice (`onFramesCopied`, `onFrameWritten`, `onCanvasDeleted`; Notices, below) that throws, rejects or runs past
  the bound (`queueNotice`): the package misses what it was told, and its next notice goes on.
- `compose.strip` that throws, or answers something other than a document: the write is refused and nothing of it
  is kept, since what the strip would have taken out would otherwise be stored as the design. On the server
  (`withoutIntegrations`, `server/frameCompose.ts`) for a package the writer did not compose itself: a
  `WriteRefusedError`, answered 422 by REST, `refused` by the agent API, and as a refusal by an MCP tool, a stream's
  chunk and the Doop Agent. A writer that composed the package (a browser naming it,
  `COMPOSES_INTEGRATIONS_HEADER`) ran its `strip` before it sent, so the server does not run it again; a browser
  names only the packages it composes (Frame pipeline, Clients that do not compose a part). In the browser,
  `frameSource` throws `IntegrationStripError` (`src/lib/frameCompose.ts`), and FrameView's save of the runtime's
  edit and `api.updateFrame` refuse the save with a notice and send nothing. Each failure is logged, at most once a
  minute per package on each side, the server's line counting the failures since the one before.

- A rejection a package leaves unhandled, at any time, boot included: logged (`[unhandled-rejection]`), never the
  end of the process. Its handler is installed before `initDb()`, ahead of the packages' code (a boot step that
  fails still ends the process: a rejected top-level await is not an unhandled rejection).

Each of the others is logged the first time per extension and hook (`[integrations] <id> <hook> failed: …`, or `… timed out: …` for
a notice past the bound). What Doop waits on is bounded by `DOOP_INTEGRATIONS_HOOK_MS` (`withinHookBound`): the
import and the factory at boot (Server loading), `loadPages` and `evictPages` (Frame pipeline), `initData` (Room
data), `connectionStatus`, each notice; an automation step's action has its own, longer bound
(`DOOP_INTEGRATIONS_ACTION_MS`, Automation steps).

## Server API (`server/integrationApi.ts`)

What a package gets from Doop, versioned by `apiVersion`:

- Shared libraries, so a package uses Doop's instances: `express`, `zod` (zod 4: a schema of zod 3 or zod/mini is
  not one of Doop's), `drizzle` (`drizzle-orm` and
  `drizzle-orm/pg-core`, so the tables a package defines are tables of the same drizzle as `db`), `db`, and
  `sealedText` for credentials (`server/db/schema.ts`, sealed by `server/secretBox.ts`).
- `db` is typed `IntegrationDb`: drizzle's Postgres database with no schema (`PgDatabase<PgQueryResultHKT>`), on
  Postgres and PGlite alike, for the package's own tables. Doop's tables are not part of the API: a package reads
  Doop's data through the functions below, and a Doop table becomes API only by being added to
  `IntegrationServerApi` on purpose.
- `config`: the environment variables named `DOOP_INTEGRATION_<ID>__<NAME>` (the id upper-cased, dashes as
  underscores, then two underscores before the name), read in `server/env.ts`, the one file that may read
  `process.env`. An id has no two dashes in a row, so one id's prefix never begins another's: `foo` reads
  `DOOP_INTEGRATION_FOO__…` and never `foo-bar`'s `DOOP_INTEGRATION_FOO_BAR__…`.
- Reads: canvases and frames from the store (`getCanvas`, `getFrame`, `loadFrame`), `canvasRole`, and
  `withFrames(canvasId, frameIds, work)` (`store.withFrames`): loads and holds only those frames' pages and the
  canvas's component mains for the duration of `work`, releasing the hold when `work` settles, so an
  `htmlFreeCanvasRoutes` handler can read or write specific frames without loading the whole canvas. What the reads
  answer is Doop's own object, a live view that changes as the canvas does, so it is typed deeply read-only
  (`DeepReadonly<Canvas>`, `DeepReadonly<Frame>`): a package changing it would change Doop's memory behind every
  write boundary, unstored and unbroadcast. Writes go through the functions below. `canvasRole` takes the read-only
  canvas.
- Writes: `runCanvasWrite` (`server/canvasWrites.ts`), `ensureElementId`, `ensureElementIds` (Element ids, below).
  Inside a write boundary (a request, a tool call, an `operation`) each is part of it; called outside any (a worker,
  a timer, a notice, a hook after its request), each opens an operation of its own (`runOperation`), committed when
  it resolves and undone when it rejects, so a package never writes the store unguarded.
- `operation(name, work)`: `work` as one operation of the package's own (`runOperation` in `server/workBudget.ts`,
  named `integration <id>: <name>`): one write boundary and work budget, all of its writes committed when it
  resolves and all undone when it throws or rejects. It is never part of a request it is called in (`detached`):
  for a worker or notice that writes several things that belong together.
- Room: `broadcast(canvasId, payload)` (Room data, below).
- Rendering: `bumpRender(canvasId, key)` and `restyle(canvasId, frameIds)` (Frame pipeline, below).
- Events: `onCanvasEvent` (`server/events.ts`). One subscribed while the factory runs starts once the package is
  accepted; a refused package's never starts.
- Errors Doop tells apart by class: `errors.AutomationPullError` (thrown with `'reconnect'`, a step's run offers the
  reconnect) and `errors.OAuthStartError` (an OAuth start answered with its status and message). A package cannot
  import them, so it throws these.

Each export is documented where it is defined. They are versioned with Doop: a change that breaks a package is a
breaking change of Doop's (`feat!`, which bumps the minor in 0.x and the major from 1.0), and an addition loads on the
Doop it came in and later ones of its line.

## `ServerExtension` hooks

Unchanged: `id`, `webhookRouter`, `startWorker`, `connectionStatus`, `oauth`, `connectRouter`, `canvasRouter`,
`runAutomationPull`, `runAutomationAction`. `registerMcpTools` and `mcpGuideLines` keep their shape and reach the Doop
Agent too (MCP tools, below).

New:

| Hook                                     | Called from                                                                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `onCanvasDeleted(canvasId)`              | `persist.deleteCanvas` (`server/db/persist.ts`), once the canvas's frame and canvas rows are deleted; a notice                     |
| `onUserDeleted(userId)`                  | `purgeUserData` (`server/accountDeletion.ts`), before the account's canvases go; bounded, and a failure stops the deletion         |
| `sealedColumns`                          | appended to the reseal list in `server/secretBackfill.ts`                                                                          |
| `loadPages(canvasId, pageIds, frameIds)` | awaited inside `store.loadPages` (`server/store.ts:216`)                                                                           |
| `evictPages(canvasId, pageIds)`          | `store.evictIdle` (`server/store.ts:479`)                                                                                          |
| `initData(canvasId, userId)`             | the room's `init` (`shared/types.ts:675`)                                                                                          |
| `compose`                                | Frame pipeline, below                                                                                                              |
| `onFrameWritten(change)`                 | for each `frame:created`, `frame:updated` and `frame:deleted` the room is sent (`broadcast`), once its row (or deletion) is stored |
| `onFramesCopied(copied)`                 | Where a frame came from, below; a notice                                                                                           |
| `onElementsCopied(copied)`               | Where an element came from, below; a notice                                                                                        |
| `htmlFreeCanvasRoutes`                   | the REST middleware's `canvasRouteTarget` (`server/index.ts`), Canvas routes below                                                 |
| `automationStep`                         | Automation steps, below                                                                                                            |

`change` is `{ canvasId, frame }`, or `{ canvasId, frameId, deleted: true }`; a notice. `loadPages` exists so that
what `compose` needs for a frame is in memory before anything renders it: composition is synchronous.

### Notices

`onFramesCopied`, `onElementsCopied`, `onFrameWritten` and `onCanvasDeleted` tell a package what has happened, once
it is committed and in the database. Each extension hears them in the order they were queued, one at a time
(`queueNotice`, `server/integrationHooks.ts`): a notice is called once the extension's previous notice has returned,
or, when it answered a promise, settled. So a package that copies its rows in `onFramesCopied` or `onElementsCopied`
has them in place when `onFrameWritten` tells it of the write, and needs no queue of its own for that. Extensions do
not wait on each other.

- Stored first: a notice waits, unbounded and before its own bound starts, for what it tells of to be in the
  database (`queueNotice`'s `stored`): `onFrameWritten` for the frame's row as it was when the notice was queued
  (`persist.frameStored`: its write generation landed, after the 400 ms debounce, a write in flight or a failed
  write tried again) or, for a deletion, for the delete (`persist.frameDeleted`); `onFramesCopied` for every copy's
  row; `onElementsCopied` for the destination frame's row; `onCanvasDeleted` for the canvas's frame and canvas rows
  (`persist.deleteCanvas` hands its deleters that deletion). A frame deleted before its row landed is told of once the
  deletion has. The room hears at the commit,
  as before; only the packages wait. So a crash between a commit and the write of its row leaves no package row
  naming a frame state the database does not have: the package was never told (nothing is told again after a
  restart, and what the crash lost was never stored). What it can leave is a package behind: rows about a frame
  deleted, or a version stored, that the crash kept it from hearing of. The notices after one waiting wait with it,
  in order, so a database that cannot take a frame's row holds that extension's notices in memory until it can
  (`tests/integrationNoticeDurability.server.test.ts` kills the server between a commit and its row).

- Order: commit order. Within one operation, the order its effects were queued: a page copy's `onFramesCopied`, then
  each of its frames' `frame:created`; a frame's create, update and delete in turn. A canvas copy, durable before its
  request ends, is told as it is stored (Where a frame came from, below).
- Bound: each notice gets `DOOP_INTEGRATIONS_HOOK_MS` (`withinHookBound`). One that throws, rejects or has not
  settled by then is logged once per extension and hook (Hooks that fail), and the next notice is called. One cut
  off is not stopped: what it does after the bound may overlap the notices after it. A package slower than the
  writes it is told of falls behind: its notices wait in memory, in order.
- `change.frame` is a copy of the frame as that version was, taken when the notice was queued (`frameAsIs`,
  `server/frameHtml.ts`; its `html` when that was in memory), since a notice may run after the frame was written
  again. `doop.getFrame` reads the frame as it is now.
- A notice runs outside any request's write boundary: nothing it writes is undone with the request it follows.
- Shutdown waits for every queued notice, and those the requests finishing meanwhile queue, before the database
  closes, within `SHUTDOWN_LIMIT_MS` (`noticesSettled` in `server/index.ts`; each notice is bounded on its own, and
  the limit bounds the whole wait, a long queue included); the `[shutdown]` line counts the notices
  waiting. The first `persist.flush` writes every frame a notice waits for, so they run before the database closes.
  `POST /test/settle-writes` waits for them too. `onCanvasDeleted`'s notice is also a background write of
  `persist`, which `persist.flush` waits for.
- Not notices: `onUserDeleted`, which `purgeUserData` awaits itself, before the account's canvases go: every
  extension's at once, each within `DOOP_INTEGRATIONS_HOOK_MS`. One that throws, rejects or runs past the bound is
  logged and stops the deletion before anything of Doop's goes (`AccountDeletionRefused`), since nothing would ask
  it again; `POST /api/auth/delete-user` answers 503 `INTEGRATION_DELETION_FAILED` naming the integrations, and the
  account stays for the person to try again; `evictPages`, paired with `loadPages` as pages load and go, which a queue could hold
  past the next load; and `onCanvasEvent` listeners, a subscription of the API that Doop's own listeners share.

## A package that is not loaded

A package can be missing for a boot or longer: its folder removed or being replaced, refused as it loads (a
migration that failed, a factory past its bound), a version waiting on a fix. What Doop does meanwhile that the
package would have heard of reaches it when it is back (`server/integrationAbsence.ts`):

- Doop keeps every package that has ever loaded (`integration_packages`, migration 0069), with the hooks it had when
  it last did (`onUserDeleted`, `onCanvasDeleted`, `sealedColumns`), written as the loader finishes
  (`rememberPackages`). Reading and updating this ledger is a required boot step: a database failure stops startup
  rather than continuing blind to absent packages.
- A deletion one of them would have been told of while it is not loaded (an account in `purgeUserData`, after the
  loaded integrations have let go of it; a canvas, recorded inside the same database transaction as `persist.deleteCanvas`
  so a crash or shutdown never splits the deletion from its replay notice) is
  kept for it (`integration_missed_deletions`: package, `user` or `canvas`, the id, when), for each package not
  loaded that had the hook.
- When it loads again, `catchUpPackages` tells it each one, in the order they happened (`seq`), after the store is
  read and before the server listens, so it hears of them before it serves anything and reads the canvases as they
  are (a deleted one gone). Each is bounded by `DOOP_INTEGRATIONS_HOOK_MS`; one that throws or runs past it is logged
  and kept for the next boot, and the ones after it still go, since each concerns its own account or canvas. A boot
  gives this a minute in all (`CATCH_UP_MS`); what is left waits for the next. A deletion of a kind the package no
  longer has the hook for is dropped. The boot logs how many it told and kept.
- A deletion told late is told after the fact: the account and its canvases are gone by then, so a package's
  `onUserDeleted` must delete by the id it is given, not by what it finds of the account in Doop.
- Sealed columns: `resealSecrets` reseals the columns of the extensions loaded at boot. A package that has sealed
  columns and is not loaded at a boot that reseals (encryption configured) is marked (`reseal_pending`, and a
  `[secrets] not resealed …` log line): its rows may still be sealed under a key rotated out meanwhile. When it loads
  again its columns are resealed before the server listens (`resealColumns`), and the mark is cleared once none
  failed.
- For operators: a key in `SECRETS_ENCRYPTION_KEYS` must stay while any package is marked; a package removed for good
  is forgotten by deleting its row in `integration_packages` and its rows in `integration_missed_deletions`, which
  the boot names (`[integrations] <id> has loaded before and is not loaded now: N deletion(s) are kept …`).

## Canvas routes

- `canvasRouter` is mounted at `/api/canvases/:id/<id>` behind the session gate. Express hands a router only the
  parameters of its own paths, so a package builds it with `Router({ mergeParams: true })` to read the canvas id as
  `req.params.id` (the types package's README says so, with an example). Before any canvas route runs, the
  REST middleware reads the frame HTML it needs into memory and holds the canvas until the response is done: for a
  package's routes, the whole canvas.
- `htmlFreeCanvasRoutes` lists the package's routes that read no frame HTML up front — reads and writes alike (`GET`,
  `POST`, `PUT`, `PATCH`, `DELETE`) — as `[method, RegExp]` pairs, the pattern tested against the path below the
  router's mount (`['GET', /^\/export$/]` is `GET /api/canvases/:id/<id>/export`; the mount itself is `/`; no `g` or
  `y` flag, since `test` would keep its place: a package with one, or with an entry that is not a method and a RegExp,
  is refused as it loads). Nothing is read or held for those, as for Doop's own `HTML_FREE_CANVAS_ROUTES`
  (`htmlFreeIntegrationRoute` in `server/extensions.ts`, which `canvasRouteTarget` asks after every rule of its own),
  so a large canvas's state, export, or DB-only write route no longer reads every page. A frame's `html` throws there
  unless the handler reads it first (`doop.loadFrame`) or runs inside `doop.withFrames(canvasId, frameIds, work)`,
  which loads and holds only the named frames' pages and component mains while the handler reads or writes them via
  `doop.runCanvasWrite`; `ensureElementId` and `ensureElementIds` read their frame themselves. A list of patterns
  rather than a flag on the router, since the middleware runs before the router and Doop's own list has this shape.

## Element ids

- `ensureElementId(frameId, selector, by, like?)` is the editor's stamp (`POST /api/frames/:id/element-id`) for one
  element. `ensureElementIds(frameId, selectors, by)` is the same for many elements of one frame: the
  `stamp-element-ids` command (`actions.stampElementIds`, also the boot backfill of comments), every stamp in one
  annotation write (sign-off stands, no version, `updatedAt` one step on), answering the id per selector in order,
  null where the selector finds nothing or cannot be read, and `frame`.
- The editor's stamp carries `like`, the runtime's excerpt of the live element (its probe snippet, also a comment's
  and an element link's), and is refused when the stored element at the path is not the one it describes. The live
  document has every package's part composed in, so `like` is matched against the stored element, and, when that
  fails, against the element the same path finds in the frame as composed (`composedHtml`; `stampElementId`'s
  `composed`, `server/elementIds.ts`): an excerpt carrying a package's text or attributes vouches. A package's part
  never adds, removes or moves the body's elements (Frame pipeline), so the path names the same element in both.
- A selector longer than `MAX_ELEMENT_SELECTOR_CHARS` (1,000, the bound the `/element-id` route holds a browser to)
  is not followed: `ensureElementId` answers undefined, `ensureElementIds` null for it. It is never cut to the
  bound, which could leave a path to another element, an ancestor.
- Both read the frame into memory first if it is not, and resolve only once a stored copy of the frame carries the
  ids: the write is a sub-commit (`checkpoint()`) that stands whatever becomes of the request, it is put in
  `unsavedStamps` and stored at once (`stampSaved`, `persist.saveFrameNow`), and an id is handed out only after
  that, whichever call made it. So a package writes its rows naming the ids after the frame that carries them, and
  a crash between the two leaves a stamped frame with no rows, never rows naming an id the frame lacks. The room
  hears of the stamped frame at the sub-commit, before the save is awaited and so before the request the stamp is
  part of ends (both `ensureElementId` and `stampElementIds`); a frame deleted while the save was out is not shown
  again after its deletion. Undefined when the frame is gone, is being streamed into, or could
  not be stored.

## Where a frame came from

A package keeping data per frame (and per element id inside it) hears which frame a new one was made from, so its
data can follow: `onFramesCopied({ reason, frames: [{ from: { canvasId, frameId }, to: { canvasId, frameId } }] })`
(`FramesCopied`, `FrameRef` in `server/extensions.ts`), called after the new frames are stored and before
`onFrameWritten` tells of each of them. One call per duplication or creation. Both are notices (`ServerExtension`
hooks, Notices): `onFrameWritten` is called for a copy only once `onFramesCopied` has settled, so what the package
copied for it, its rows written asynchronously included, is there when it hears of the copy written.

| `reason`    | when                                                                                              | from                      |
| ----------- | ------------------------------------------------------------------------------------------------- | ------------------------- |
| `page`      | a page duplicated (`actions.duplicatePage`, after the request's commit)                           | the same canvas           |
| `canvas`    | a canvas duplicated (`POST /api/canvases/:id/duplicate`, `actions.duplicateCanvas`)               | a canvas the person edits |
| `community` | a Community listing copied (`POST /api/community/:id/copy`): the copier may not open the source   | someone else's canvas     |
| `frame`     | a frame duplicated (⌘D or ⌥-drag) or pasted, also with ⇧⌘V and ⇧⌘R                                | a canvas the person reads |
| `restore`   | the editor's undo of a frame deletion, or redo of a creation, which brings it back under a new id | the frame, now deleted    |

- Element ids: page and canvas copies copy each frame's HTML as it is, changing only prototype links between the
  copied frames (`remapFrameTargets`), so every element keeps its `data-doop-id`. A frame duplicated, pasted or
  brought back is created from the HTML the editor holds, its ids included. A package can copy its rows keyed
  `(frameId, elementId)` to `(to.frameId, elementId)`.
- `onFrameWritten`: a page copy's frames reach it through their `frame:created`, a created frame through its own;
  a canvas copy has no room yet, so `actions.duplicateCanvas` tells each frame of the new canvas, once stored.
  `store.duplicatePage` and `store.duplicateCanvas` answer `copiedFrom` (each copy's id to its source's); a canvas
  copy is durable before it answers and is not undone with its request, so its hooks are called at once, outside
  the request's transaction (`detached`).
- The editor says what a frame it creates is made from: `copiedFrom: { frameId, reason: 'restore' | 'frame' }` on
  `POST /api/canvases/:id/frames` (`FrameCopyClaim`, `shared/frameCopy.ts`), sent by `recreate` in
  `src/lib/history.ts` (the deleted frame's id, before `remapId`), `duplicateFrames`, the ⌥-drag copy in
  `src/components/FrameView.tsx`, and the clipboard's pastes
  (the clip keeps each copied frame's id; a clip from before that names nothing). The native iOS and Android apps
  also send `copiedFrom` on frame duplicate/paste (`frame`) and delete undo (`restore`). The route checks the claim
  (`actions.copySource`) before anyone is told: a `frame` source must be a live frame on a canvas the person may
  read (`canvasRole`); a `restore` source must have been deleted from this same canvas, which the server knows from
  a ledger of recent deletions (`deletedFrames`, recorded as a deletion commits, in memory, the newest 10,000), and
  is told once, to the first creation that claims it. A claim that does not hold makes the frame all the same, as
  a new one. After a restart the ledger is empty, so an undo then makes a new frame as far as packages know.
- A `restore` source is deleted: a package told `onFrameWritten({ deleted: true })` must keep the frame's data a
  while (until it hears of a restore, or for as long as undo is likely) to have something to move.

## Where an element came from

A package keeping data per element (such as translations for a button or a ticket link on a card) also hears when
stamped layers are copied or moved to another frame, so each package can choose what follows:
`onElementsCopied({ reason, elements: [{ from: { canvasId, frameId, elementId }, to: { canvasId, frameId, elementId } }] })`
(`ElementsCopied`, `ElementRef` in `server/extensions.ts`). It is a notice (`ServerExtension` hooks, Notices), queued
after the destination frame is stored and strictly before `onFrameWritten` tells of that write, so rows the package
copies or moves are in place when `onFrameWritten` runs.

| `reason`    | when                                                                                                                                                                                                                                                                               | ids on the copy                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `duplicate` | a layer duplicated (⌘D, `duplicateLayers`) or ⌥-dragged (`dropLayerCopy`, `copyLayerOut` into a frame or onto the canvas)                                                                                                                                                          | every copied element with a `data-doop-id` gets a fresh `newElementId()` |
| `paste`     | layers pasted (`pasteLayer`) or replaced (`replaceWithClip`, ⇧⌘R) from the element clipboard                                                                                                                                                                                       | every pasted element with a `data-doop-id` gets a fresh `newElementId()` |
| `move`      | a layer dragged to another frame (`transferLayer`/`transferLayers`, `moveDrawing`), lifted onto the canvas (`detachLayer`, `moveDrawing`), or standalone shapes grouped, ungrouped, or wrapped by a drawn frame (`groupCanvasShapes`/`ungroupCanvasGroup`, `framedShapesDocument`) | kept when free in the destination frame, else a fresh `newElementId()`   |

- Fresh ids on copy: instead of stripping `data-doop-id` bare, `renameIds` (`src/lib/layers.ts`) and `remapElementIds`
  (replacing `withoutElementIds` in `src/lib/layerEdits.ts`) replace each copied element's `data-doop-id` with a fresh
  `newElementId()` unique in the destination document, and return the `{ fromElementId, toElementId }` pairs. Comments
  and prototype links still stay on the original element (no id is shared), while the copy lands in the saved HTML
  already stamped so no follow-up stamp round trip is needed. Elements without a `data-doop-id` are left unstamped and
  not listed.
- Moves across frames: when a layer moves from one frame to another (`transferLayer`/`transferLayers`, `detachLayer`,
  `moveDrawing`, `groupCanvasShapes`/`ungroupCanvasGroup`), its `frameId` changes under its `data-doop-id`. The
  destination write carries the `{ fromFrameId, fromElementId, toElementId }` entries with `reason: 'move'`, firing
  `onElementsCopied` before the source frame's removal is processed (or its old standalone frame is deleted). If removing
  the source fails and the destination copy is rolled back, the client sends a reverse `reason: 'move'` `copiedElements`
  `PATCH` to the source frame (without overwriting `html`, version, or author) before deleting or reverting the
  destination, so any moved links return to the original element. A package like `l10n` copies translations for all three
  reasons; a planning tool can move ticket links on `'move'` and ignore `'duplicate'` and `'paste'`.
- Wire claim (`ElementCopyClaim` in `shared/frameCopy.ts`): `PATCH /api/frames/:id` and `POST /api/canvases/:id/frames`
  accept an optional `copiedElements: { reason: 'duplicate' | 'paste' | 'move'; elements: { fromFrameId: string; fromElementId: string; toElementId: string }[] }`
  carried in the same request as the frame write (bounded by the 10 MB JSON body limit and deduplicated per
  destination `toElementId` on the server so notices never exceed the saved frame's stamped elements and every pair
  always queues strictly before `onFrameWritten`). The element clipboard (`src/lib/elementClipboard.ts`) already keeps
  `frameId` in `ELEMENT_CLIP_STYLE_KEY` and preserves `data-doop-id` in the copied markup until paste; an older clip
  without `frameId` sends no claim. The native iOS and Android apps also send all `copiedElements` in the same frame
  `PATCH` on element duplicate and paste (via `SelectionDOM.js`).
- Verification (`actions.elementCopySources`): before anyone is told, the server checks each entry: `fromFrameId` must
  name a live frame on a canvas the caller may read (`canvasRole`), or may edit (`edit` role) when `reason` is `'move'`
  (since a move lets integrations detach data from the source frame), both `fromElementId` and `toElementId` must pass
  `isElementId`, and `toElementId` must exist in the written frame's stored HTML. Entries that do not hold are dropped
  without failing the frame write; if none remain, `onElementsCopied` is not called.
- Undo/redo: `onElementsCopied` reports forward copies and moves. Undoing a copy removes the new elements (reported by
  `onFrameWritten`); undoing a cross-frame move sends `reason: 'move'` back when restoring the layer into its prior
  frame if the layer still carries its id.

## Frame pipeline

A package can change what a frame shows without writing the frame, the way the canvas's tokens and component
styles are composed in today (`shared/frameCompose.ts`).

- `compose.apply(html, data)`: in the package's shared code, string-level, deterministic and idempotent. It runs
  after Doop's own composition, packages in `extensions` order (the built-ins as listed, then the packages by id).
  It is handed whole documents only: a frame still streaming in is composed without any package's part. On the
  server `integrationParts` (`server/frameCompose.ts`) asks itself whether an agent is streaming into the frame
  (`isFrameMidStream`, which `server/actions.ts` hands `composeStreamsThrough` as it loads), so every composition of
  the live frame skips the packages when `partial` is unset or `true`: renders, the inline-data check of the next
  chunk, `edit_frame_html`, `get_frame` with `expand_components`, the agent API, what a client is sent. A caller
  composing an independent complete snapshot of that frame — specifically a historical version preview
  (`GET /api/frames/:id/versions/:versionId`) — passes `{ partial: false }`, which certifies the document is whole so
  packages are composed into the version preview even while an agent is streaming into the live frame. A playback's
  revealed prefix is passed as `partial: true`: the room marks each frame it sends whose HTML is cut off part way (a
  playback's revealed part, a stream's chunks so far, healed; `isPartialDocument` in `server/actions.ts`), and only
  those are composed for a client without any package's part. The frame itself is a whole document whatever is
  being played back: a REST answer, and the whole frame the room is sent as a playback ends, are composed in full.
  When a playback or a stream ends (`tellSettledFramesTo`, called after the commit by `finishReveal` and
  `finishStream`), every connection that does not compose some part is sent the frame composed again where that
  changes what it holds (`restyleForClients` with `{ frameIds }`), so one sent only cut-off documents (a stream
  that closes with nothing new to store) gets the whole document with every part.
- What `apply` may change: the text and attributes of the document's elements, and its head. It must not add,
  remove or reorder elements in the body, since positional element paths (stamping, comment anchors, the Layers
  tree, a slot's `selector`) are resolved against the stored source and must find the same element in what is
  shown. Doop holds every package to it where `apply` runs, on the server (`withParts`, `server/frameCompose.ts`)
  and in the browser (`withIntegrations`, `src/lib/frameCompose.ts`): the names of the body's elements in order,
  read before and after each package's `apply` at string level (`bodyElements`, `shared/htmlTokens.ts`; a fragment's
  body begins where the parser would begin it), and a part that changed them is left out of that document, logged
  once per package (`[integrations] <id> compose.apply added, removed or moved elements in a frame's body`).
- Server: `compose.frameData(canvasId, frameId)` returns `data`, synchronously; undefined means nothing to compose
  into that frame, and `apply` is not called. `composedHtml` (`server/frameCompose.ts`) and `frameForClient`
  (`server/legacyFrames.ts`) take the frame, so every server render (`renderDocument`), the PDF export, MCP's
  `get_frame` with `expand_components`, the agent API's rendered form, the version preview and what a client that
  does not compose a package's part is sent (Clients that do not compose a part, below) include it.
  `resourcesOf` stays the canvas's, and asset refs are read from the canvas's composition alone
  (`canvasComposedHtml`), since there is no frame where they are projected. A Memory reference is pinned with the
  canvas's composition only (`store.addReference`).
- Loading: `loadPages(canvasId, pageIds, frameIds)` is awaited by every `store.loadPages` (in parallel with the
  frame HTML; `'all'` is named as every page) and by every render of one frame (`store.renderableFrame`, with no
  pages and that frame, which may be on a page that is not loaded), so it answers at once for what it holds
  already. One that fails, or has not answered within `DOOP_INTEGRATIONS_HOOK_MS` (`withinHookBound`), is logged
  (the latter as `[integrations] <id> loadPages timed out`), once per package, canvas and kind until that package's
  data for the canvas arrives again, and the load goes on; composition does without the data. So a package that hangs holds up no room join, request or render, and the canvas can still be dropped; what
  it reads after the bound is its own to keep or drop. A render whose own read of the data did not arrive (the
  render copy `store.lacksPageData`) is never taken for current (`RenderStamp.incomplete`, `server/styleVersion.ts`):
  the image cache serves it once and makes the next one again, and it is never stored as the frame's thumbnail. A
  `loadPages` that ran past its bound and settles after all is told on (`store.onLatePageData`): the renders of the
  frames that load was for are retired (`retireIntegrationRenders`, their render keys bumped) and the frames are
  sent composed again to every client that does not compose some part. `evictPages` is called once per canvas per sweep with the
  pages it dropped, and not waited for; one that throws, or answers a promise that fails or outlasts the bound, is
  logged. A render's read is a load like any other, held until the render has composed its document
  (`store.withRenderSource`: the canvas counts as loading from the read of the package's data to the end of the
  render, which waits for a render slot first), so no sweep drops it and calls `evictPages` meanwhile; it counts the
  frame's page as used, so what a package read for it goes in that page's `evictPages` once the page is idle, as for
  a load naming a frame on another page (a component's main), whether or not the page's HTML came into memory.
- Render caches: `compose.renderKeys(frame)` names what a frame's render read; `stampRender`
  (`server/frameCompose.ts`) adds them as `integration:<id>:<key>` dependencies, and `doop.bumpRender` retires
  those renders through `bumpStyle` (`server/styleVersion.ts`). A package with a `compose` and no `renderKeys` has
  the frame's id as its one key. Nothing else retires a render a package composed into: a package calls
  `doop.bumpRender` for every key whose data changes on the server (the frame's id, for one without `renderKeys`),
  and `doop.restyle` for the clients, or an image, a thumbnail or a cached render made before is served as
  current.
- Clients that do not compose a part: a client says what of a frame's document it composes itself, and the server
  composes in the rest before it sends a frame (`frameForClient` in `server/legacyFrames.ts`, `Composes`). A
  browser composes the canvas's part (its join's `composesFrames`, `COMPOSES_HEADER` on its requests) and the part
  of each package whose client registered in it with a `compose`, which it names: the join's
  `composesIntegrations` and `COMPOSES_INTEGRATIONS_HEADER` (`x-doop-composes-integrations`, the ids joined by
  commas), from `composableIntegrations()` and `composesHeaders()` in `src/lib/frameCompose.ts`. A package whose
  client failed to load, timed out or has no `compose` is not named, nor is one the server has and the page does
  not list. Nor, on requests, is one whose room data could not be read as the browser joined (its `initData`
  failed, ran past its bound or answered what JSON cannot carry; Room data): the browser has nothing to compose
  it with, so the server takes the join's naming of it back for that connection, composes its part into what it
  sends it, and says so in `init` (`integrationsComposed`), on which the browser (`composeOnServer`) neither
  composes it nor names it on its requests. Every join names each package whose client composes, so the server
  decides again at each. That browser is sent each frame's source with the parts of the packages it does not name composed in:
  composed after the canvas's part, as everywhere, which is then taken out again (`sourceOf`), the canvas's part
  being the browser's. A signed-out guest is sent no package's room data (Room data), so its browser names none
  (`composeAsGuest`, from `connect` in `src/lib/ws.ts`) and composes none, and the server composes every package's
  part for a guest whatever its join says. A client that names neither (the native apps, older bundles, a script)
  is sent every part, the canvas's included. A browser that names every package that composes is sent the source,
  as before. This holds for every way a frame reaches a client: the room's `init`, `page:frames`,
  `frame:created` / `frame:updated`, and REST answers (`withComposedFrames` in `server/index.ts`). A non-composing
  client that needs to inspect or edit the raw source HTML directly (such as native iOS/Android Frame Properties)
  can fetch `GET /api/frames/:id/source`, which answers `{ html, updatedAt, composed }` with the raw stored source
  HTML (skipped by `withComposedFrames`, since the payload carries no `id` or `canvasId`) and whether any integration
  package currently composes into the frame (`integrationParts(frame).length > 0`), so source edits avoid injected
  token styles and do not lose edits inside package-swapped text. A part the server
  put in stays in the frame's HTML in that browser's store until the frame is sent again (the store's `asSource`
  takes out the canvas's part alone); what the browser saves of it is stripped by the server, which runs the
  `strip` of every package the writer does not name, while the browser's `frameSource` runs the `strip` of the
  packages it composes.
  An edit inside such a part is lost, as for a client that composes nothing. To preserve global `extensions` order across
  the server/browser boundary (`effectiveClientIntegrations` in `server/legacyFrames.ts`), server-composed parts always
  form a prefix `0..k` up to the last package that fell back to the server (missing client or failed `initData`), and
  only the remaining suffix `k+1..n-1` composes in the browser (the room's `init.integrationsComposed` includes any
  earlier package promoted to the server, so the browser stops composing and advertising it too). Both `compose.apply`
  and `compose.strip` therefore always run in exact global order, and no package's part is composed twice.
- Restyling: `doop.restyle(canvasId, frameIds)` sends those frames composed again to every connection that does not
  compose some package's part, after the commit of a write in progress, through `restyledFrames` in
  `server/legacyFrames.ts`, whose `SharedChange` gains `{ frameIds }`; a token or component change still goes to
  the clients that do not compose the canvas's part alone. A frame goes only to a connection whose copy it changes,
  composed once for the connections sent the same parts (`composesKey`): for a frame a package composes into, the
  key of what a connection was sent covers the whole document. The `frame:updated` names the frame's last author as
  its actor, as an annotation does. A package calls it whenever what it composes into frames changes on the server.
  A frame being played back or streamed into is not restyled meanwhile, by a package or by a token or component
  change: it is restyled whole when that ends (above), so nothing is dropped.
- Browser: the client's `compose` (`FrameCompose` in `src/integrations/index.tsx`) has `frameData(frameId)`,
  `subscribe(listener)` and the same `apply` and `strip`. `src/main.tsx` hands `src/lib/frameCompose.ts` the
  registry (`composeFramesThrough(clientIntegrations)`), whose order is the server's: the built-ins as listed, then
  the packages in the order the page lists them, which is by id (`clientPackages`). `composeFrame` and
  `useComposedFrame` take the frame id (FrameView, the prototype player, the drag previews, the client-drawn
  exports, the HTML download, `showFrameHtml`), and a partial document gets no package's part. Unless a caller
  says, a document of a frame the room says is being streamed into or played back (`frame:streaming`, the store's
  `streams`) is partial, since everything this browser holds of it then is cut off part way: so the prototype
  player, a drag's preview, a client-drawn export and the HTML download leave the packages out as FrameView does,
  and put them in once the stream or playback ends. `useComposedFrame`
  subscribes through one subscription to each package, held while any frame listens, so a change to a package's
  data posts the frames on screen again as a token change does; a frame whose data is the same object as before is
  not composed again, and the composition's `shared` names the data each package was handed by its identity, so
  the runtime's own edit is posted back to it only when that data changed. `frameData` answers the same object
  while a frame's data is unchanged.
- Saving: `compose.strip(html, frameId)` gives back the source with everything `apply` added taken out, and is
  idempotent. It is shared code that runs on both sides. In the browser, `frameSource(html, frameId)`
  (`src/lib/frameCompose.ts`) runs every package's `strip`, the last package's first, then takes the canvas's blocks
  out, as the server's `sourceHtml` does; its callers are FrameView's save of the runtime's edit and
  `api.updateFrame`. A frame being created has no id and nothing composed into it: `api.createFrame` takes the
  canvas's blocks out alone (`canvasSource`), and FrameView's font scan of a save reads the canvas's composition
  alone (`composeCanvasStyles`), as the server's `withCanvasStyles` does. On the server it must be pure (no
  side effects; it may read the package's data for the frame), and it runs on what a writer sends, first, before
  anything reads it (`withoutIntegrations`, `server/frameCompose.ts`, at the top of `prepareWrite` in
  `server/actions.ts`): the component pass (a main's revision, an instance's overrides), the font faces and the
  hosted icons never see a package's part, under either setting of `DOOP_LEAN_FRAME_STORAGE`, since a client that
  does not compose sends back the composed document it was sent (a native app's save, an agent writing back
  `get_frame` with `expand_components` or the agent API's rendered form, `edit_frame_html` matched in the composed
  form, the iOS app's undo). The packages it runs are those the writer did not compose itself: a browser's
  `PATCH /api/frames/:id` names the packages it composes in its `COMPOSES_INTEGRATIONS_HEADER`, whose `strip` its
  `frameSource` ran (`WriteFrameCommand.stripped`); every other writer (MCP, the Doop Agent, the agent API, a
  request without the header, a frame created, which the browser sends with the canvas's blocks alone taken out)
  names none, and every package's `strip` runs, the last package's first. A stored source is never handed to a
  `strip` (`storedHtml` and `sameStored` take the canvas's part out alone): a version restored, a frame a
  component or token change rewrites, a stream as it ends.
  `frameId` is the frame the document was composed for: the frame written; for a frame being created,
  the frame it was made from when the creation names one (`copiedFrom`, checked: a duplicate or paste from such a
  client is its source's composed document); else `''`. Given `''`, `strip` must take its part out by what `apply`
  marked in the document alone, never by data it reads for a frame. On a source it changes nothing. A package that finds a person's edit inside what it added (text it
  swapped in) records that edit itself, through its own routes and an `integration` history entry; on the server a
  client that does not compose loses such an edit.
- Mid-stream, `strip` is handed documents cut off part way. An agent's stream (`appendChunk`, `server/actions.ts`)
  is stripped as each chunk arrives, as the whole document so far (the chunk joined to what was stored before it),
  so a part split across chunks comes out once its end has arrived. So `strip` works at string level on the text it
  is given and leaves alone what it does not recognise (a marked element whose end has not come), as `apply` does;
  it never parses and serializes the document, which would close the tags left open, and the next chunk would land
  after them. The fixture's `strip`, regular expressions over complete marked elements, is one
  (`tests/integrationComposeWrites.test.ts` streams a document it composed, cut inside a marked element). On every
  chunk rather than once at the end: the stored stream then never holds a package's part, so a stream that ends
  without its last chunk (closed idle, or taken over by another write) has nothing of one to take out, and a
  chunk whose `strip` fails is refused like any write (Hooks that fail).
- An edit inside a package's part leaves the frame alone. FrameView's save of the runtime's edit sends nothing when
  the stripped source is the stored one over again (`sameDocument`, `src/lib/sameDocument.ts`): no PATCH, so no
  version, no sign-off change, no new author and no `onFrameWritten`, and no undo step of Doop's. The two are read as
  the runtime holds a document (root attributes, head and body as the parser makes them), since the runtime
  serializes what it holds and respells a source written by hand or by an agent; and without `data-doop-text`, the
  mark the runtime puts on any element a person types in. That mark is persisted on purpose (a text whose markup the
  editing changed, a paragraph turned into a list, stays one layer), but where nothing else changed it adds nothing,
  so a package's `strip` need not know of it: it keeps attributes it did not add, the mark among them, and the save
  path does not count it. An edit elsewhere in the frame is saved as before, the mark included. The frame then shows
  what is stored: when the runtime's document is not the stored one composed (the package's `strip` took the edit
  out without keeping it), FrameView posts the stored document back in, composed, once no text edit is open
  (`showStored`); a package that kept the edit as its own data has composed it in already, and nothing is posted.
  The comparison is made as soon as `strip` returns, so keeping the edit means changing what the package's
  `frameData` answers before then: the package's copy of its data in the browser takes the edit at once, and its
  own request stores it after. Should that request fail, the package puts its data back and calls its `subscribe`
  listeners, and the frame is composed again with what was there. A package that waits for its request before
  changing its data shows the old part until then.
  A save refused because a `strip` failed (Hooks that fail) shows what is stored the same way.
- A `compose` hook that throws, or answers something other than a string (a list of strings for `renderKeys`), is
  skipped for that call, the document left as it was, and logged the first time per package and hook; except
  `strip`, whose failure refuses the save (Hooks that fail).
- Frame writes: `onFrameWritten` is queued from the room broadcast of `server/actions.ts`, once the message has
  gone out after the commit, with a copy of the frame as the store holds it then, and called in turn once the
  frame's row at that state (or its deletion) is stored (Notices, under `ServerExtension` hooks). It is called once per version of a frame
  (its `updatedAt` and `rendered`), so a reveal's playback or a stream's healed copy sending the same frame again is
  not a second write; a refused write sends nothing and calls nothing. Called for the frames of a canvas copy too
  (Where a frame came from); not for the first boot's seed canvas, or those of a deleted canvas
  (`onCanvasDeleted`).
- The frame runtime is core. It gains one generic request (`src/frame-runtime/protocol.ts`): for a list of element
  ids, whether each one's content overflows its box.

## Client loading

- Build: `vite.config.ts:80` gains entries for `src/integrationApi/react.ts`, `react-jsx-runtime.ts`,
  `react-dom.ts` and `index.ts`, each re-exporting its module, with `preserveEntrySignatures: 'exports-only'` in
  `build.rolldownOptions` and `build.manifest: true`. They are chunks of the app's own build, so the app and every
  package share one React and one store.
- Serving: `server/pageHtml.ts` writes the page every route that answers `index.html` sends, once at boot after the
  packages load: `dist/index.html` with, first in its head (ahead of every module script and modulepreload), what
  `integrationHead` (`shared/integrationPage.ts`) writes. That is an import map (`react`, `react/jsx-runtime`,
  `react-dom` and `@doop-design/integration-api` to the hashed files `dist/.vite/manifest.json` names for the
  entries, `INTEGRATION_IMPORTS`), a stylesheet link per `client.css`, and the packages with a client
  (`window.__DOOP_INTEGRATIONS__`: id, version, URL), its JSON escaped to stay inside its script. `pageHtml` throws
  for a manifest without the four entries; `builtPage` catches that, or a missing `dist/index.html` or
  manifest, logs it once (`[page] no client build to serve …`) and the server starts without a page. It writes
  the page at boot and keeps it; without one it reads `dist` again on each page request, so a build put in place
  after boot (the browser tests link theirs into a started server) is served.
  `express.static(dist)` takes `index: false`; `/index.html`, `/c/:canvasId` (the Smart App Banner,
  `withAppBanner`, last in the head as before) and the catch-all (never an `/api/…` or `/webhooks/…` path, which
  answers a JSON 404) answer the written page, revalidated on every load,
  or, in production without a page, 503 with a short plain message while the API runs as usual.
- A package's files are served from `/integrations/<id>/`, with the file's hash in the query and long caching
  (`servePackageFile`). `/integrations/`, which names no package, goes on to the page routes, so the Integrations
  page loads with its trailing slash as without it (`tests/integrationPagePaths.server.test.ts`).
- `BUILD_ID` becomes `buildId()`, read as a browser joins the room: the hash of the written page
  (`pageBuildId`), which names the hashed bundles and each package's id, version and file hashes. Open tabs learn
  their page is stale after the bundle or a package changes, and a server-only package changes nothing they load.
  Without a page (development, or production with no build) it is `dev`, as before. The page names its own build
  (`<meta name="doop-build">`, `BUILD_META` in `shared/integrationPage.ts`, the hash of the page without it), and a
  tab compares the room's `serverBuild` with that from its first join (`src/lib/ws.ts`), so a package installed or
  updated by a restart between the page's load and that join is told too; a page that names none (the dev server's)
  takes the first `init`'s, as before.
- `src/main.tsx` imports each listed `client.js` before React mounts (beside `initLocale()`, all at once, registered
  in the listed order). One that fails to import, or whose default export is not an object with that id and a
  name, is skipped and logged (`[integrations] <id> did not load in this browser: <reason>`), and recorded:
  `integrationsNotLoaded()` (`src/integrations/index.tsx`) is what the Integrations page will say did not load.
  Each import is bounded by `INTEGRATION_CLIENT_LOAD_MS` (5 s, `importClient` in `src/integrations/clientImport.ts`):
  one that has not loaded by then (a response that never completes, a module that awaits forever) is recorded as
  timed out and the app mounts without it. A module that arrives later still runs, but is never registered: the app
  mounted without it, and a slot read as the app mounts (the marker chain) would have it only in part. The page says
  it timed out until the next load. Frames still show the part such a package composes: this browser does not name
  it as one it composes, so the server composes it in (Frame pipeline, Clients that do not compose a part).
- Registration: `clientIntegrations()` (`src/integrations/index.tsx`) is the built-ins plus what registered through
  `registerIntegration` (an id the page already has is refused and recorded). A package's bundle is checked by no
  one's types, so `registerIntegration` checks what the core reads outside the package's components
  (`checkedIntegration`, `src/integrations/checked.ts`) and leaves out a part it could not read, logged once with
  why (`[integrations] <id> <part> left out: …`), keeping the rest: `actions` that are not a list; a command without
  a string `id` (or with one an earlier command has), a `label` that is a catalog key or a function, a `menu` of
  `MENU_IDS`, a numeric `section` and a `run`, or whose `enabled`, `checked`, `edit` or `hideWhenDisabled` is of
  another kind; a chord with no string `key` or `code`, or a modifier that is not a boolean (the command stays, its
  other chords too); a slot that is not a component (a function, or what `memo`, `forwardRef` and `lazy` make); a hook
  that is not a function; a `compose` without its four functions; a `layersTab` or an `importSource` of another
  shape; an `automationStep` or `automationPull` without the `Tile` it is drawn with. A label function's answer is
  checked where it is read: one that is not a string reads as the fallback, as a throw does (`textOf`). So no
  malformed value reaches `canvasActions()`, the keyboard, the menus or the macOS menu bar's payload
  (`tests/integrationRegistration.test.tsx`). `canvasActions()`
  (`src/lib/actions/registry.ts`) replaces the exported `ACTIONS`. Every reader calls them where it is used. What is
  built from them once rather than read (the macOS menu bar, which `initDesktopShell` sends before the packages'
  clients have loaded) listens with `onIntegrationsChange`: `registerIntegration` and `unregisterIntegrations` tell
  it, and `src/lib/appMenu.ts` sends the bar again once, after the registrations of one turn
  (`tests/appMenu.test.ts`).
- Development: Vite writes the page, so `integrationPage` (`src/integrationApi/vitePlugin.ts`, `transformIndexHtml`,
  serve only, the app's `index.html` only) writes the same head with `integrationHead`: the import map points at the
  entries' sources (`/src/integrationApi/*.ts`), and the packages are the API server's, which the plugin asks for on
  every load of the page at `GET /api/integration-clients` (public, registered only outside production; while the
  API server does not answer the page lists none). Vite's proxy sends `^/integrations/[^/]+/`
  (a package id and a file) to the API server, so `/integrations` itself stays the app's page.

## Client API (`@doop-design/integration-api`, `src/integrationApi/index.ts`)

- The open canvas (`src/integrationApi/canvas.ts`). The editor's store is not part of the API, so its shape can
  change without breaking a package: a package reads the canvas through these, which the API keeps. Each is a hook,
  re-rendering when its answer changes and answering the same object while it does not (`useShallow` for lists), and
  a getter of the same answer for code outside React:
  - `useOpenCanvas()` / `getOpenCanvas()`: `{ id, name }` (`OpenCanvas`), null with none open.
  - `usePages()` / `getPages()`: its pages in order (`CanvasPageInfo`); `useCurrentPageId()` / `getCurrentPageId()`:
    the page in view (the active one, else the first).
  - `useFrames(pageId?)` / `getFrames(pageId?)`, `useFrame(id)` / `getFrame(id)`: frames back to front, as
    `FrameInfo` (a `Frame` less its `html`), on one page or all.
  - Frame HTML loads per page (Pages over the room, `.context/TECHSTACK.md`): `useFrameHtmlReady(id)` /
    `frameHtmlReady(id)` say whether a frame's HTML is here and current, `getFrameHtml(id)` answers it only then
    (null otherwise), and `loadFramePages(ids)` reads the pages those frames are on (`src/lib/ws.ts`), resolving once
    they are here, rejecting when one is deleted meanwhile or another canvas opens.
  - `useCanvasSelection()` / `getCanvasSelection()` (`CanvasSelection`): `frameIds`, and the picked `element` and
    every one of the pick, `elements` (`PickedElement`: `frameId`, `selector`, and `elementId` from the saved HTML,
    unset while it wears none or the frame's HTML is not here).
  - `useCanEdit()` / `canEdit()`: whether the person may change the canvas (false on view and comment links, and with
    none open).
  - `openLayersTab(integrationId, tabId)`: the Layers panel, open on the package's tab.
  - What the l10n package (`doop-integration-l10n`) read of the store maps onto these: `s.canvas?.id` to
    `getOpenCanvas()?.id`, `canEditOpenCanvas` to `useCanEdit` / `canEdit`, `s.activePageId ?? canvasPages(…)[0]` to
    `useCurrentPageId` / `getCurrentPageId`, `pageFrames(canvas, pageId)` to `useFrames(pageId)` / `getFrames(pageId)`,
    a frame's size to `useFrame(id)`, and `setLayersOpen` with `setLayersTab` to `openLayersTab`.
- UI: the primitives of `src/components/ui` (buttons, fields, menus and menu items, panels, tooltip, badge, modal,
  note, status label), so packages look native in both themes, and what a `SettingsCard` is drawn with beside the
  built-ins' (`IntegrationCard` and `DisconnectButton` from `src/integrations/ui.tsx`, `Card`, `SettingsCard`,
  `CardHeader`, `CardTitle`, `CardDescription`, `CardBody`, `CardRow`).
- Edits: `saveFrameHtml` (`src/lib/layerEdits.ts:138`), `styleElement` (`src/lib/frameBridge.ts:466`),
  `api.updateFrame` with `recordUpdate`. Each records undo as it does for the editor.
- History: `const record = beginIntegrationEdit()` before a write to the package's own data, then
  `record({ label?, undo, redo })` (`IntegrationEdit`) once it has landed: an `integration` entry in
  `src/lib/history.ts`, one discrete step, whose undo and redo call the package's functions and are awaited before
  the next step runs. The step is filed in the history of the canvas open when the change began, and nowhere else:
  `beginIntegrationEdit` takes the open canvas and the history's epoch (`historyEpoch()`, which `clearHistory`
  moves), and `record` files nothing when either has changed by the time the write landed (the person opened another
  canvas, or this one afresh), nor with no canvas open. A change begun while an integration step's undo or redo runs
  is that step's own (its undo writing through the package's usual path) and files nothing, so it neither adds a step
  nor clears redo; one begun before and landing while any step is undone or redone is filed once that step is done.
  Undo and redo are handed `current(frameId)`, the frame's id now: undoing a frame's deletion brings it back under a
  new id (`recreate`, `remapId`), and the package's functions find it by the id the step knew. A step whose undo or
  redo fails is dropped, and a notice names its `label`. A run of changes
  (a text typed in) can be one step, as the editor makes one of a typing run: `coalesce: { integration, key }` (the
  package's id, and its own name for what changes) on a change recorded within the editor's typing window (1.5 s,
  `COALESCE_MS`) of the last change of the step before, with the same `coalesce` and nothing else recorded, undone or
  redone since, extends that step: its undo stays the first change's (back to before the run), its redo becomes the
  new change's (on to the last state), and so does its label when the new change has one.
- Elements: `ensureElementId(frameId, selector)` answers the `data-doop-id` the element at the runtime's positional
  path wears in the stored frame, else asks `POST /api/frames/:id/element-id` to stamp one (the stamped frame
  arrives through the room), so it answers the same id each time; `inspectElement`, the overflow request, element
  links (`src/lib/elementLink.ts`).
- Showing: `onFrameShown(frameId, listener)` (`src/lib/frameBridge.ts`) calls `listener` each time the frame's
  runtime shows a new document, and answers the call that stops it: when the latest document FrameView posted is
  acknowledged (`noteFrameDocument`; a new version of the frame, or the same one composed again because the canvas's
  styles or a package's data changed), when the runtime made one itself (a person's edit, at each save of it), and
  when the shown document's look changes as it finishes loading (a font, image or stylesheet arrived: the runtime's
  `doop:frame-updated`), so one change can be told more than once. So a package measures (`measureOverflow`) when there is something new to measure, rather than on timers. Only
  while the frame is mounted; a listener that throws is logged and the frame goes on. Each call is a subscription
  of its own, so one listener subscribed twice is called twice until each is stopped, and a stop called again
  does nothing (`subscribe` in `src/lib/frameBridge.ts`, which `onFrameChange` and `onTextSelection` share).
- The package's room data (below); `showToast(text)`, the canvas page's notice (on the Integrations page a
  `SettingsCard` has its `showToast` prop instead); `useLanguage()` / `getLanguage()` (the `Locale` in use) and
  `useTheme()` (`light` or `dark`, resolved); `integrationFetch(id, path, init?)` for `/api/integrations/<id>/…` and
  `canvasIntegrationFetch(canvasId, id, path, init?)` for `/api/canvases/<canvasId>/<id>/…`, sent with the editor's
  session and headers (`composesHeaders()`, exported for a request a package makes another way, and a JSON
  `Content-Type` unless `init` names one or its body is not a string, which `fetch` types itself), answering the
  parsed JSON (undefined for an empty body) or throwing `ApiError` with the status and body; an answer that is not
  JSON throws `ApiError` with its status and `{ error }` saying so.
  `integrationFetchResponse` and `canvasIntegrationFetchResponse` send the same requests and answer the `Response`,
  its body unread, for an answer that is not JSON (a file to download); a refusal throws the same `ApiError`. Neither
  ever answers the app's own page, which a server with no such route sent with a 200 from its catch-all: an HTML
  answer carrying the page's list of clients (`isAppPage`, `shared/integrationPage.ts`) throws `ApiError` with that
  status and an `error` naming the URL, for a server older than its JSON 404 for an unmatched `/api/…` path.

## `ClientIntegration`

- Existing fields stay. The connection fields (`isConnected`, `disconnect`, `disconnectCopy`, `SettingsCard`)
  become optional, for a package with no account. Text a package supplies is a catalog key or a function of the
  translator, `(t) => string`, read where it shows, so it follows a language switch: `CanvasAction.label`
  (`ActionLabel`, read through `actionLabel`), and, as `IntegrationText` read through `integrationText`, the
  package's `name` (through `integrationName`: the Integrations page's disconnect dialog and connect notice, the
  zoom pill's switch for its markers, the automation editor's connect button, a tab's and a step's fallback),
  `importSource.title` and `.blurb` (`importSources`, `src/components/importSourceList.tsx`), `disconnectCopy`,
  `layersTab.label` and a marker's `title` (`FrameMarkers.tsx`). `integrationText` takes the fallback for a function
  that throws or answers something other than a string (`textOf`): the package's id for its name, its name for a
  tab or an import source's title, none for the disconnect copy, a source's line or a marker's title
  (`tests/integrationText.test.tsx`). A built-in's brand name is a function answering it (`() => 'Linear'`), the
  same in every language.
- What else a package supplies that the core reads or draws outside a slot is guarded the same way: `Tile`
  (`PullMark`, `src/components/AutomateShell.tsx`, the neutral letter tile should it throw), an import source's
  `icon` and a Layers tab's (`IntegrationIcon`, a failure mark) and its `ImportSection` (the import modal's error
  fallback with Back to the picker). The automation step's hooks are under Automation steps.
- UI slots, rendered through `src/components/IntegrationSlots.tsx`. Each component a package supplies renders
  inside an `ErrorBoundary` (`src/components/ui/error-boundary.tsx`); a slot nothing fills adds nothing to its host.
  Each slot's props have a named type (`ElementMenuProps`, `FrameMenuProps`, `PageMenuProps`,
  `ElementSectionProps`, `FrameSectionProps`, `PageSectionProps`, `LayerBadgeProps`, `TopBarProps`,
  `IntegrationLayersTab`). A slot about an element names it by `selector`, the runtime's positional path, and by
  `elementId`, the `data-doop-id` it wears, unset while it wears none: `ElementMenuProps` (from the live document
  or the saved HTML; for an element the saved HTML does not have, one a script made, `selector` is null and
  `elementId` unset, whatever it wears live, since nothing outside the live document can find it),
  `ElementSectionProps` and `LayerBadgeProps` (from the saved HTML, as the Layers tree reads it,
  `LayerNode.elementId`). None is stamped for a slot (`ensureElementId` does that when a package needs one).
  The slots:

| Slot             | Rendered in                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actions`        | `canvasActions()`, after the built-ins, each id namespaced `<package id>:<action id>` (no chord the editor has, below): the keyboard, ⌘K, the main menu, the macOS menu bar                     |
| `elementMenu`    | `ElementMenuItems` (`src/components/ElementContextMenu.tsx`), a group after Export… and above Delete: the canvas right-click and Layers rows                                                    |
| `frameMenu`      | `src/components/FrameContextMenu.tsx`, above its last Delete group; `frames` is the right-clicked frame or the selection it is in                                                               |
| `pageMenu`       | the page row's menu (`src/components/PagesPanel.tsx`), after Copy link                                                                                                                          |
| `elementSection` | the element Design tab (`src/components/ElementPanel.tsx`), before Export                                                                                                                       |
| `frameSection`   | the frame Inspector (`src/components/Inspector.tsx`), after Fill                                                                                                                                |
| `pageSection`    | `src/components/PagePanel.tsx`, after Background (the panel's body now scrolls)                                                                                                                 |
| `layerBadge`     | a Layers row's `trailing` (`src/components/LayersPanel.tsx`); `selector` is null on a frame's own row, and a layer row makes room only when some package has a badge                            |
| `useMarkers`     | `src/components/FrameView.tsx`, placed by `doop:locate` as comment pins are, with a view option in `src/lib/viewOptions.ts`                                                                     |
| `topBar`         | first in the right-hand group of the canvas bar (`src/pages/CanvasPage.tsx`), hidden on phones with that group                                                                                  |
| `layersTab`      | the Layers panel's tabs (`src/components/LayersPanel.tsx`), after Tokens; `LayersTab` (`src/lib/store.ts`) takes `<package id>:<tab id>`, and a stored tab whose package is gone shows the tree |

- Edit rights: packages check them themselves (`useCanEdit`, `canEdit`). The element menu and the panels reach only
  editors, as their hosts already do; the frame and page menus, the Layers panel and the bar also reach view and
  comment links. An action with `edit: true` is refused to readers, as built-in ones are.

- A package's command never has a chord the editor has, so the built-in, or the editor's own handler, keeps the
  key whether or not it has anything to act on: a built-in command's chord, on either platform (⌘ and Ctrl are one
  modifier off a Mac; hint-only ones included), and every key the editor and the desktop shell answer outside the
  registry, `editorKeys()` (`src/lib/actions/editorKeys.ts`): ⌫ and ⌦, Esc and space with any modifier, ↩ and Tab
  and the arrows bare or with ⇧, the tool letters, and the shell's ⌘N, ⌘1–9, ⌘, and ⌘W. The canvas page, the stage
  and the shell read their keys from that module, so the list cannot fall behind them. Such a chord is left out of
  the command as `canvasActions()` first reads the package (`ownChords`), logged once
  (`[integrations] <id> action <action> chord <chord> left out: …`) and, in development, warned of; the command
  keeps its other chords and its place in the menus (`tests/integrationChords.test.ts`). The shell's own chords stop
  at its capture-phase listener, and the stage picks no tool for a letter a handler before it took.

- Actions are read together, every command at once (the palette, the main menu, the macOS menu bar's states, the
  keyboard), so `canvasActions()` wraps a package action's hooks as it re-keys it (`guarded`,
  `src/lib/integrationGuard.ts`, which also guards `compose`): an `enabled`, `checked`, `run` or label function
  that throws is logged once per action and hook and reads as disabled, unchecked, not run (its chord left to the
  next binding and the browser) or named by its namespaced id. The built-in actions are called as they are.

- Markers (`src/components/FrameMarkers.tsx`): `useMarkers(frameId)` is a hook answering `ElementMarker`s
  (`elementId`, `key?`, `content`, `title?`, `onClick?`). Each package's hook is called by a component of its own,
  down a chain fixed at boot (every package with the hook, its markers shown or not), inside an `ErrorBoundary`
  whose fallback is the rest of the chain: a hook that throws loses that package's markers on that frame until the
  frame changes. The markers of one element are drawn as chips in one row in the frame's chrome, its right end on
  the element's top-right corner, at one size at every zoom, packages in registration order, each package's chips
  inside a boundary of their own. They are located again when the frame's document, HTML or size changes; an
  element the frame does not have (or an id not shaped like one) draws nothing. A marker with `onClick` is a
  button whose press does not reach the frame. The view option is one switch per package (`hiddenMarkers` in
  `doop:view-options`, a package installed later shown), listed by name in the zoom pill's menu: each package's
  markers say something different, so one switch for all would hide the ones a person still wants.

## Room data

- `initData(canvasId, userId)` (it may be async) runs beside the canvas load of a signed-in join, each package's
  bounded by `DOOP_INTEGRATIONS_HOOK_MS` (5 s). One that throws, answers nothing, answers what JSON cannot
  carry or runs past the bound is logged and left out, and the room opens. One that throws, cannot be carried or
  runs past the bound leaves the browser nothing to compose that package's part with: the server composes it for
  that connection (Frame pipeline, Clients that do not compose a part). `init` carries `integrations`, each
  package's answer by id. A frame's HTML may not be in memory yet when it runs.
- `ServerMessage` (`shared/types.ts`) gains `{ type: 'integration'; id; payload }`, sent by
  `doop.broadcast(canvasId, payload)` through the room's `broadcast` (`server/actions.ts`): after commit inside an
  operation, never for a refused write, at once outside one. The payload is copied as JSON at the call, so what
  JSON cannot carry throws there. Signed-out guests get no room data and no `integration` messages (`GUEST_HIDDEN`),
  so a package's client has nothing to compose with there: the server composes every package's part into the frames
  it sends a guest (Frame pipeline, Clients that do not compose a part).
- A join reads each package's room data while it loads the page, before the person is in the room, so an
  `integration` message broadcast in between would reach neither its `init` nor its socket. From the moment a
  signed-in join begins, the room's `broadcast` holds every `integration` message to that canvas for it
  (`heldForJoin` in `server/index.ts`) and sends them right after its `init`, in order: nothing is lost, and a message
  the `initData` answer already reflects may come again after it, so a package's `onRoomMessage` applies a message to
  what `onRoomData` gave it, not in place of it.
- `src/lib/ws.ts` is handed the integrations at boot (`roomIntegrationsThrough(clientIntegrations)` in
  `src/main.tsx`) and imports no registry, so tests that load it need no DOM. On every `init` each integration with
  `onRoomData` gets its entry, undefined when there is none (a rejoin elsewhere clears it); an `integration` message
  goes to the `onRoomMessage` of the integration it names. One that throws is logged and the rest carry on.

## Automation steps

- A step a package runs is an `IntegrationStep`, `{ id, type: <package id>, canvasId, … }`, the stored shape Slack
  and Linear steps already have, so stored automations stay valid. `Step` (`shared/automations.ts`) is
  `PullStep | AgentStep | IntegrationStep`; `isPullStep` and `isAgentStep` narrow it.
- Shared code names no integration: `normalizeSteps(raw, rules)` and `incompleteReason(steps, trigger, rules)` take
  a `StepRules` lookup (step type to `{ schema?, incomplete? }`) that each side builds from its registry. An
  integration step's own fields go through its schema. A type nothing installed runs is refused when saved, and a
  run of a saved one fails (`The <type> integration is not installed`). The schedule is kept by other rules
  (`schedulingRules`): a step whose package is not loaded counts as ready there, since a package can be missing for a
  boot, so its automation stays on the schedule and each occurrence meanwhile is skipped with that failure. At boot,
  once the packages have loaded, `rescheduleAutomations` puts back on the schedule every enabled, scheduled
  automation that can run and has no next run (one a missing package or a throwing check left off it). A schema that throws (a refinement of its own)
  refuses the save with why (`<type> step could not be checked: …`), and an `incomplete` that throws reads as an
  incomplete step (`The <type> integration could not check this step: …`), so a package's mistake never makes a
  500 of saving, listing, pausing or deleting an automation. The scheduler's tick fires each due row on its own: one
  that fails is logged and the others still fire.
- Server: `ServerExtension.automationStep` (`{ schema, incomplete? }`) and `runAutomationAction(step, ctx)` with
  an `IntegrationStep`, called from `server/automations.ts`, bounded by `DOOP_INTEGRATIONS_ACTION_MS` (60 s, longer
  than the hook bound since a step calls an outside service; `boundedAction`): one past it fails its run (`The <type>
step took longer than … ms. It may still finish: check its destination …`, since an already-sent external call is not
  aborted, while `runWithWriteGuard` refuses any later Doop canvas write from the timed-out call) and frees its
  worker, so steps that never answer cannot hold all of the scheduler's `WORKFLOW_CONCURRENCY` workers. A step needs both: an extension with `automationStep`
  and no `runAutomationAction` counts as not installed for its steps (`stepRules`), and a package with one is refused
  as it loads (`extensionProblems`). Slack and Linear keep their schemas in their own
  `automation.ts` and parse the step again when they run it.
- Client: `ClientIntegration.automationStep` (`ClientAutomationStep`: `title(t)`, `blurb(t)`, `create()`,
  `incomplete?(step, t)`, `Editor({ step, connected, onChange })`), with a required `Tile`, builds the step
  picker's tile and the editor's node (`IntegrationNode`: tile, title, the Connect button for an integration with a
  connection, the `Editor` inside an `ErrorBoundary`, the canvas picker). The node reads the connection through
  `integrationConnected` (`src/integrations/index.tsx`), where an `isConnected` that throws is logged once and
  reads as not connected. The step's other hooks are read the same way beside it, each logged once when it
  throws: `automationStepTitle` (the package's name), `automationStepBlurb` (no line), `newAutomationStepFields`
  (asked as the picker shows, so `create()` has no side effects; one that throws leaves the step out of the
  picker) and `automationStepIncomplete` (nothing to say, the server checking the step again on save). It replaced
  the Slack and Linear code in
  `src/pages/AutomationEditor.tsx`, `src/components/AutomateShell.tsx` and `src/pages/Automations.tsx`; Linear's
  teams request moved into `src/integrations/linear/automationStep.tsx`.

## MCP tools

An extension's `registerMcpTools(server, helpers)` gives MCP agents and the Doop Agent the same tools
(`server/integrationTools.ts`, `server/residentIntegrationTools.ts`).

- Capture: the registration runs against a recorder standing in for the `McpServer`. It keeps each
  `registerTool(name, config, callback)` as an `IntegrationTool` (the extension's id, the name, the config as given:
  title, description, input and output schema, annotations, `_meta`; the callback) and throws on anything else:
  another member of the server (`registerPrompt`, `registerResource`, `server.server`, …), a member of what
  `registerTool` answers (`enable`, `disable`, `update`, `remove`), a `registerTool` after the registration returned,
  and a registration that answers a promise (every tool is registered before it returns).
- Types: `registerMcpTools(server, helpers)` is handed an `IntegrationToolRegistry` (`server/extensions.ts`), the
  recorder's own shape rather than the `McpServer`, so the published types refuse what the recorder refuses:
  `registerTool` alone (no `tool`, `registerPrompt`, `server`, nothing on what it answers), a `title`, the three hints
  set to booleans, an `inputSchema` and `outputSchema` of zod 4 (a shape or a `z.ZodObject`, never JSON Schema), and
  a callback typed from the input schema, `(args, extra)` or `(extra)` alone, `extra` an `IntegrationToolExtra`
  (`signal`, `requestId`: what both surfaces hand it). The built-ins register on the same type. The checks as a
  package loads and as a tool is offered stay, for a package built without the types.
- Per use, not once: a tool's callback closes over the helpers it was registered with, and those carry who is
  calling. So tools are captured where they are used, with that use's helpers: per MCP request (`buildMcpServer`
  registers Doop's tools, then each capture on the request's server, `doopServer` building the first part), per
  Doop Agent run (on its first tool call or listing, kept on its `RunState`), and at boot with `LISTING_HELPERS`,
  whose tools are never called. Capturing once for every use would need helpers that look the caller up as a tool
  runs, and a registration that reads `helpers.ownerId` once (Storybook destructures it) would then act for nobody
  without a sound. Registering is cheap, and MCP registers every tool per request anyway.
- At runtime (`integrationTools(helpers, taken)`) every rule below is checked again on each capture, for packages
  and built-ins alike: an extension whose registration throws is left out, and so is each tool that breaks a rule
  against the names before it (Doop's on that surface, then the tools kept from the extensions before it, then its
  own: a second registration of a name is left out, the first kept); each is logged once (`[integrations] <id>'s MCP
tool <name> left out: <every problem>`) and the request or run goes on with the rest. A registration can register
  other tools for one caller than it did when its package was checked, so the check as it loads is not the last word,
  and a clash between two extensions leaves out the later one's tool, said, never one taken silently over another.
- Rules (`toolProblems`), the ones Doop's own tools are held to (`tests/mcp-tools.test.ts`): a name of 1 to 64
  letters, digits, `_` or `-` (what MCP and every model API a run uses accept), registered once, taken by no Doop tool
  on either surface and by no extension before it; a `title`; `readOnlyHint`, `destructiveHint` and `openWorldHint`
  each set to a boolean, never read-only and destructive at once; an `inputSchema` that is a shape or an object
  schema of Doop's zod (`doop.zod`, zod 4), or none (`parametersOf`), since a run is shown it converted from that
  zod; and one JSON Schema can say (no date, bigint or custom check), since zod 4's converter throws on those, here
  and in the MCP SDK's `tools/list`, which one such tool would fail for every tool; and an `outputSchema`, if it has
  one, held to the same (`resultsOf`: a shape or object schema of `doop.zod`, which JSON Schema can say on its output
  side), since the SDK throws as it registers a tool whose `outputSchema` is not zod, failing every request, and as
  it lists one JSON Schema cannot say.
- A package's tool names start with its id and an underscore (`fixture_note` for `fixture`; `namePrefix`), and a
  little more. An id has no underscore, so the first underscore ends it and no two packages' tools can share a name;
  the built-ins (`isBuiltIn` in `server/extensions.ts`) keep the names they have.
- Packages are checked as they load (step 5 of Server loading, `packageToolRefusal` against `toolOwners`): captured
  with `LISTING_HELPERS` and again as a signed-in caller's (`CHECK_HELPERS`, an `ownerId` of no account), so a tool
  registered only for an account is checked too, a package is refused when its registration throws
  (`registerMcpTools failed: <why>`) or a tool breaks a rule (`its MCP tools are refused: <every problem>`), with the
  reason in `packages` and the `[integrations] <id> not loaded` log. An error the registration threw itself is told
  to admins alone (anyone else reads `registerMcpTools failed`), as the loader's other raw errors are; the recorder's
  refusals are Doop's words, told to everyone. A name Doop or a built-in already has is the one exception: the prefix still
  allows one (a package `get` and a `get_canvas`, or a tool a later Doop adds), so that tool alone is left out and
  logged (`[integrations] <id>'s MCP tool <name> left out: …`), and the package loads with the rest; an upgrade of
  Doop never disables a package for a name. Built-ins are not refused at runtime; a test holds each to the same rules
  against Doop's tools and the other built-ins'.
- MCP: `buildMcpServer` registers each capture on the request's server through `loadToolTargets`, as before (the
  canvases a call names loaded and held, one operation per call, a tool without an input schema too), one tool at a
  time (`registerEachTool`): a tool the SDK refuses as it registers is left out and logged once, and the request has
  every other tool. Its helpers are the
  request's: the account, the agent of that name, `canvasFor` by the account's role, feedback claimed into a result,
  the set_status nudge. `get_guide` carries every extension's `mcpGuideLines`.
- Reads (`callIntegrationTool`, both surfaces): Doop cannot tell which integration tool reads a frame, so every call
  waits first, as Doop's own reads (`get_frame`, `screenshot_frame`, …) do, for component changes queued on the
  canvases it names and the run's own (`settleCanvasesForRead` in `server/propagation.ts`, at most 2 s), so what it
  reads shows a component change made just before it rather than the frame as it was queued.
- Bounds (`callIntegrationTool`, both surfaces): a call has `DOOP_INTEGRATIONS_TOOL_MS` (`server/env.ts`, 60 s) to
  answer, and is stopped sooner when the request cancels it (MCP's `extra.signal`), the Doop Agent run is stopped
  (`RunState.stop`, the run's abort, which also reaches its model call) or the desktop or Gemini harness relaying it
  closes the run (`LocalHarnessRequest.execute`'s `closing`, aborted by `LocalAgentRuns.close` and the Gemini relay
  before they wait for the call in flight). A call stopped is answered at once as a `WriteRefusedError`: `<name> took
longer than <ms> ms, so it was stopped: …` or `<name> was stopped before it answered: …`. Its operation undoes
  what it wrote and lets its canvases go (`withArgsCanvases`, `withCanvasesHeld`), the `signal` the callback was
  handed in `extra` is aborted, and nothing waits on it any more: so a hung package's call no longer holds a
  canvas, an MCP request, a run's turn or a harness's close. What the callback goes on doing is its own, outside any
  operation (each of Doop's writes it makes then commits by itself, as a notice cut off does): a tool should stop
  when its `extra.signal` aborts.
- Answers (`callIntegrationTool`, both surfaces): a tool with an `outputSchema` must answer `structuredContent` that
  matches it, as MCP asks. The SDK checks that only once the tool has returned, after its operation committed, so a
  mismatch would answer an error for a write that stands, and an agent retrying would write twice. So Doop checks it
  first, inside the call's operation (`checkedAnswer`): an answer without `structuredContent`, or with one that does
  not match, is a `WriteRefusedError`, the operation undoes what the call wrote through Doop (`runCanvasWrite`, an
  element-id stamp up to its sub-commit) and the agent is told
  `<name> answered structuredContent that does not match its outputSchema (<what>): nothing it changed on the canvas
was kept`. An answer marked `isError` is not checked. What a package writes to its own tables through `doop.db` is
  outside Doop's write boundary and stays: a tool that declares an answer shapes it before it writes its rows.
- Doop Agent (`runIntegrationTools`): each tool joins the run's tools after Doop's (`runTools`). The model is shown
  its description (else its title) and its zod input as JSON Schema through `jsonSchemaOf`, the conversion it is
  shown Doop's tools with (`server/agentToolShapes.ts`), less the MCP call context: no `agent_name`, and
  `canvas_id`, where the tool has one, optional and worded as the run's own canvas when left out. A call gets that
  context back (the role's name; the run's canvas when it names none) and is checked against the tool's own zod by
  `checkedCall` (`resident.ts`'s check: null for an optional parameter counts as not given), refused with what is
  wrong before the callback runs. It runs in the run's operation like every resident tool call (a throw undoes what
  it wrote and answers its message), with every other canvas it names (`canvas_id`, and the canvases of `frame_id`
  and `frame_ids`, read as MCP reads them, `argsCanvases`) loaded and held for the call when the reader can view it
  (`canvasesReadByCall`).
  The callback is called as MCP calls it (`(args, extra)`, or `(extra)` for a tool with no input), `extra` a stand-in
  whose `sendRequest` refuses, and its answer checked as over MCP (Answers, above). Its `McpToolResult` becomes the
  run's tool result: text, PNG, JPEG, GIF and WebP images in order, a line in place of anything else, the structured
  content as JSON when there is nothing else, and `isError` as the result's error.
- A run's helpers (`runHelpers`): `ownerId` is the reader, the person who asked, else the account the run is billed
  to (the `READS_ELSEWHERE` rule); `actorFrom` is the run's role whatever name it is passed; `canvasFor` answers
  `view` for any canvas the reader can view (`canReadCanvas`) and `edit` or `comment` for the run's own canvas alone,
  since a run writes nowhere else; `noCanvas` says which of the two refused; `withFeedback` and `withStatusNudge`
  answer the result as it is (a run's feedback came in its request and was claimed for it then; a run says its own
  status); `err`, `text`, `textWithNudge`, `frameSummary` and `takeImportSlot` (MCP's import rate) are MCP's own
  (`server/toolHelpers.ts`).
- Delivered work: a call that succeeds on a tool whose `readOnlyHint` is not `true` counts (`integrationWrites`,
  beside `arrangeWrites` in `deliveredWork`), so a card answered with a ticket filed or a translation saved
  finishes; a read or a refusal does not.
- Checked work (`server/changeChecks.ts`): a frame on the run's canvas that a call of a tool not marked read-only
  created or wrote itself, its version (`updatedAt`) moved by the call's end, is noted as the run's change (a
  delivered frame too, `mutatedFrames`), so the run looks at it before it finishes as it does after its own writes,
  and the result says what is left. What the call wrote is told by the writes themselves, not by versions moving:
  each frame write the room is told of (`broadcast` in `server/actions.ts`) is noted in the async context it was made
  in (`tracingFrameWrites`, `server/frameWriteTrace.ts`), so another writer's save during the call (a person, another
  agent) is not the run's. A read-only tool's call is never the run's work, an element-id stamp it made included.
- System prompt & tool hints: a `# Integration tools` block after the workspace library's names the tools, says how
  `canvas_id` reads in a run, carries the `mcpGuideLines` of every extension that gave the run a tool, and notes how
  MCP tool names map onto the Doop Agent's own tools (`get_component_preview` → `screenshot_component`, `get_frame` →
  `get_frame_html`, `get_frame_screenshot` → `screenshot_frame`) in case a package's guide lines or tool answers name
  the MCP ones. Built-in extensions' own tool guidance (Storybook's `NEXT_STEPS` and component fidelity notes) avoids
  hardcoding MCP-only tool names where the Doop Agent uses another name.
- Every resident path: the API transports (Anthropic, OpenAI, Chat Completions) get `runTools` as `AgentTurnRequest`
  tools; the desktop harness (Claude Code through the local agent relay, `server/localAgent.ts`) and the Gemini cloud
  pilot (`server/geminiCloudMcp.ts`) get them in `LocalHarnessRequest.tools`, which their run-scoped MCP servers list
  (`listedTool`) with the integration tools' titles and annotations (`HarnessTool`). A model API takes no annotations,
  so the API paths carry none. Calls on every path go through `execTool`.
- Tests: `integrationTools.test.ts` (the recorder, the rules), the built-ins' case in `mcp-tools.test.ts`,
  `integrationLoader.server.test.ts` (the fixture's `fixture_note` and `fixture_get_note` over `/mcp` with agent
  keys, the broken `missing-annotation`, `doop-tool-name`, `taken-tool-name` and `registers-prompt` packages, and
  `colliding-tool`, which loads without the tool Doop's `get_canvas` took),
  `residentIntegrationTools.test.ts` (the fixture on a PGlite of its own, Linear's, a frame-writing tool; the API and
  harness paths) and `agentToolParity.test.ts` (an integration's tools on both surfaces, its resident `canvas_id`
  the one difference).

## Integrations page

`src/pages/Integrations.tsx` lists, below the connections, every package the server found (`packages` in
`GET /api/integrations`), by name and version, with why one did not load on the server or in this browser
(`integrationsNotLoaded()`). Each entry names its `folder`, which keys its row, since two folders can give one id. A package's `SettingsCard` shows among the connections; every card, the built-ins'
too, sits inside an `ErrorBoundary`.

## Built-ins on the same hooks

Linear, Slack and Storybook stay compiled in and move onto these hooks, so the core stops naming them:

- Their own tables' definitions (`linear_*`, `slack_*`, `storybook_sources`) move to their folders, listed in
  `drizzle.config.ts`'s `schema`. The tables stay in the core migration history, which already created them.
- Their entries in `server/accountDeletion.ts`, `server/secretBackfill.ts` and `server/db/persist.ts` move to
  `onUserDeleted`, `sealedColumns` and `onCanvasDeleted`.
- Their automation steps move to `automationStep`.
- Their settings keep their names in `server/env.ts`: renaming them would break existing deployments.

Meta is not on the registry and stays as it is.

## Types package and template

- `@doop-design/integration-api` carries the declarations of the server API, the client API, `ServerExtension`,
  `ClientIntegration` and the manifest. It is packed by `scripts/pack-integration-api.mjs` and published at Doop's
  own version on each of Doop's release tags (`vX.Y.Z`) by `publish-integration-api.yml` (RELEASE.md), so a
  package's `apiVersion` is the version of the types it installed: its build reads it from
  `@doop-design/integration-api/package.json`. `integration-api/package.json` carries no version of its own: the pack
  writes Doop's in, and refuses a template that gives one. Its `manifest.schema.json` suggests that version as the
  `apiVersion`.
- A starter template, in its own repo, depends on it and builds a package folder: the client bundle with the four
  imports left out, the server bundle, drizzle-kit for migrations.

## Not in scope

Installing from the UI, loading a change without a restart, switching a package per workspace, running untrusted
code.
