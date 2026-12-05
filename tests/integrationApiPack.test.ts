import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { API, type Diagnostic } from 'typescript/unstable/sync'
import { afterAll, beforeAll, expect, it } from 'vitest'
import doopPackage from '../package.json' with { type: 'json' }

/* scripts/pack-integration-api.mjs packs @doop-design/integration-api into a project of its own
   outside the repository, beside only the packages its manifest names (linked from Doop's
   node_modules), and a small integration package, as an author would write one, type-checks
   against what was packed. */

const script = fileURLToPath(new URL('../scripts/pack-integration-api.mjs', import.meta.url))
const doopModules = fileURLToPath(new URL('../node_modules/', import.meta.url))

let project: string
let packed: string

beforeAll(() => {
  project = mkdtempSync(path.join(tmpdir(), 'doop-integration-api-'))
  packed = path.join(project, 'node_modules', '@doop-design', 'integration-api')
  execFileSync(process.execPath, [script, packed], { stdio: 'pipe' })
  const { dependencies = {}, peerDependencies = {} } = JSON.parse(
    readFileSync(path.join(packed, 'package.json'), 'utf8'),
  ) as { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> }
  for (const name of Object.keys({ ...dependencies, ...peerDependencies })) {
    const link = path.join(project, 'node_modules', name)
    mkdirSync(path.dirname(link), { recursive: true })
    symlinkSync(path.join(doopModules, name), link, 'dir')
  }
  writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'sample', type: 'module' }))
}, 120_000)

afterAll(() => {
  rmSync(project, { recursive: true, force: true })
})

/** A diagnostic's message, each chained message on a line of its own below, indented by its depth. */
function messageOf(diagnostic: Diagnostic, depth = 0): string {
  return [
    `${'  '.repeat(depth)}${diagnostic.text}`,
    ...(diagnostic.messageChain ?? []).map((chained) => messageOf(chained, depth + 1)),
  ].join('\n')
}

/** What `tsc` reports type-checking these files in the sample project, under the tsconfig
 *  integration-api/README.md gives (either resolution it names, and `skipLibCheck` as it says,
 *  unless `skipLibCheck: false` asks what the libraries' own declarations make of it), about
 *  every file the program reads, as `file(line): message`: TypeScript's API
 *  (`typescript/unstable/sync`) over a tsconfig of the sample. */
function typeCheck(
  files: Record<string, string>,
  {
    moduleResolution = 'nodenext',
    skipLibCheck = true,
  }: { moduleResolution?: 'nodenext' | 'bundler'; skipLibCheck?: boolean } = {},
): string[] {
  const roots = Object.entries(files).map(([name, text]) => {
    const file = path.join(project, 'src', name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
    return file
  })
  const config = path.join(project, 'tsconfig.json')
  writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        module: moduleResolution === 'bundler' ? 'esnext' : 'nodenext',
        moduleResolution,
        jsx: 'react-jsx',
        lib: ['es2022', 'dom', 'dom.iterable'],
        strict: true,
        noEmit: true,
        skipLibCheck,
      },
      files: roots,
    }),
  )
  const api = new API({ cwd: project })
  try {
    const sample = api.updateSnapshot({ openProjects: [config] }).getProject(config)
    if (!sample) throw new Error('TypeScript opened no program over the sample')
    const { program } = sample
    const checked = program.getSourceFileNames()
    return [
      ...program.getProgramDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...checked.flatMap((file) => [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]),
    ].map((diagnostic) => {
      const message = messageOf(diagnostic)
      if (!diagnostic.fileName) return message
      const line = readFileSync(diagnostic.fileName, 'utf8').slice(0, diagnostic.pos).split('\n').length
      return `${path.relative(project, diagnostic.fileName)}(${line}): ${message}`
    })
  } finally {
    api.close()
  }
}

const server = `import type { ElementRef, ElementsCopied, IntegrationFactory } from '@doop-design/integration-api/server'

const factory: IntegrationFactory = (doop) => {
  const { pgTable, text, integer } = doop.drizzle.pgCore
  const { eq } = doop.drizzle.orm
  const items = pgTable('sample_items', {
    id: text('id').primaryKey(),
    count: integer('count').notNull(),
    token: doop.sealedText('token'),
  })
  const body = doop.zod.object({ count: doop.zod.number().int() })
  return {
    id: 'sample',
    sealedColumns: [{ table: items, key: items.id, columns: [items.token] }],
    connectRouter: ({ respondWithStatus }) => {
      const router = doop.express.Router()
      router.get('/items/:id', async (req, res) => {
        const rows = await doop.db.select().from(items).where(eq(items.id, req.params.id))
        const count: number | undefined = rows[0]?.count
        res.json({ count })
      })
      router.post('/items/:id', async (req, res) => {
        const { count } = body.parse(req.body)
        await doop.db.update(items).set({ count }).where(eq(items.id, req.params.id))
        await respondWithStatus(req, res)
      })
      return router
    },
    onFrameWritten: (change) => {
      if ('deleted' in change) return
      doop.broadcast(change.canvasId, { frameId: change.frame.id })
    },
    onElementsCopied: async (copied: ElementsCopied) => {
      const first: ElementRef | undefined = copied.elements[0]?.to
      if (!first) return
      await doop.withFrames(first.canvasId, [first.frameId], async () => {
        doop.broadcast(first.canvasId, { reason: copied.reason, elementId: first.elementId })
      })
    },
    registerMcpTools: (server, helpers) => {
      server.registerTool(
        'sample_count',
        {
          title: 'Count an item',
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: { id: doop.zod.string() },
          outputSchema: { count: doop.zod.number() },
        },
        async ({ id }, extra) => {
          const rows = await doop.db.select().from(items).where(eq(items.id, id))
          extra.signal.throwIfAborted()
          const count = rows[0]?.count ?? 0
          return { ...helpers.text({ count }), structuredContent: { count } }
        },
      )
      server.registerTool(
        'sample_ping',
        { title: 'Ping', annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
        (extra) => helpers.text(String(extra.requestId)),
      )
    },
  }
}

export default factory
`

const client = `import {
  Button,
  canvasIntegrationFetchResponse,
  composesHeaders,
  ContextMenuItem,
  measureOverflow,
  onFrameShown,
  beginIntegrationEdit,
  useCanvasSelection, useCurrentPageId, useFrames, loadFramePages, IntegrationCard, DisconnectButton,
  type ClientIntegration,
  type ElementMenuProps,
  type ElementSectionProps,
  type IntegrationText,
} from '@doop-design/integration-api'

function LinkTicket({ frame, elementId }: ElementMenuProps) {
  const selected = useCanvasSelection().frameIds.length
  return (
    <ContextMenuItem onSelect={() => console.log(frame.id, elementId, selected)}>
      Link to a ticket
    </ContextMenuItem>
  )
}

function Bar({ canvasId }: { canvasId: string }) {
  return (
    <Button size="bar" onClick={() => console.log(canvasId)}>
      Tickets
    </Button>
  )
}

let ticket = ''

function Ticket({ frame, elementId }: ElementSectionProps) {
  function typed(next: string) {
    const before = ticket
    ticket = next
    beginIntegrationEdit()({
      label: 'Type the ticket',
      coalesce: { integration: 'sample', key: frame.id },
      undo: () => void (ticket = before),
      redo: () => void (ticket = next),
    })
  }
  function watch() {
    return onFrameShown(frame.id, () => void measureOverflow(frame.id, elementId ? [elementId] : []))
  }
  return <Button onClick={() => (typed(ticket + '1'), watch())}>Ticket</Button>
}

function Tickets({ canvasId }: { canvasId: string }) {
  const frames = useFrames(useCurrentPageId() ?? undefined)
  async function download() {
    await loadFramePages(frames.map((frame) => frame.id))
    const res: Response = await canvasIntegrationFetchResponse(canvasId, 'sample', 'export', {
      headers: { Accept: 'text/csv' },
    })
    const file: Blob = await res.blob()
    console.log(file.size, composesHeaders())
  }
  return <Button onClick={() => void download()}>Export</Button>
}

const tabLabel: IntegrationText = (t) => t('common.close') + ' tickets'

function Card({ busy, requestDisconnect }: { busy: boolean; requestDisconnect(): void }) {
  return (
    <IntegrationCard
      tile={<span />}
      name="Sample"
      detail="Tickets on your layers"
      connected
      footnote=""
      actions={<DisconnectButton disabled={busy} onClick={requestDisconnect} />}
    />
  )
}

const integration: ClientIntegration = {
  id: 'sample',
  name: () => 'Sample',
  elementMenu: LinkTicket,
  topBar: Bar,
  elementSection: Ticket,
  layersTab: { id: 'tickets', label: tabLabel, icon: <span />, Panel: Tickets },
  SettingsCard: Card,
}

export default integration
`

const manifest = `import type { IntegrationManifest } from '@doop-design/integration-api/manifest'

export const manifest: IntegrationManifest = {
  id: 'sample',
  name: 'Sample',
  version: '0.1.0',
  apiVersion: '${doopPackage.version}',
  server: 'server.js',
  client: 'client.js',
}
`

it('packs declarations a package type-checks against, libraries and all, with either resolution the README names', () => {
  const sample = { 'server.ts': server, 'client.tsx': client, 'manifest.ts': manifest }
  expect(typeCheck(sample)).toEqual([])
  expect(typeCheck(sample, { moduleResolution: 'bundler' })).toEqual([])
})

/* Why the README asks for skipLibCheck: drizzle-orm's column types (column-builder.d.ts) import every SQL dialect it
   has, one of whose drivers (mysql2) a package does not install, and some of its declarations, pg-core's among them,
   do not check under TypeScript 7. Nothing narrower than pg-core can be handed over, since tables are made of it.
   Everything else a package reads, the packed declarations above all, checks clean. */
it('needs skipLibCheck for drizzle-orm’s own declarations alone', () => {
  const found = typeCheck(
    { 'server.ts': server, 'client.tsx': client, 'manifest.ts': manifest },
    { skipLibCheck: false },
  )
  const drizzle = `node_modules${path.sep}drizzle-orm${path.sep}`
  expect(found.filter((line) => !line.includes(drizzle))).toEqual([])
  expect(found.length).toBeGreaterThan(0)
})

/* what the recorder refuses as a package loads (server/integrationTools.ts), refused by the types first */
const wrongTools = `import type { IntegrationFactory } from '@doop-design/integration-api/server'

const factory: IntegrationFactory = (doop) => ({
  id: 'sample',
  registerMcpTools: (server, helpers) => {
    server.tool('sample_old', () => helpers.text('old'))
    server.registerPrompt('sample_prompt', {}, () => ({ messages: [] }))
    server.registerTool(
      'sample_described',
      {
        title: 'Described in JSON Schema',
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        inputSchema: { id: doop.zod.string() },
        outputSchema: { type: 'object', properties: { count: { type: 'number' } } },
      },
      () => helpers.text('described'),
    )
    server.registerTool('sample_unhinted', { title: 'Unhinted', annotations: { readOnlyHint: true } }, () =>
      helpers.text('unhinted'),
    )
  },
})

export default factory
`

it('catches a package that registers its MCP tools other than as the recorder takes them', () => {
  const found = typeCheck({ 'tools.ts': wrongTools })
  expect(found).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^src\/tools\.ts\(6\): Property 'tool' does not exist on type 'IntegrationToolRegistry'/),
      expect.stringMatching(
        /^src\/tools\.ts\(7\): Property 'registerPrompt' does not exist on type 'IntegrationToolRegistry'/,
      ),
      /* the JSON Schema given as an outputSchema */
      expect.stringMatching(/^src\/tools\.ts\(14\): No overload matches this call/),
      /* the hints left unset */
      expect.stringMatching(/^src\/tools\.ts\(18\): No overload matches this call/),
    ]),
  )
  /* and nothing about the registrations a package gets right */
  expect(found.filter((line) => !/^src\/tools\.ts\((6|7|13|14|18)\)/.test(line))).toEqual([])
})

it('catches a package that gets the API wrong', () => {
  const wrong = {
    'server.ts': server
      .replace("id: 'sample'", 'id: 7')
      .replace('const count: number | undefined', 'const count: string | undefined')
      .replace('res.json({ count })', 'res.json({ count, canvases: await doop.db.query.canvases.findMany() })'),
    'client.tsx': client
      .replace('frameIds.length', 'frameIds.size')
      .replace('size="bar"', 'size="huge"')
      .replace("coalesce: { integration: 'sample', key: frame.id }", 'coalesce: frame.id')
      .replace('elementId ? [elementId] : []', '[elementId]'),
    'manifest.ts': manifest.replace(`apiVersion: '${doopPackage.version}'`, 'apiVersion: 1'),
  }
  expect(typeCheck(wrong)).toEqual([
    expect.stringMatching(/^src\/server\.ts\(3\): .*Types of property 'id' are incompatible/s),
    expect.stringMatching(/^src\/server\.ts\(19\): Type 'number' is not assignable to type 'string'/),
    expect.stringMatching(/^src\/server\.ts\(20\): Property 'canvases' does not exist on type 'DrizzleTypeError/),
    expect.stringMatching(/^src\/client\.tsx\(17\): Property 'size' does not exist on type 'readonly string\[\]'/),
    expect.stringMatching(/^src\/client\.tsx\(27\): Type '"huge"' is not assignable to type/),
    expect.stringMatching(
      /^src\/client\.tsx\(41\): Type 'string' is not assignable to type '\{ integration: string; key: string; \}'/,
    ),
    expect.stringMatching(/^src\/client\.tsx\(47\): Type 'string \| undefined' is not assignable to type 'string'/),
    expect.stringMatching(/^src\/manifest\.ts\(7\): Type 'number' is not assignable to type 'string'/),
  ])
})

it('publishes the types at Doop’s own version, and a JSON Schema for manifest.json', () => {
  const published = JSON.parse(readFileSync(path.join(packed, 'package.json'), 'utf8')) as {
    version: string
    exports: Record<string, unknown>
  }
  expect(published.version).toBe(doopPackage.version)
  expect(Object.keys(published.exports)).toEqual(
    expect.arrayContaining(['.', './server', './manifest', './manifest.schema.json']),
  )
  const schema = JSON.parse(readFileSync(path.join(packed, 'manifest.schema.json'), 'utf8')) as {
    required: string[]
    properties: Record<string, { pattern?: string; examples?: unknown[] }>
    additionalProperties?: boolean
  }
  expect(schema.required).toEqual(['id', 'name', 'version', 'apiVersion'])
  expect(schema.properties.id?.pattern).toBe('^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$')
  expect(schema.properties.apiVersion).toMatchObject({ pattern: expect.any(String), examples: [doopPackage.version] })
  expect(Object.keys(schema.properties)).toContain('$schema')
  // a misspelt key is flagged in the editor, since the loader would drop it unread
  expect(schema.additionalProperties).toBe(false)
})

it("declares none of Doop's database tables: the database is handed over without its schema", () => {
  const declarations = readdirSync(packed, { recursive: true, encoding: 'utf8' }).filter((file) =>
    file.endsWith('.d.ts'),
  )
  const tables = declarations.flatMap((file) =>
    [...readFileSync(path.join(packed, file), 'utf8').matchAll(/PgTableWithColumns<\s*\{\s*name: "([^"]+)"/g)].map(
      ([, table]) => `${file}: ${table}`,
    ),
  )
  expect(declarations).toContain('server.d.ts')
  expect(tables).toEqual([])
})
