# @doop-design/integration-api

Types for writing a [Doop](https://doop.design) integration package: a folder the operator of a self-hosted Doop
mounts into its integrations directory, whose code runs in Doop's server and in its editor with the access Doop's
built-in integrations (Linear, Slack, Storybook) have.

This package holds declarations only. Nothing is imported from it at run time: the editor page's import map resolves
`@doop-design/integration-api` to the editor's own module, so a package's client code uses Doop's React, canvas and UI
primitives rather than copies, and the server hands a package everything it gets from Doop as one argument.

```bash
npm install --save-dev @doop-design/integration-api react @types/react
```

Its version is the version of Doop whose APIs it describes: the types of Doop 0.17.0 are `@doop-design/integration-api`
0.17.0. A package's manifest names that version as its `apiVersion`, the Doop it was built for, and a Doop server
loads it when the server is that Doop or a later one of its line, as a caret range (`^0.17.0`) reads it: while Doop
is 0.x, the same minor (a breaking change bumps the minor); from 1.0, the same major. Anything else is refused, and
the Integrations page says why, naming both versions. So install the types of the oldest Doop your package must run
on, and write their version into the manifest as you build, so the two never differ:

```bash
node -p "require('@doop-design/integration-api/package.json').version"
```

| Import                                              | What it is                                                                  |
| --------------------------------------------------- | --------------------------------------------------------------------------- |
| `@doop-design/integration-api`                      | the client API: `ClientIntegration`, the open canvas, UI primitives, edits  |
| `@doop-design/integration-api/server`               | `IntegrationServerApi`, `ServerExtension`, `IntegrationFactory` (server.js) |
| `@doop-design/integration-api/manifest`             | `IntegrationManifest`, the shape of manifest.json                           |
| `@doop-design/integration-api/manifest.schema.json` | the JSON Schema of manifest.json, for editors                               |

## A package

```
my-thing/
  manifest.json
  server.js       optional: an ES module for Node 26, its dependencies bundled
  client.js       optional: an ES module for the browser, its dependencies bundled but four
  client.css      optional: loaded with the editor page
  migrations/     optional: drizzle-kit output (SQL files and meta/_journal.json)
```

The operator puts the folder in Doop's integrations directory (`DOOP_INTEGRATIONS_DIR`, `/app/integrations` in the
Docker image) and restarts Doop. Installing, updating and removing a package is a change to that directory and a
restart. Putting back a version older than one that ran on the database (its `migrations/` lacks one the
database ran) is refused, since its code would not match its tables.

```json
{
  "$schema": "./node_modules/@doop-design/integration-api/manifest.schema.json",
  "id": "my-thing",
  "name": "My Thing",
  "version": "0.1.0",
  "apiVersion": "0.17.0",
  "server": "server.js",
  "client": "client.js",
  "css": "client.css",
  "migrations": "migrations"
}
```

- `id`: lowercase letters, digits and single dashes, starting with a letter and not ending with a dash, at most 40
  characters, and unique on the instance. It is the package's URL segment (`/api/integrations/<id>/…`,
  `/api/canvases/:id/<id>/…`, `/webhooks/<id>`), its key in the Integrations status, the `type` of its automation
  step, and its tables are named `<id>__…`: the dashes as underscores, then two underscores (`my_thing__tickets`). A
  package whose migrations make or drop a table outside that prefix is not loaded, and nothing of its migrations is
  kept. So these ids are Doop's and a package may not take one:
  - the built-in integrations: `linear`, `slack`, `storybook`, and `meta`;
  - `packages`, the Integrations status's list of packages;
  - `agent` and `pull`, the core's own automation step types;
  - every first segment of Doop's own routes below `/api/canvases/:id/`: `actor`, `agents`, `assets`, `cards`,
    `claim`, `comments`, `component-libraries`, `components`, `duplicate`, `fonts`, `frames`, `github`,
    `guidelines`, `guides`, `import`, `library`, `members`, `pages`, `people`, `proposals`, `publish`,
    `references`, `skills`, `stack`, `sync-flow`, `sync-keys`, `thumbnail`, `token-themes`, `tokens`, `workspace`
    (a later Doop can add to these).

  `$schema` is for editors; Doop ignores it.

- Settings come from the environment: `DOOP_INTEGRATION_<ID>__<NAME>` (the id upper-cased, dashes as underscores,
  then two underscores before the name) arrives as `doop.config.<NAME>`: `DOOP_INTEGRATION_MY_THING__API_KEY` is
  `doop.config.API_KEY` for `my-thing`.

## server.js

It is imported at boot before the package's migrations run (a package whose server.js cannot be imported, or whose
client files cannot be read, never migrates), and its default export is called after them, with the server API:

```ts
import type { IntegrationFactory } from '@doop-design/integration-api/server'
import { tables } from './tables'

const factory: IntegrationFactory = (doop) => {
  const { tickets } = tables(doop.drizzle.pgCore)
  return {
    id: 'my-thing',
    connectRouter: () => {
      const router = doop.express.Router()
      router.get('/tickets', async (_req, res) => {
        res.json(await doop.db.select().from(tickets))
      })
      return router
    },
  }
}

export default factory
```

Node has no import map, and a mounted folder cannot resolve Doop's modules, so everything a package uses from Doop
comes through `doop`: Express, zod (zod 4) and drizzle (use these rather than copies of your own, so your routers and
tables are Doop's), the database, canvases and frames, writes, the room, renders and canvas events. Import this package with
`import type` only, and bundle every other dependency into server.js.

Doop runs one process per database, and a package can rely on it: what it keeps in memory (a cache `compose` reads,
a queue, a worker's timer) is the only copy, `doop.broadcast` reaches every room, and `doop.getCanvas` is the canvas
as Doop holds it. Doop never runs two processes on one database except for the moment a deploy overlaps the old one
with the new, when each package's migrations run under an advisory lock so the second waits for the first.

If the package is not loaded for a while (its folder removed, or refused at a boot), the accounts and canvases
deleted meanwhile are kept for it, and its `onUserDeleted` and `onCanvasDeleted` are called with each, in order,
when it loads again, before Doop serves anything. By then the account or canvas is gone, so delete by the id you
are given. One that fails is called again at the next boot.

`webhookRouter`, `connectRouter` and `canvasRouter` answer an Express router built with `doop.express.Router()`, not
a promise of one: a router hook written `async` refuses the package as it loads, and one that answers anything but a
router is not mounted (its routes answer 404). `canvasRouter` is mounted at `/api/canvases/:id/<id>`, and Express
hands a router the parameters of its own path alone: build it with `doop.express.Router({ mergeParams: true })` to
read the canvas id as `req.params.id`, which a router built without it sees as undefined.

```ts
canvasRouter: ({ requireCanvas }) => {
  const router = doop.express.Router({ mergeParams: true })
  router.get('/state', (req, res) => {
    const canvas = requireCanvas(req, res, req.params.id, 'view')
    if (canvas) res.json({ name: canvas.name })
  })
  return router
},
```

What a package's `initData` answers for a person joining a canvas's room comes in their `init`; a `doop.broadcast` to
that canvas while they join is sent to them right after it, so `onRoomMessage` may hear of a change `onRoomData`
already had. Apply a message to the data you hold rather than assume it is news.

Writes through `doop` (`runCanvasWrite`, `ensureElementId`, `ensureElementIds`) inside a request are part of its
write boundary, undone with it. Outside one (a worker, a timer) each is its own operation. Wrap writes that belong
together in `doop.operation(name, async () => { … })`: they all land when it resolves, and none when it throws.

`doop.getCanvas`, `doop.getFrame` and `doop.loadFrame` answer Doop's own canvas and frame, a live view that changes as
the canvas does. They are typed read-only all the way down: never change them; write through `doop.runCanvasWrite`.
In an `htmlFreeCanvasRoutes` handler (which skips loading the whole canvas up front), wrap reads or writes to specific
frames in `doop.withFrames(canvasId, frameIds, async () => { … })` to load and hold only those frames' pages and the
canvas's component mains for the duration of the work.

`onFramesCopied` and `onElementsCopied` tell a package where copied or moved frames and stamped elements came from
(`duplicate`, `paste` or `move` for elements). Both are notices queued after the destination frame is stored and
strictly before `onFrameWritten` tells of that write, so rows the package copies or moves are in place before
`onFrameWritten` runs.

`doop.db` is for the package's own tables. Doop's tables are not part of the API: a package reads Doop's data through
the functions on `doop`.

### MCP tools

`registerMcpTools(server, helpers)` gives MCP agents and the Doop Agent the same tools. `server` is an
`IntegrationToolRegistry`: `registerTool(name, config, callback)` and nothing else, its schemas `doop.zod` shapes or
object schemas, and the callback typed from them, `(args, extra)` or, with no `inputSchema`, `(extra)`. Each tool's
name starts with the package's id and an underscore (`my-thing_list_tickets`), so no two packages' tools share a name. A tool has a
`title`, sets `readOnlyHint`, `destructiveHint` and `openWorldHint`, and takes its `inputSchema` as a shape or an
object schema of `doop.zod`, and an `outputSchema`, if it answers `structuredContent`, of the same kind. A package
whose tool breaks a rule is refused as it loads, and a tool registered only for some callers that breaks one is left
out when it is offered. Should Doop itself take one of its names one day, that tool alone is left out and the package
loads without it.

A call has 60 seconds to answer (the operator's `DOOP_INTEGRATIONS_TOOL_MS`), and is stopped sooner when the agent
cancels it or its Doop Agent task is stopped. A call stopped is answered as failed and what it changed on the canvas
is undone; the `signal` of the `extra` your callback is handed aborts then, so pass it to your own requests and stop.

A tool with an `outputSchema` answers `structuredContent` matching it. Doop checks that before the call's writes are
committed: an answer that does not match is the call's failure, and what it changed on the canvas through `doop` is
undone. Rows the package writes to its own tables through `doop.db` are its own and stay, so shape the answer before
writing them.

## client.js

Its default export is the `ClientIntegration`: a card on the Integrations page, and the editor's slots (commands,
menus, panel sections, Layers badges and tabs, controls in the bar):

```tsx
import {
  ContextMenuItem,
  useCanEdit,
  useCanvasSelection,
  type ClientIntegration,
  type ElementMenuProps,
} from '@doop-design/integration-api'

function LinkTicket({ frame, elementId }: ElementMenuProps) {
  const picked = useCanvasSelection().elements.length
  const canEdit = useCanEdit()
  return (
    <ContextMenuItem disabled={!canEdit} onSelect={() => linkTicket(frame.id, elementId, picked)}>
      Link to a ticket
    </ContextMenuItem>
  )
}

const integration: ClientIntegration = { id: 'my-thing', name: () => 'My Thing', elementMenu: LinkTicket }

export default integration
```

The client API is the running editor's own: the open canvas, its UI primitives, edits that record undo as the editor's
do, element ids and links, the package's room data, the toast, the language and theme in use, and `integrationFetch`
for the package's own routes. The editor's store is not part of it. A package reads the canvas through hooks, which
re-render when their answer changes, and getters of the same answers for code outside React:

| Hook                    | Getter                 | Answers                                                                          |
| ----------------------- | ---------------------- | -------------------------------------------------------------------------------- |
| `useOpenCanvas()`       | `getOpenCanvas()`      | the open canvas, `{ id, name }`, or null                                         |
| `usePages()`            | `getPages()`           | its pages, in order                                                              |
| `useCurrentPageId()`    | `getCurrentPageId()`   | the page in view                                                                 |
| `useFrames(pageId?)`    | `getFrames(pageId?)`   | its frames (`FrameInfo`, everything but the HTML), on a page or on all           |
| `useFrame(frameId)`     | `getFrame(frameId)`    | one frame, or null                                                               |
| `useFrameHtmlReady(id)` | `frameHtmlReady(id)`   | whether the frame's HTML is here: it loads per page                              |
|                         | `getFrameHtml(id)`     | the frame's saved HTML, null until its page has loaded                           |
|                         | `loadFramePages(ids)`  | reads the pages those frames are on, resolving once their HTML is here           |
| `useCanvasSelection()`  | `getCanvasSelection()` | the selected frames, and the picked element (`frameId`, `selector`, `elementId`) |
| `useCanEdit()`          | `canEdit()`            | whether the person may change the canvas (not on view or comment links)          |

`openLayersTab(id, tabId)` opens the package's Layers tab. A change to the package's own data that the person should
be able to undo is filed with `beginIntegrationEdit()`, called before the write; what it answers files the step once
the write has landed, in the history of the canvas the change began on and nowhere else. A `SettingsCard` drawn as
the built-ins draw theirs composes `IntegrationCard` and `DisconnectButton`.

Leave four imports out of the client bundle: `react`, `react/jsx-runtime`, `react-dom` and
`@doop-design/integration-api`. The page's import map resolves them to Doop's own. client.css can use Doop's design
tokens (`var(--brand)`, `var(--ink)`, …); Tailwind classes Doop's own build does not use do not exist.

## Building

Type-check with a tsconfig like this one (`"moduleResolution": "bundler"` with `"module": "esnext"` works too):

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "jsx": "react-jsx",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true
  }
}
```

`skipLibCheck` is for drizzle-orm: its column types import every SQL dialect it supports, one of them needing a
driver (`mysql2`) a package does not install, and some of its declarations do not check under every TypeScript. A
package's tables are made of drizzle's `pg-core`, so there is nothing narrower to hand over. The declarations of this
package are checked as they are published.

Then bundle each side, for example with esbuild:

```bash
esbuild src/client.tsx --bundle --format=esm --jsx=automatic --outfile=my-thing/client.js \
  --external:react --external:react/jsx-runtime --external:react-dom --external:@doop-design/integration-api
esbuild src/server.ts --bundle --format=esm --platform=node --target=node26 --outfile=my-thing/server.js
```

Tables are written once, as a function of drizzle's `pg-core`, so that server.js builds them with Doop's drizzle and
drizzle-kit (`drizzle-kit generate --dialect postgresql --out my-thing/migrations`) reads them from your own:

```ts
// src/tables.ts
import type * as PgCore from 'drizzle-orm/pg-core'

export const tables = ({ pgTable, text }: typeof PgCore) => ({
  tickets: pgTable('my_thing__tickets', { id: text('id').primaryKey(), title: text('title').notNull() }),
})

// drizzle-schema.ts, drizzle-kit's `schema`
import * as pgCore from 'drizzle-orm/pg-core'
import { tables } from './src/tables'

export const { tickets } = tables(pgCore)
```
