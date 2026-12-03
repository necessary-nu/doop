import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Integration packages loaded by a real server at boot (spec:
 * .context/specs/integration-packages.md, Server loading): the fixture package beside one package
 * for each way loading can fail, in one mounted directory. The fixture's migration runs, its
 * routes answer, its tables are Doop's drizzle's, its client files are served, its MCP tools answer
 * over /mcp; each broken one is skipped with its reason and the server starts all the same.
 */

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'integrations')
const BROKEN = [
  'bad-manifest',
  'doop-tool-name',
  'failing-migration',
  'global-route-pattern',
  'missing-annotation',
  'missing-dependency',
  'refused-listener',
  'registers-prompt',
  'rejecting-status',
  'slow-factory',
  'slow-import',
  'step-without-action',
  'taken-tool-name',
  'throwing-factory',
  'throwing-routers',
  'throwing-worker',
  'unsupported-api',
]
const IMMUTABLE = 'public, max-age=31536000, immutable'

let server: Server
let packagesDir: string
/* where the refused listener would write each canvas event it heard */
let refusedListenerEvents: string
let owner: Client
let stranger: Client
/* an instance admin, who is told in full why a package did not load */
let admin: Client

/** The `v` a file's URL carries: the start of its sha256. */
function versionOf(file: string): string {
  return createHash('sha256')
    .update(readFileSync(path.join(FIXTURES, 'fixture', file)))
    .digest('hex')
    .slice(0, 12)
}

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  cpSync(path.join(FIXTURES, 'fixture'), path.join(packagesDir, 'fixture'), { recursive: true })
  for (const name of BROKEN)
    cpSync(path.join(FIXTURES, 'broken', name), path.join(packagesDir, name), { recursive: true })
  refusedListenerEvents = path.join(packagesDir, 'refused-listener-events.txt')
  server = await startServer({
    DOOP_INTEGRATIONS_DIR: packagesDir,
    ADMIN_EMAILS: 'integrations-admin@test.dev',
    /* the slow packages are refused past it */
    DOOP_INTEGRATIONS_HOOK_MS: '1000',
    DOOP_INTEGRATION_REFUSED_LISTENER_EVENTS: refusedListenerEvents,
    DOOP_INTEGRATION_FIXTURE_GREETING: 'hello from the environment',
    DOOP_INTEGRATION_OTHER_GREETING: 'not the fixture’s',
  })
  owner = await new Client(server).signUp('integrations-owner@test.dev', 'Owner')
  stranger = await new Client(server).signUp('integrations-stranger@test.dev', 'Stranger')
  admin = await new Client(server).signUp('integrations-admin@test.dev', 'Admin')
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe('loading integration packages', () => {
  it('lists every package found, loaded or not, with why not in full for an instance admin', async () => {
    const status = await (await admin.get('/api/integrations')).json()
    expect(status.packages).toEqual([
      { id: 'bad-manifest', loaded: false, reason: expect.stringContaining('id: must be lowercase') },
      {
        id: 'doop-tool-name',
        name: 'Doop tool name',
        version: '1.0.0',
        loaded: false,
        reason:
          "its MCP tools are refused: the tool name delete_frame is already Doop's; the tool name screenshot_frame is already Doop's",
      },
      {
        id: 'failing-migration',
        name: 'Failing migration',
        version: '1.0.0',
        loaded: false,
        reason: expect.stringMatching(/^migrations failed: .*failing_migration_missing/),
      },
      { id: 'fixture', name: 'Fixture', version: '1.0.0', loaded: true },
      {
        id: 'global-route-pattern',
        name: 'Global route pattern',
        version: '1.0.0',
        loaded: false,
        reason:
          'its extension is refused: htmlFreeCanvasRoutes pattern /^\\/state$/g has the g flag; htmlFreeCanvasRoutes pattern /^\\/export$/y has the y flag',
      },
      {
        id: 'missing-annotation',
        name: 'Missing annotation',
        version: '1.0.0',
        loaded: false,
        reason:
          'its MCP tools are refused: the tool half_annotated does not set openWorldHint; the tool untitled has no title',
      },
      {
        id: 'missing-dependency',
        name: 'Missing dependency',
        version: '1.0.0',
        loaded: false,
        reason: expect.stringMatching(/^server\.js could not be imported: .*missing-dependency-of-the-package/),
      },
      {
        id: 'refused-listener',
        name: 'Refused listener',
        version: '1.0.0',
        loaded: false,
        reason: "its MCP tools are refused: the tool name get_canvas is already Doop's",
      },
      {
        id: 'registers-prompt',
        name: 'Registers a prompt',
        version: '1.0.0',
        loaded: false,
        reason:
          "registerMcpTools failed: an integration's tools are registered with registerTool alone, and it used server.registerPrompt",
      },
      { id: 'rejecting-status', name: 'Rejecting status', version: '1.0.0', loaded: true },
      {
        id: 'slow-factory',
        name: 'Slow factory',
        version: '1.0.0',
        loaded: false,
        reason: "server.js's default export took longer than 1000 ms",
      },
      {
        id: 'slow-import',
        name: 'Slow import',
        version: '1.0.0',
        loaded: false,
        reason: 'importing server.js took longer than 1000 ms',
      },
      {
        id: 'step-without-action',
        name: 'Step without action',
        version: '1.0.0',
        loaded: false,
        reason: 'its extension is refused: automationStep has no runAutomationAction to run it',
      },
      {
        id: 'taken-tool-name',
        name: 'Taken tool name',
        version: '1.0.0',
        loaded: false,
        reason:
          "its MCP tools are refused: the tool name get_linear_issue is already the linear integration's; the tool name fixture_note is already the fixture integration's",
      },
      {
        id: 'throwing-factory',
        name: 'Throwing factory',
        version: '1.0.0',
        loaded: false,
        reason: 'server.js failed: the throwing factory refuses to start',
      },
      { id: 'throwing-routers', name: 'Throwing routers', version: '1.0.0', loaded: true },
      { id: 'throwing-worker', name: 'Throwing worker', version: '1.0.0', loaded: true },
      {
        id: 'unsupported-api',
        name: 'Unsupported API',
        version: '1.0.0',
        loaded: false,
        reason: 'apiVersion 99 is not supported (this server supports 1)',
      },
    ])
  })

  it('tells everyone else why without what an error said, which can name the server’s paths or SQL', async () => {
    const full: { id: string; reason?: string }[] = (await (await admin.get('/api/integrations')).json()).packages
    const shown = (await (await owner.get('/api/integrations')).json()).packages
    const short: Record<string, string> = {
      'failing-migration': 'migrations failed',
      'missing-dependency': 'server.js could not be imported',
      'throwing-factory': 'server.js failed',
    }
    expect(shown).toEqual(full.map((listed) => (short[listed.id] ? { ...listed, reason: short[listed.id] } : listed)))
    expect(JSON.stringify(full)).toContain('doop-integrations-')
    expect(JSON.stringify(shown)).not.toContain('doop-integrations-')
  })

  it("mounts the fixture's connect routes under /api/integrations/fixture/, behind the session gate", async () => {
    expect((await owner.get('/api/integrations/fixture/items')).status).toBe(200)
    expect((await new Client(server).get('/api/integrations/fixture/items')).status).toBe(401)
  })

  it("mounts the fixture's canvas routes under /api/canvases/:id/fixture/, with the core's canvas gate", async () => {
    const canvas = await (await owner.post('/api/canvases', { name: 'Fixture canvas' })).json()
    const summary = await owner.get(`/api/canvases/${canvas.id}/fixture/summary`)
    expect(summary.status).toBe(200)
    expect(await summary.json()).toEqual({ id: canvas.id, name: 'Fixture canvas', role: 'edit' })
    expect((await stranger.get(`/api/canvases/${canvas.id}/fixture/summary`)).status).toBe(403)
  })

  it('starts what a factory subscribed to once its package is accepted, and never for a refused one', async () => {
    const canvas = await (await owner.post('/api/canvases', { name: 'Heard' })).json()
    expect((await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'New', html: '<p>new</p>' })).ok).toBe(true)
    const heard = await (await owner.get(`/api/integrations/fixture/heard?canvas=${canvas.id}`)).json()
    expect(heard).toEqual([{ canvasId: canvas.id, type: 'frame.created' }])
    expect(existsSync(refusedListenerEvents)).toBe(false)
  })

  it('never mounts a package that failed to load', async () => {
    for (const id of ['failing-migration', 'unsupported-api']) {
      expect((await owner.get(`/api/integrations/${id}/ping`)).status, id).toBe(404)
    }
  })
})

describe('a loaded package whose hooks fail', () => {
  /* the server got this far: throwing-routers' webhook router, built as the app is put together,
     and throwing-worker's worker, started once the server listens, took nothing down */
  it('answers the Integrations status, with the failed connection status said and the others in it', async () => {
    const res = await owner.get('/api/integrations')
    expect(res.status).toBe(200)
    const status = await res.json()
    expect(status['rejecting-status']).toEqual({ error: 'its connection status could not be read' })
    expect(status.linear).toMatchObject({ connected: false })
    expect(status.packages).toHaveLength(BROKEN.length + 1)
  })

  it('mounts none of the routers it could not build, and every other package’s still answer', async () => {
    const canvas = await (await owner.post('/api/canvases', { name: 'Routers' })).json()
    expect((await fetch(`${server.base}/webhooks/throwing-routers/ping`, { method: 'POST' })).status).toBe(404)
    expect((await owner.get('/api/integrations/throwing-routers/ping')).status).toBe(404)
    expect((await owner.get(`/api/canvases/${canvas.id}/throwing-routers/ping`)).status).toBe(404)
    expect((await owner.get('/api/integrations/fixture/items')).status).toBe(200)
    expect((await owner.get(`/api/canvases/${canvas.id}/fixture/summary`)).status).toBe(200)
  })
})

describe('the server API a package is given', () => {
  it('hands the factory the IntegrationServerApi', async () => {
    expect(await (await owner.get('/api/integrations/fixture/api')).json()).toEqual(
      [
        'broadcast',
        'bumpRender',
        'canvasRole',
        'config',
        'db',
        'drizzle',
        'ensureElementId',
        'ensureElementIds',
        'errors',
        'express',
        'getCanvas',
        'getFrame',
        'loadFrame',
        'onCanvasEvent',
        'restyle',
        'runCanvasWrite',
        'sealedText',
        'zod',
      ].sort(),
    )
  })

  it("gives the package its own DOOP_INTEGRATION_FIXTURE_ variables and no one else's", async () => {
    expect(await (await owner.get('/api/integrations/fixture/config')).json()).toEqual({
      GREETING: 'hello from the environment',
    })
  })

  it('writes and reads a table the package defines with doop.drizzle, through doop.db', async () => {
    expect((await owner.post('/api/integrations/fixture/items', { id: 'b', name: 'Second' })).status).toBe(201)
    expect((await owner.post('/api/integrations/fixture/items', { id: 'a', name: 'First' })).status).toBe(201)
    expect((await owner.post('/api/integrations/fixture/items', { id: 'c' })).status).toBe(400)
    expect(await (await owner.get('/api/integrations/fixture/items')).json()).toEqual([
      { id: 'a', name: 'First' },
      { id: 'b', name: 'Second' },
    ])
  })
})

/** One stateless MCP request, authenticated with an agent key: its JSON-RPC result. */
async function mcp(secret: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  expect(res.status).toBe(200)
  return ((await res.json()) as { result: Record<string, unknown> }).result
}

interface ListedTool {
  name: string
  title?: string
  annotations?: Record<string, boolean>
  inputSchema: { properties?: Record<string, unknown>; required?: string[] }
}

/** A tools/call over /mcp: whether it failed, and its text. */
async function callTool(secret: string, name: string, args: Record<string, unknown>) {
  const result = (await mcp(secret, 'tools/call', { name, arguments: args })) as {
    isError?: boolean
    content: { text?: string }[]
  }
  return { isError: !!result.isError, text: result.content.map((block) => block.text ?? '').join('\n') }
}

describe("a package's MCP tools", () => {
  let ownerKey: string
  let strangerKey: string
  let canvasId: string

  beforeAll(async () => {
    ownerKey = (await (await owner.post('/api/agent-keys', { name: 'owner-agent' })).json()).secret
    strangerKey = (await (await stranger.post('/api/agent-keys', { name: 'stranger-agent' })).json()).secret
    canvasId = (await (await owner.post('/api/canvases', { name: 'Notes' })).json()).id
  })

  it('lists them with their titles and annotations, and none of a refused package', async () => {
    const { tools } = (await mcp(ownerKey, 'tools/list')) as { tools: ListedTool[] }
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    expect(byName.get('fixture_note')).toMatchObject({
      title: 'Leave the fixture note',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { required: ['canvas_id', 'text', 'agent_name'] },
    })
    expect(byName.get('get_fixture_note')).toMatchObject({
      title: 'Read the fixture note',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    })
    for (const name of ['half_annotated', 'untitled']) expect(byName.has(name), name).toBe(false)
    expect(tools.filter((tool) => tool.name === 'delete_frame')).toHaveLength(1)
  })

  it('runs a call as the connected account, under its role on the canvas', async () => {
    const written = await callTool(ownerKey, 'fixture_note', {
      canvas_id: canvasId,
      text: '  Ship it  ',
      agent_name: 'Claude',
    })
    expect(written.isError, written.text).toBe(false)
    expect(JSON.parse(written.text)).toMatchObject({ canvas_id: canvasId, text: 'Ship it', agent: 'Claude' })
    const read = await callTool(ownerKey, 'get_fixture_note', { canvas_id: canvasId })
    expect(JSON.parse(read.text)).toMatchObject({ text: 'Ship it', user_id: JSON.parse(written.text).user_id })

    /* nobody else's agent reaches the canvas, until a view link lets it read */
    for (const [tool, args] of [
      ['get_fixture_note', { canvas_id: canvasId }],
      ['fixture_note', { canvas_id: canvasId, text: 'mine now', agent_name: 'Codex' }],
    ] as const) {
      const refused = await callTool(strangerKey, tool, args)
      expect(refused.isError, tool).toBe(true)
      expect(refused.text, tool).toContain(`no canvas with id ${canvasId}`)
    }
    expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
    const viewed = await callTool(strangerKey, 'get_fixture_note', { canvas_id: canvasId })
    expect(JSON.parse(viewed.text)).toMatchObject({ text: 'Ship it' })
    const refused = await callTool(strangerKey, 'fixture_note', {
      canvas_id: canvasId,
      text: 'mine now',
      agent_name: 'Codex',
    })
    expect(refused).toEqual({ isError: true, text: expect.stringContaining('can only view') })
  })

  it('refuses a call its input schema does not take, before the tool runs', async () => {
    const refused = await callTool(ownerKey, 'fixture_note', { canvas_id: canvasId, text: '', agent_name: 'Claude' })
    expect(refused.isError).toBe(true)
    const read = await callTool(ownerKey, 'get_fixture_note', { canvas_id: canvasId })
    expect(JSON.parse(read.text)).toMatchObject({ text: 'Ship it' })
  })

  it("puts the package's guide lines in get_guide", async () => {
    const guide = await callTool(ownerKey, 'get_guide', { topic: 'doop-instructions' })
    expect(guide.text).toContain('- Fixture: fixture_note leaves a canvas one note')
  })
})

describe("a package's files", () => {
  it('serves the client and stylesheet the manifest names, cached for good under their hash', async () => {
    const client = await fetch(`${server.base}/integrations/fixture/client.js?v=${versionOf('client.js')}`)
    expect(client.status).toBe(200)
    expect(client.headers.get('content-type')).toMatch(/^text\/javascript/)
    expect(client.headers.get('cache-control')).toBe(IMMUTABLE)
    expect(await client.text()).toBe(readFileSync(path.join(FIXTURES, 'fixture', 'client.js'), 'utf8'))

    const css = await fetch(`${server.base}/integrations/fixture/client.css?v=${versionOf('client.css')}`)
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toMatch(/^text\/css/)
    expect(css.headers.get('cache-control')).toBe(IMMUTABLE)
  })

  it('answers the file without long caching when the hash is missing or stale', async () => {
    for (const query of ['', '?v=stale']) {
      const client = await fetch(`${server.base}/integrations/fixture/client.js${query}`)
      expect(client.status, query).toBe(200)
      expect(client.headers.get('cache-control'), query).toBe('no-cache')
    }
  })

  it('answers nothing else under /integrations/', async () => {
    for (const pathname of [
      '/integrations/',
      '/integrations/fixture',
      '/integrations/fixture/',
      '/integrations/fixture/manifest.json',
      '/integrations/fixture/server.js',
      '/integrations/fixture/migrations/0000_fixture_items.sql',
      '/integrations/fixture/..%2Ffixture%2Fserver.js',
      '/integrations/throwing-factory/server.js',
      '/integrations/no-such-package/client.js',
    ]) {
      expect((await fetch(`${server.base}${pathname}`)).status, pathname).toBe(404)
    }
  })
})

describe('the database the packages left behind', () => {
  it("records the fixture's migrations under __integration_fixture, and keeps nothing of a failed one", async () => {
    await server.stop({ keepData: true })
    const db = new PGlite(path.join(server.dataDir, 'data', 'pg'))
    try {
      const fixtureMigrations = await db.query('SELECT hash FROM drizzle.__integration_fixture')
      expect(fixtureMigrations.rows).toHaveLength(3)
      const items = await db.query('SELECT id, name FROM fixture_items ORDER BY id')
      expect(items.rows).toEqual([
        { id: 'a', name: 'First' },
        { id: 'b', name: 'Second' },
      ])
      const failed = await db.query('SELECT hash FROM drizzle."__integration_failing-migration"')
      expect(failed.rows).toEqual([])
      const leftover = await db.query<{ table: string | null }>(
        "SELECT to_regclass('public.failing_migration_items')::text AS table",
      )
      expect(leftover.rows).toEqual([{ table: null }])
    } finally {
      await db.close()
    }
  })
})
