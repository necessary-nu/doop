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
  - `id`: `[a-z][a-z0-9-]*`, unique on the instance and not one Doop keeps (`RESERVED_INTEGRATION_IDS`): a
    built-in's, `packages`, the core's automation step types (`agent`, `pull`; a package's step's `type` is its id),
    and every first segment of Doop's own routes below `/api/canvases/:id/` (`frames`, `components`, `comments`,
    `tokens`, `pages`, `guides`, `members`, …; `tests/integrationManifest.test.ts` reads the server's routes and fails
    on one not listed). As for a built-in it is the URL segment (`/api/integrations/<id>/…`,
    `/api/canvases/:id/<id>/…`, `/webhooks/<id>`) and the package's key in the Integrations status object.
  - `apiVersion`: the version of the APIs below the package was built against, an integer.
- `server.js`: an ES module for Node 26 with its dependencies bundled. Its default export is a function the loader
  calls with the server API: `(doop: IntegrationServerApi) => ServerExtension`. A mounted folder cannot resolve
  Doop's modules (Node has no import map), so everything it needs from Doop comes through that argument; its types
  come from `import type`, which nothing resolves at runtime.
- `client.js`: an ES module for the browser with its dependencies bundled except `react`, `react/jsx-runtime`,
  `react-dom` and `@doop-design/integration-api`, which the page's import map resolves to Doop's own copies. Its
  default export is the `ClientIntegration`.
- `client.css`: loaded with the page. It can use the design tokens (the custom properties of `src/styles.css` are
  global). Tailwind classes Doop's own build does not use do not exist.
- `migrations/`: a drizzle-kit output folder (SQL files and `meta/_journal.json`). Tables are named `<id>_…`, the
  id's dashes as underscores.
- Code both sides run (a compose transform, below) is bundled into both files.

## Installing

- `DOOP_INTEGRATIONS_DIR` (`server/env.ts`), default `integrations` under the working directory, so
  `/app/integrations` in the image. `docker-compose.yml` mounts `./integrations` there.
- Restart to install, update or remove a package. Removing a folder leaves its tables in place.

## Server loading (`server/integrationLoader.ts`)

At boot, before anything reads `extensions`, for each folder in id order:

1. Read the manifest (`shared/integrationManifest.ts`, zod). Refuse it when it is invalid, names a file the folder
   does not have, takes an id already in use, or carries an `apiVersion` this server does not support
   (`SUPPORTED_API_VERSIONS`).
2. Run its migrations: `migrate(db, { migrationsFolder, migrationsTable: '__integration_<id>' })`, on Postgres and
   PGlite alike (`migrateFolder` in `server/db/index.ts`).
3. Import `server.js` and call its default export, each bounded by `DOOP_INTEGRATIONS_HOOK_MS` (5 s, the bound of
   every package hook Doop waits on, `withinHookBound` in `server/integrationHooks.ts`): a module or a factory that
   has not answered by then refuses the package.
4. Check its extension (`extensionProblems` in `server/extensions.ts`, which a test holds the built-ins to as well)
   and its MCP tools (MCP tools, below), and refuse it for any problem with them (`its extension is refused: …`,
   `its MCP tools are refused: …`).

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

- `webhookRouter`, `canvasRouter` and `connectRouter` that throw (`guardedHook`): the router is not mounted, and its
  routes answer 404.
- `startWorker` that throws or rejects (`awaitedHook`): the server goes on without that worker.
- `connectionStatus` that throws or rejects: `GET /api/integrations` answers, with
  `{ error: 'its connection status could not be read' }` under the extension's id.

Each is logged the first time per extension and hook (`[integrations] <id> <hook> failed: …`). What Doop waits on is
bounded by `DOOP_INTEGRATIONS_HOOK_MS` (`withinHookBound`): the import and the factory at boot (Server loading),
`loadPages` and `evictPages` (Frame pipeline), `initData` (Room data).

## Server API (`server/integrationApi.ts`)

What a package gets from Doop, versioned by `apiVersion`:

- Shared libraries, so a package uses Doop's instances: `express`, `zod`, `drizzle` (`drizzle-orm` and
  `drizzle-orm/pg-core`, so the tables a package defines are tables of the same drizzle as `db`), `db`, and
  `sealedText` for credentials (`server/db/schema.ts`, sealed by `server/secretBox.ts`).
- `db` is typed `IntegrationDb`: drizzle's Postgres database with no schema (`PgDatabase<PgQueryResultHKT>`), on
  Postgres and PGlite alike, for the package's own tables. Doop's tables are not part of the API: a package reads
  Doop's data through the functions below, and a Doop table becomes API only by being added to
  `IntegrationServerApi` on purpose.
- `config`: the environment variables named `DOOP_INTEGRATION_<ID>_<NAME>` (the id upper-cased, dashes as
  underscores), read in `server/env.ts`, the one file that may read `process.env`.
- Reads: canvases and frames from the store, `canvasRole`.
- Writes: `runCanvasWrite` (`server/canvasWrites.ts`), `ensureElementId`, `ensureElementIds` (Element ids, below).
- Room: `broadcast(canvasId, payload)` (Room data, below).
- Rendering: `bumpRender(canvasId, key)` and `restyle(canvasId, frameIds)` (Frame pipeline, below).
- Events: `onCanvasEvent` (`server/events.ts`). One subscribed while the factory runs starts once the package is
  accepted; a refused package's never starts.
- Errors Doop tells apart by class: `errors.AutomationPullError` (thrown with `'reconnect'`, a step's run offers the
  reconnect) and `errors.OAuthStartError` (an OAuth start answered with its status and message). A package cannot
  import them, so it throws these.

Each export is documented where it is defined. A change that breaks a package bumps `apiVersion`.

## `ServerExtension` hooks

Unchanged: `id`, `webhookRouter`, `startWorker`, `connectionStatus`, `oauth`, `connectRouter`, `canvasRouter`,
`runAutomationPull`, `runAutomationAction`. `registerMcpTools` and `mcpGuideLines` keep their shape and reach the Doop
Agent too (MCP tools, below).

New:

| Hook                                     | Called from                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `onCanvasDeleted(canvasId)`              | `persist.deleteCanvas` (`server/db/persist.ts:1050`)                                                                                |
| `onUserDeleted(userId)`                  | `purgeUserData` (`server/accountDeletion.ts:16`), before the account's canvases go                                                  |
| `sealedColumns`                          | appended to the reseal list in `server/secretBackfill.ts`                                                                           |
| `loadPages(canvasId, pageIds, frameIds)` | awaited inside `store.loadPages` (`server/store.ts:216`)                                                                            |
| `evictPages(canvasId, pageIds)`          | `store.evictIdle` (`server/store.ts:479`)                                                                                           |
| `initData(canvasId, userId)`             | the room's `init` (`shared/types.ts:675`)                                                                                           |
| `compose`                                | Frame pipeline, below                                                                                                               |
| `onFrameWritten(change)`                 | after commit, for each `frame:created`, `frame:updated` and `frame:deleted` the room is sent (`broadcast`, `server/actions.ts:143`) |
| `onFramesCopied(copied)`                 | Where a frame came from, below                                                                                                      |
| `htmlFreeCanvasRoutes`                   | the REST middleware's `canvasRouteTarget` (`server/index.ts`), Canvas routes below                                                  |
| `automationStep`                         | Automation steps, below                                                                                                             |

`change` is `{ canvasId, frame }`, or `{ canvasId, frameId, deleted: true }`. `loadPages` exists so that what
`compose` needs for a frame is in memory before anything renders it: composition is synchronous.

## Canvas routes

- `canvasRouter` is mounted at `/api/canvases/:id/<id>` behind the session gate. Before any canvas route runs, the
  REST middleware reads the frame HTML it needs into memory and holds the canvas until the response is done: for a
  package's routes, the whole canvas.
- `htmlFreeCanvasRoutes` lists the package's routes that read no frame HTML, as `[method, RegExp]` pairs, the pattern
  tested against the path below the router's mount (`['GET', /^\/export$/]` is `GET /api/canvases/:id/<id>/export`;
  the mount itself is `/`; no `g` or `y` flag, since `test` would keep its place: a package with one, or with an entry
  that is not a method and a RegExp, is refused as it loads). Nothing is read or held for those, as for Doop's own
  `HTML_FREE_CANVAS_ROUTES` (`htmlFreeIntegrationRoute` in `server/extensions.ts`, which `canvasRouteTarget` asks
  after every rule of its own), so a large canvas's state or export route no longer reads every page. A frame's `html`
  throws there unless the handler reads it first (`doop.loadFrame`); `ensureElementId` and `ensureElementIds` read
  their frame themselves. A list of patterns rather than a flag on the router, since the middleware runs before the
  router and Doop's own list has this shape.

## Element ids

- `ensureElementId(frameId, selector, by, like?)` is the editor's stamp (`POST /api/frames/:id/element-id`) for one
  element. `ensureElementIds(frameId, selectors, by)` is the same for many elements of one frame: the
  `stamp-element-ids` command (`actions.stampElementIds`, also the boot backfill of comments), every stamp in one
  annotation write (sign-off stands, no version, `updatedAt` one step on), answering the id per selector in order,
  null where the selector finds nothing or cannot be read, and `frame`.
- A selector longer than `MAX_ELEMENT_SELECTOR_CHARS` (1,000, the bound the `/element-id` route holds a browser to)
  is not followed: `ensureElementId` answers undefined, `ensureElementIds` null for it. It is never cut to the
  bound, which could leave a path to another element, an ancestor.
- Both read the frame into memory first if it is not, and resolve only once a stored copy of the frame carries the
  ids: the write is a sub-commit (`checkpoint()`) that stands whatever becomes of the request, it is put in
  `unsavedStamps` and stored at once (`stampSaved`, `persist.saveFrameNow`), and an id is handed out only after
  that, whichever call made it. So a package writes its rows naming the ids after the frame that carries them, and
  a crash between the two leaves a stamped frame with no rows, never rows naming an id the frame lacks. The room
  hears of the stamped frame at the sub-commit. Undefined when the frame is gone, is being streamed into, or could
  not be stored.

## Where a frame came from

A package keeping data per frame (and per element id inside it) hears which frame a new one was made from, so its
data can follow: `onFramesCopied({ reason, frames: [{ from: { canvasId, frameId }, to: { canvasId, frameId } }] })`
(`FramesCopied`, `FrameRef` in `server/extensions.ts`), called after the new frames are stored and before
`onFrameWritten` tells of each of them. One call per duplication or creation.

| `reason`    | when                                                                                              | from                      |
| ----------- | ------------------------------------------------------------------------------------------------- | ------------------------- |
| `page`      | a page duplicated (`actions.duplicatePage`, after the request's commit)                           | the same canvas           |
| `canvas`    | a canvas duplicated (`POST /api/canvases/:id/duplicate`, `actions.duplicateCanvas`)               | a canvas the person edits |
| `community` | a Community listing copied (`POST /api/community/:id/copy`): the copier may not open the source   | someone else's canvas     |
| `frame`     | a frame duplicated (⌘D) or pasted, also with ⇧⌘V and ⇧⌘R                                          | a canvas the person reads |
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
  `src/lib/history.ts` (the deleted frame's id, before `remapId`), `duplicateFrames`, and the clipboard's pastes
  (the clip keeps each copied frame's id; a clip from before that names nothing). The route checks the claim
  (`actions.copySource`) before anyone is told: a `frame` source must be a live frame on a canvas the person may
  read (`canvasRole`); a `restore` source must have been deleted from this same canvas, which the server knows from
  a ledger of recent deletions (`deletedFrames`, recorded as a deletion commits, in memory, the newest 10,000), and
  is told once, to the first creation that claims it. A claim that does not hold makes the frame all the same, as
  a new one. After a restart the ledger is empty, so an undo then makes a new frame as far as packages know.
- A `restore` source is deleted: a package told `onFrameWritten({ deleted: true })` must keep the frame's data a
  while (until it hears of a restore, or for as long as undo is likely) to have something to move.
- Not reported: a layer copied, in its frame or out of it (⌘D on a layer, ⌥-drag, a pasted element). A copy is a
  new element, so `renameIds` (`src/lib/layers.ts`) and `withoutElementIds` (`src/lib/layerEdits.ts`) take its
  `data-doop-id`s off, leaving comments and links on the original, and nothing keyed by them could follow; and it
  is part of a frame, not a frame. Nor are moves that end in a new frame (a layer lifted onto the canvas, standalone
  shapes grouped or ungrouped, `src/lib/canvasGroups.ts`), whose frame ids change under the elements they move.

## Frame pipeline

A package can change what a frame shows without writing the frame, the way the canvas's tokens and component
styles are composed in today (`shared/frameCompose.ts`).

- `compose.apply(html, data)`: in the package's shared code, string-level, deterministic and idempotent. It runs
  after Doop's own composition, packages in `extensions` order (the built-ins as listed, then the packages by id).
  It is handed whole documents only: a frame still streaming in is composed without any package's part. On the
  server `withIntegrations` asks itself whether an agent is streaming into the frame (`isFrameMidStream`, which
  `server/actions.ts` hands `composeStreamsThrough` as it loads), so every composition of it skips the packages
  whether its caller says `partial` or not: renders, the inline-data check of the next chunk, `edit_frame_html`,
  `get_frame` with `expand_components`, the agent API. A playback's revealed prefix is passed as `partial`.
- Server: `compose.frameData(canvasId, frameId)` returns `data`, synchronously; undefined means nothing to compose
  into that frame, and `apply` is not called. `composedHtml` and `composedFrame` (`server/frameCompose.ts`) take the
  frame, so every server render (`renderDocument`), the PDF export, MCP's `get_frame` with `expand_components`, the
  agent API's rendered form, the version preview and the composed answers for clients that do not compose (REST,
  and the room through `legacyFrame`) include it. `resourcesOf` stays the canvas's, and asset refs are read from
  the canvas's composition alone (`canvasComposedHtml`), since there is no frame where they are projected. A
  Memory reference is pinned with the canvas's composition only (`store.addReference`).
- Loading: `loadPages(canvasId, pageIds, frameIds)` is awaited by every `store.loadPages` (in parallel with the
  frame HTML; `'all'` is named as every page) and by every render of one frame (`store.renderableFrame`, with no
  pages and that frame, which may be on a page that is not loaded), so it answers at once for what it holds
  already. One that fails, or has not answered within `DOOP_INTEGRATIONS_HOOK_MS` (`withinHookBound`), is logged
  (the latter as `[integrations] <id> loadPages timed out`) and the load goes on; composition does without the
  data. So a package that hangs holds up no room join, request or render, and the canvas can still be dropped; what
  it reads after the bound is its own to keep or drop. `evictPages` is called once per canvas per sweep with the
  pages it dropped, and not waited for; one that throws, or answers a promise that fails or outlasts the bound, is
  logged. A render's read is a load like any other: no sweep drops the canvas while it runs, and it counts the
  frame's page as used, so what a package read for it goes in that page's `evictPages` once the page is idle, as for
  a load naming a frame on another page (a component's main), whether or not the page's HTML came into memory.
- Render caches: `compose.renderKeys(frame)` names what a frame's render read; `stampRender`
  (`server/frameCompose.ts`) adds them as `integration:<id>:<key>` dependencies, and `doop.bumpRender` retires
  those renders through `bumpStyle` (`server/styleVersion.ts`).
- Native apps and older bundles: `doop.restyle(canvasId, frameIds)` sends them those frames composed again, after
  the commit of a write in progress, through `restyledFrames` in `server/legacyFrames.ts`, whose `SharedChange`
  gains `{ frameIds }`. A frame goes only to a connection whose copy it changes: for a frame a package composes
  into, the key of what a connection was sent covers the whole document. The `frame:updated` names the frame's last
  author as its actor, as an annotation does.
- Browser: the client's `compose` (`FrameCompose` in `src/integrations/index.tsx`) has `frameData(frameId)`,
  `subscribe(listener)` and the same `apply` and `strip`. `src/main.tsx` hands `src/lib/frameCompose.ts` the
  registry (`composeFramesThrough(clientIntegrations)`), whose order is the server's: the built-ins as listed, then
  the packages in the order the page lists them, which is by id (`clientPackages`). `composeFrame` and
  `useComposedFrame` take the frame id (FrameView, the prototype player, the drag previews, the client-drawn
  exports, the HTML download, `showFrameHtml`), and a partial document gets no package's part. `useComposedFrame`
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
  side effects; it may read the package's data for the frame): `storedHtml` and `sourceHtml`
  (`server/frameCompose.ts`) run every package's `strip`, the last package's first, on every write, under either
  setting of `DOOP_LEAN_FRAME_STORAGE`, since a client that does not compose sends back the composed document it
  was sent. `frameId` is the frame the document was composed for: the frame written; for a frame being created,
  the frame it was made from when the creation names one (`copiedFrom`, checked: a duplicate or paste from such a
  client is its source's composed document); else `''`. Given `''`, `strip` must take its part out by what `apply`
  marked in the document alone, never by data it reads for a frame. On a source it changes nothing. A package that finds a person's edit inside what it added (text it
  swapped in) records that edit itself, through its own routes and an `integration` history entry; on the server a
  client that does not compose loses such an edit.
- An edit inside a package's part leaves the frame alone. FrameView's save of the runtime's edit sends nothing when
  the stripped source is the stored one over again (`sameDocument`, `src/lib/sameDocument.ts`): no PATCH, so no
  version, no sign-off change, no new author and no `onFrameWritten`, and no undo step of Doop's. The two are read as
  the runtime holds a document (root attributes, head and body as the parser makes them), since the runtime
  serializes what it holds and respells a source written by hand or by an agent; and without `data-doop-text`, the
  mark the runtime puts on any element a person types in. That mark is persisted on purpose (a text whose markup the
  editing changed, a paragraph turned into a list, stays one layer), but where nothing else changed it adds nothing,
  so a package's `strip` need not know of it: it keeps attributes it did not add, the mark among them, and the save
  path does not count it. An edit elsewhere in the frame is saved as before, the mark included.
- A `compose` hook that throws, or answers something other than a string (a list of strings for `renderKeys`), is
  skipped for that call, the document left as it was, and logged the first time per package and hook.
- Frame writes: `onFrameWritten` is called from the room broadcast of `server/actions.ts`, once the message has
  gone out after the commit, with the frame as the store holds it then. It is called once per version of a frame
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
  `withAppBanner`, last in the head as before) and the catch-all answer the written page, revalidated on every load,
  or, in production without a page, 503 with a short plain message while the API runs as usual.
- A package's files are served from `/integrations/<id>/`, with the file's hash in the query and long caching.
- `BUILD_ID` becomes `buildId()`, read as a browser joins the room: the hash of the written page
  (`pageBuildId`), which names the hashed bundles and each package's id, version and file hashes. Open tabs learn
  their page is stale after the bundle or a package changes, and a server-only package changes nothing they load.
  Without a page (development, or production with no build) it is `dev`, as before.
- `src/main.tsx` imports each listed `client.js` before React mounts (beside `initLocale()`, all at once, registered
  in the listed order). One that fails to import, or whose default export is not an object with that id and a
  name, is skipped and logged (`[integrations] <id> did not load in this browser: <reason>`), and recorded:
  `integrationsNotLoaded()` (`src/integrations/index.tsx`) is what the Integrations page will say did not load.
  Each import is bounded by `INTEGRATION_CLIENT_LOAD_MS` (5 s, `importClient` in `src/integrations/clientImport.ts`):
  one that has not loaded by then (a response that never completes, a module that awaits forever) is recorded as
  timed out and the app mounts without it. A module that arrives later still runs, but is never registered: the app
  mounted without it, and a slot read as the app mounts (the marker chain) would have it only in part. The page says
  it timed out until the next load.
- Registration: `clientIntegrations()` (`src/integrations/index.tsx`) is the built-ins plus what registered through
  `registerIntegration` (an id the page already has is refused and recorded), and `canvasActions()`
  (`src/lib/actions/registry.ts`) replaces the exported `ACTIONS`. Every reader calls them where it is used.
- Development: Vite writes the page, so `integrationPage` (`src/integrationApi/vitePlugin.ts`, `transformIndexHtml`,
  serve only, the app's `index.html` only) writes the same head with `integrationHead`: the import map points at the
  entries' sources (`/src/integrationApi/*.ts`), and the packages are the API server's, which the plugin asks for on
  every load of the page at `GET /api/integration-clients` (public, registered only outside production; while the
  API server does not answer the page lists none). Vite's proxy sends `^/integrations/[^/]+/`
  (a package id and a file) to the API server, so `/integrations` itself stays the app's page.

## Client API (`@doop-design/integration-api`, `src/integrationApi/index.ts`)

- Store: the open canvas, its pages and frames, the selection (`selectedIds`, `selectedElement`,
  `selectedElements`).
- UI: the primitives of `src/components/ui` (buttons, fields, menus and menu items, panels, tooltip, badge), so
  packages look native in both themes.
- Edits: `saveFrameHtml` (`src/lib/layerEdits.ts:138`), `styleElement` (`src/lib/frameBridge.ts:466`),
  `api.updateFrame` with `recordUpdate`. Each records undo as it does for the editor.
- History: `recordIntegration({ label?, undo, redo })` (`IntegrationEdit`), an `integration` entry in
  `src/lib/history.ts` for writes to a package's own data, recorded once the write has landed: one discrete step,
  whose undo and redo call the package's functions and are awaited before the next step runs. Nothing is recorded
  with no canvas open. A step whose undo or redo fails is dropped, and a notice names its `label`. A run of changes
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
  while the frame is mounted; a listener that throws is logged and the frame goes on.
- The package's room data (below); `showToast(text)`, the canvas page's notice (on the Integrations page a
  `SettingsCard` has its `showToast` prop instead); `useLanguage()` / `getLanguage()` (the `Locale` in use) and
  `useTheme()` (`light` or `dark`, resolved); `integrationFetch(id, path, init?)` for `/api/integrations/<id>/…` and
  `canvasIntegrationFetch(canvasId, id, path, init?)` for `/api/canvases/<canvasId>/<id>/…`, sent with the editor's
  session and headers (`COMPOSES_HEADER`, exported for a request a package makes another way, and a JSON
  `Content-Type` unless `init` names one or its body is not a string, which `fetch` types itself), answering the
  parsed JSON (undefined for an empty body) or throwing `ApiError` with the status and body.
  `integrationFetchResponse` and `canvasIntegrationFetchResponse` send the same requests and answer the `Response`,
  its body unread, for an answer that is not JSON (a file to download); a refusal throws the same `ApiError`.

## `ClientIntegration`

- Existing fields stay. The connection fields (`isConnected`, `disconnect`, `disconnectCopy`, `SettingsCard`)
  become optional, for a package with no account. Text a package supplies is a catalog key or a function of the
  translator, `(t) => string`, read where it shows, so it follows a language switch: `CanvasAction.label`
  (`ActionLabel`, read through `actionLabel`), `disconnectCopy` and `layersTab.label` (`IntegrationText`, read
  through `integrationText`, which takes the fallback for a function that throws: none for the disconnect copy,
  the package's name for a tab).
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
  or the saved HTML), `ElementSectionProps` and `LayerBadgeProps` (from the saved HTML, as the Layers tree reads
  it, `LayerNode.elementId`). None is stamped for a slot (`ensureElementId` does that when a package needs one).
  The slots:

| Slot             | Rendered in                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actions`        | `canvasActions()`, after the built-ins, each id namespaced `<package id>:<action id>` (on a chord clash the built-in wins): the keyboard, ⌘K, the main menu, the macOS menu bar                 |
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

- Edit rights: packages check them themselves (`canEditOpenCanvas`). The element menu and the panels reach only
  editors, as their hosts already do; the frame and page menus, the Layers panel and the bar also reach view and
  comment links. An action with `edit: true` is refused to readers, as built-in ones are.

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
  carry or runs past the bound is logged and left out, and the room opens. `init` carries `integrations`, each
  package's answer by id. A frame's HTML may not be in memory yet when it runs.
- `ServerMessage` (`shared/types.ts`) gains `{ type: 'integration'; id; payload }`, sent by
  `doop.broadcast(canvasId, payload)` through the room's `broadcast` (`server/actions.ts`): after commit inside an
  operation, never for a refused write, at once outside one. The payload is copied as JSON at the call, so what
  JSON cannot carry throws there. Signed-out guests get no room data and no `integration` messages (`GUEST_HIDDEN`).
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
  integration step's own fields go through its schema. A type nothing installed runs is refused when saved and
  counts as incomplete, which keeps its automation off the schedule.
- Server: `ServerExtension.automationStep` (`{ schema, incomplete? }`) and `runAutomationAction(step, ctx)` with
  an `IntegrationStep`, called from `server/automations.ts`. A step needs both: an extension with `automationStep`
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
- Per use, not once: a tool's callback closes over the helpers it was registered with, and those carry who is
  calling. So tools are captured where they are used, with that use's helpers: per MCP request (`buildMcpServer`
  registers Doop's tools, then each capture on the request's server, `doopServer` building the first part), per
  Doop Agent run (on its first tool call or listing, kept on its `RunState`), and at boot with `LISTING_HELPERS`,
  whose tools are never called. Capturing once for every use would need helpers that look the caller up as a tool
  runs, and a registration that reads `helpers.ownerId` once (Storybook destructures it) would then act for nobody
  without a sound. Registering is cheap, and MCP registers every tool per request anyway.
- At runtime (`integrationTools(helpers, taken)`) an extension whose registration throws is left out, and so is a
  tool named like one before it (Doop's, then the extensions' before it) or whose input schema a run cannot be
  shown; each is logged once (`[integrations] …`) and the request or run goes on rather than failing.
- Rules (`toolProblems`), the ones Doop's own tools are held to (`tests/mcp-tools.test.ts`): a name of 1 to 64
  letters, digits, `_` or `-` (what MCP and every model API a run uses accept), registered once, taken by no Doop tool
  on either surface and by no extension before it; a `title`; `readOnlyHint`, `destructiveHint` and `openWorldHint`
  each set to a boolean, never read-only and destructive at once; an `inputSchema` that is a shape or an object
  schema of Doop's zod (`doop.zod`), or none (`parametersOf`), since a run is shown it converted from that zod.
- Packages are checked as they load (step 4 of Server loading, `packageToolRefusal` against `toolOwners`): captured
  with `LISTING_HELPERS`, a package is refused when its registration throws (`registerMcpTools failed: <why>`) or a
  tool breaks a rule (`its MCP tools are refused: <every problem>`), with the reason in `packages` and the
  `[integrations] <id> not loaded` log. Built-ins are not refused at runtime; a test holds each to the same rules
  against Doop's tools and the other built-ins'.
- MCP: `buildMcpServer` registers each capture on the request's server through `loadToolTargets`, as before (the
  canvases a call names loaded and held, one operation per call). Its helpers are the request's: the account, the
  agent of that name, `canvasFor` by the account's role, feedback claimed into a result, the set_status nudge.
  `get_guide` carries every extension's `mcpGuideLines`.
- Doop Agent (`runIntegrationTools`): each tool joins the run's tools after Doop's (`runTools`). The model is shown
  its description (else its title) and its zod input as JSON Schema through `jsonSchemaOf`, the conversion it is
  shown Doop's tools with (`server/agentToolShapes.ts`), less the MCP call context: no `agent_name`, and
  `canvas_id`, where the tool has one, optional and worded as the run's own canvas when left out. A call gets that
  context back (the role's name; the run's canvas when it names none) and is checked against the tool's own zod by
  `checkedCall` (`resident.ts`'s check: null for an optional parameter counts as not given), refused with what is
  wrong before the callback runs. It runs in the run's operation like every resident tool call (a throw undoes what
  it wrote and answers its message), with another canvas it names held for the call when the reader can view it.
  The callback is called as MCP calls it (`(args, extra)`, or `(extra)` for a tool with no input), `extra` a stand-in
  whose `sendRequest` refuses. Its `McpToolResult` becomes the run's tool result: text, PNG, JPEG, GIF and WebP
  images in order, a line in place of anything else, the structured content as JSON when there is nothing else, and
  `isError` as the result's error.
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
- Checked work (`server/changeChecks.ts`): a frame on the run's canvas whose version (`updatedAt`) a call moved, or
  that it created, is noted as the run's change, so the run looks at it before it finishes as it does after its own
  writes, and the result says what is left. An element-id stamp moves a version too and so asks for a look; another
  writer's save during the call is counted the same, which costs a screenshot at most.
- System prompt: a `# Integration tools` block after the workspace library's names the tools, says how `canvas_id`
  reads in a run, and carries the `mcpGuideLines` of every extension that gave the run a tool.
- Every resident path: the API transports (Anthropic, OpenAI, Chat Completions) get `runTools` as `AgentTurnRequest`
  tools; the desktop harness (Claude Code through the local agent relay, `server/localAgent.ts`) and the Gemini cloud
  pilot (`server/geminiCloudMcp.ts`) get them in `LocalHarnessRequest.tools`, which their run-scoped MCP servers list
  (`listedTool`) with the integration tools' titles and annotations (`HarnessTool`). A model API takes no annotations,
  so the API paths carry none. Calls on every path go through `execTool`.
- Tests: `integrationTools.test.ts` (the recorder, the rules), the built-ins' case in `mcp-tools.test.ts`,
  `integrationLoader.server.test.ts` (the fixture's `fixture_note` and `get_fixture_note` over `/mcp` with agent
  keys, and the broken `missing-annotation`, `doop-tool-name`, `taken-tool-name` and `registers-prompt` packages),
  `residentIntegrationTools.test.ts` (the fixture on a PGlite of its own, Linear's, a frame-writing tool; the API and
  harness paths) and `agentToolParity.test.ts` (an integration's tools on both surfaces, its resident `canvas_id`
  the one difference).

## Integrations page

`src/pages/Integrations.tsx` lists, below the connections, every package the server found (`packages` in
`GET /api/integrations`), by name and version, with why one did not load on the server or in this browser
(`integrationsNotLoaded()`). A package's `SettingsCard` shows among the connections; every card, the built-ins'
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
  `ClientIntegration` and the manifest. It is packed by `scripts/pack-integration-api.mjs` and published on an
  `integration-api-v*` tag by a workflow shaped like `publish-cli.yml`. Its major version is the `apiVersion`.
- A starter template, in its own repo, depends on it and builds a package folder: the client bundle with the four
  imports left out, the server bundle, drizzle-kit for migrations.

## Not in scope

Installing from the UI, loading a change without a restart, switching a package per workspace, running untrusted
code.
