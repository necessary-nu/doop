# @doop-design/integration-api

Types for writing a [Doop](https://doop.design) integration package: a folder the operator of a self-hosted Doop
mounts into its integrations directory, whose code runs in Doop's server and in its editor with the access Doop's
built-in integrations (Linear, Slack, Storybook) have.

This package holds declarations only. Nothing is imported from it at run time: the editor page's import map resolves
`@doop-design/integration-api` to the editor's own module, so a package's client code uses Doop's React, store and UI
primitives rather than copies, and the server hands a package everything it gets from Doop as one argument.

```bash
npm install --save-dev @doop-design/integration-api react @types/react
```

Its major version is the `apiVersion` the types describe: build against 1.x and write `"apiVersion": 1` in the
manifest. A Doop server refuses a package whose `apiVersion` it does not support.

| Import                                              | What it is                                                                    |
| --------------------------------------------------- | ----------------------------------------------------------------------------- |
| `@doop-design/integration-api`                      | the client API: `ClientIntegration`, the editor's store, UI primitives, edits |
| `@doop-design/integration-api/server`               | `IntegrationServerApi`, `ServerExtension`, `IntegrationFactory` (server.js)   |
| `@doop-design/integration-api/manifest`             | `IntegrationManifest`, the shape of manifest.json                             |
| `@doop-design/integration-api/manifest.schema.json` | the JSON Schema of manifest.json, for editors                                 |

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
restart.

```json
{
  "$schema": "./node_modules/@doop-design/integration-api/manifest.schema.json",
  "id": "my-thing",
  "name": "My Thing",
  "version": "0.1.0",
  "apiVersion": 1,
  "server": "server.js",
  "client": "client.js",
  "css": "client.css",
  "migrations": "migrations"
}
```

- `id`: lowercase letters, digits and dashes, unique on the instance and not a built-in's. It is the package's URL
  segment (`/api/integrations/<id>/…`, `/api/canvases/:id/<id>/…`, `/webhooks/<id>`), and its tables are named
  `<id>_…`, the dashes as underscores. `$schema` is for editors; Doop ignores it.
- Settings come from the environment: `DOOP_INTEGRATION_<ID>_<NAME>` (the id upper-cased, dashes as underscores)
  arrives as `doop.config.<NAME>`.

## server.js

Its default export is called once at boot, after the package's migrations ran, with the server API:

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
comes through `doop`: Express, zod and drizzle (use these rather than copies of your own, so your routers and tables
are Doop's), the database, canvases and frames, writes, the room, renders and canvas events. Import this package with
`import type` only, and bundle every other dependency into server.js.

`doop.db` is for the package's own tables. Doop's tables are not part of the API: a package reads Doop's data through
the functions on `doop`.

## client.js

Its default export is the `ClientIntegration`: a card on the Integrations page, and the editor's slots (commands,
menus, panel sections, Layers badges and tabs, controls in the bar):

```tsx
import { ContextMenuItem, useStore, type ClientIntegration, type ElementMenuProps } from '@doop-design/integration-api'

function LinkTicket({ frame, elementId }: ElementMenuProps) {
  const picked = useStore((state) => state.selectedElements.length)
  return <ContextMenuItem onSelect={() => linkTicket(frame.id, elementId, picked)}>Link to a ticket</ContextMenuItem>
}

const integration: ClientIntegration = { id: 'my-thing', name: 'My Thing', elementMenu: LinkTicket }

export default integration
```

The client API is the running editor's own: its store (the open canvas, its pages and frames, the selection), its UI
primitives, edits that record undo as the editor's do, element ids and links, the package's room data, the toast, the
language and theme in use, and `integrationFetch` for the package's own routes.

Leave four imports out of the client bundle: `react`, `react/jsx-runtime`, `react-dom` and
`@doop-design/integration-api`. The page's import map resolves them to Doop's own. client.css can use Doop's design
tokens (`var(--brand)`, `var(--ink)`, …); Tailwind classes Doop's own build does not use do not exist.

## Building

Type-check with `"strict": true`, `"jsx": "react-jsx"`, `"lib": ["ES2022", "DOM", "DOM.Iterable"]` and
`"moduleResolution": "bundler"` or `"nodenext"`. Then bundle each side, for example with esbuild:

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
  tickets: pgTable('my_thing_tickets', { id: text('id').primaryKey(), title: text('title').notNull() }),
})

// drizzle-schema.ts, drizzle-kit's `schema`
import * as pgCore from 'drizzle-orm/pg-core'
import { tables } from './src/tables'

export const { tickets } = tables(pgCore)
```
