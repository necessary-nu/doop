import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { SUPPORTED_API_VERSIONS } from '../shared/integrationManifest'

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

/** What a type-check of these files in the sample project reports, about them and about the
 *  packed declarations, as `file(line): message`. */
function typeCheck(files: Record<string, string>): string[] {
  const roots = Object.entries(files).map(([name, text]) => {
    const file = path.join(project, 'src', name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
    return file
  })
  const program = ts.createProgram(roots, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    strict: true,
    noEmit: true,
  })
  const checked = program
    .getSourceFiles()
    .filter(({ fileName }) => roots.includes(fileName) || fileName.startsWith(packed + path.sep))
  return [
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...checked.flatMap((file) => [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]),
  ].map((diagnostic) => {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
    if (!diagnostic.file || diagnostic.start === undefined) return message
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
    return `${path.relative(project, diagnostic.file.fileName)}(${line + 1}): ${message}`
  })
}

const server = `import type { IntegrationFactory } from '@doop-design/integration-api/server'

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
  }
}

export default factory
`

const client = `import {
  Button,
  canvasIntegrationFetchResponse,
  COMPOSES_HEADER,
  ContextMenuItem,
  measureOverflow,
  onFrameShown,
  recordIntegration,
  useStore,
  type ClientIntegration,
  type ElementMenuProps,
  type ElementSectionProps,
  type IntegrationText,
} from '@doop-design/integration-api'

function LinkTicket({ frame, elementId }: ElementMenuProps) {
  const selected = useStore((state) => state.selectedIds.length)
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
    recordIntegration({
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
  async function download() {
    const res: Response = await canvasIntegrationFetchResponse(canvasId, 'sample', 'export', {
      headers: { Accept: 'text/csv' },
    })
    const file: Blob = await res.blob()
    console.log(file.size, COMPOSES_HEADER)
  }
  return <Button onClick={() => void download()}>Export</Button>
}

const tabLabel: IntegrationText = (t) => t('common.close') + ' tickets'

const integration: ClientIntegration = {
  id: 'sample',
  name: 'Sample',
  elementMenu: LinkTicket,
  topBar: Bar,
  elementSection: Ticket,
  layersTab: { id: 'tickets', label: tabLabel, icon: <span />, Panel: Tickets },
}

export default integration
`

const manifest = `import type { IntegrationManifest } from '@doop-design/integration-api/manifest'

export const manifest: IntegrationManifest = {
  id: 'sample',
  name: 'Sample',
  version: '0.1.0',
  apiVersion: 1,
  server: 'server.js',
  client: 'client.js',
}
`

it('packs declarations a package type-checks against', () => {
  expect(typeCheck({ 'server.ts': server, 'client.tsx': client, 'manifest.ts': manifest })).toEqual([])
})

it('catches a package that gets the API wrong', () => {
  const wrong = {
    'server.ts': server
      .replace("id: 'sample'", 'id: 7')
      .replace('const count: number | undefined', 'const count: string | undefined')
      .replace('res.json({ count })', 'res.json({ count, canvases: await doop.db.query.canvases.findMany() })'),
    'client.tsx': client
      .replace('state.selectedIds.length', 'state.selectedIds.size')
      .replace('size="bar"', 'size="huge"')
      .replace("coalesce: { integration: 'sample', key: frame.id }", 'coalesce: frame.id')
      .replace('elementId ? [elementId] : []', '[elementId]'),
    'manifest.ts': manifest.replace('apiVersion: 1', "apiVersion: '1'"),
  }
  expect(typeCheck(wrong)).toEqual([
    expect.stringMatching(/^src\/server\.ts\(3\): .*Types of property 'id' are incompatible/s),
    expect.stringMatching(/^src\/server\.ts\(19\): Type 'number' is not assignable to type 'string'/),
    expect.stringMatching(/^src\/server\.ts\(20\): Property 'canvases' does not exist on type 'DrizzleTypeError/),
    expect.stringMatching(/^src\/client\.tsx\(17\): Property 'size' does not exist on type 'string\[\]'/),
    expect.stringMatching(/^src\/client\.tsx\(27\): Type '"huge"' is not assignable to type/),
    expect.stringMatching(
      /^src\/client\.tsx\(41\): Type 'string' is not assignable to type '\{ integration: string; key: string; \}'/,
    ),
    expect.stringMatching(/^src\/client\.tsx\(47\): Type 'string \| undefined' is not assignable to type 'string'/),
    expect.stringMatching(/^src\/manifest\.ts\(7\): Type 'string' is not assignable to type 'number'/),
  ])
})

it('publishes a manifest whose major version is the apiVersion, and a JSON Schema for manifest.json', () => {
  const published = JSON.parse(readFileSync(path.join(packed, 'package.json'), 'utf8')) as {
    version: string
    exports: Record<string, unknown>
  }
  expect(published.version.split('.')[0]).toBe(String(Math.max(...SUPPORTED_API_VERSIONS)))
  expect(Object.keys(published.exports)).toEqual(
    expect.arrayContaining(['.', './server', './manifest', './manifest.schema.json']),
  )
  const schema = JSON.parse(readFileSync(path.join(packed, 'manifest.schema.json'), 'utf8')) as {
    required: string[]
    properties: Record<string, { pattern?: string; const?: number }>
  }
  expect(schema.required).toEqual(['id', 'name', 'version', 'apiVersion'])
  expect(schema.properties.id?.pattern).toBe('^[a-z][a-z0-9-]*$')
  expect(schema.properties.apiVersion?.const).toBe(Math.max(...SUPPORTED_API_VERSIONS))
  expect(Object.keys(schema.properties)).toContain('$schema')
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
