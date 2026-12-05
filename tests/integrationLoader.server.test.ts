import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'
import { mountPackage } from './integrationFixtures.ts'
import doopPackage from '../package.json' with { type: 'json' }

/**
 * Integration packages loaded by a real server at boot (spec:
 * .context/specs/integration-packages.md, Server loading): the fixture package beside one package
 * for each way loading can fail, in one mounted directory. The fixture's migration runs, its
 * routes answer, its tables are Doop's drizzle's, its client files are served, its MCP tools answer
 * over /mcp; each broken one is skipped with its reason and the server starts all the same.
 */

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'integrations')
const BROKEN = [
  'async-routers',
  'bad-manifest',
  'colliding-tool',
  'doop-tool-name',
  'drops-table',
  'failing-migration',
  'foreign-table',
  'global-route-pattern',
  'missing-annotation',
  'missing-dependency',
  'refused-listener',
  'registers-prompt',
  'rejecting-status',
  'slow-factory',
  'slow-import',
  'step-without-action',
  'stray-rejection',
  'taken-tool-name',
  'throwing-factory',
  'throwing-routers',
  'throwing-tools',
  'throwing-worker',
  'unmountable-routers',
  'unreadable-client',
  'unsupported-api',
]
/* what an operator can get wrong in the directory itself, made as the test starts: a link to a
   folder that is not there, a manifest.json that cannot be read (a folder of that name), a second
   folder giving the fixture's id, and a client.js that cannot be read */
const MISTAKES = ['dangling', 'unreadable-manifest', 'fixture-again']
const IMMUTABLE = 'public, max-age=31536000, immutable'

let server: Server
let packagesDir: string
/* where the refused listener would write each canvas event it heard */
let refusedListenerEvents: string
let owner: Client
let stranger: Client
/* an instance admin, who is told in full why a package did not load */
let admin: Client
/* the frame the fixture's rename tool was refused a write to (a package's MCP tools) */
let renamedFrameId: string

/** The `v` a file's URL carries: the start of its sha256. */
function versionOf(file: string): string {
  return createHash('sha256')
    .update(readFileSync(path.join(FIXTURES, 'fixture', file)))
    .digest('hex')
    .slice(0, 12)
}

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  mountPackage(path.join(FIXTURES, 'fixture'), path.join(packagesDir, 'fixture'))
  for (const name of BROKEN) mountPackage(path.join(FIXTURES, 'broken', name), path.join(packagesDir, name))
  refusedListenerEvents = path.join(packagesDir, 'refused-listener-events.txt')
  symlinkSync(path.join(packagesDir, 'nowhere'), path.join(packagesDir, 'dangling'))
  mkdirSync(path.join(packagesDir, 'unreadable-manifest', 'manifest.json'), { recursive: true })
  mountPackage(path.join(FIXTURES, 'fixture'), path.join(packagesDir, 'fixture-again'))
  mkdirSync(path.join(packagesDir, 'unreadable-client', 'client.js'))
  server = await startServer({
    DOOP_INTEGRATIONS_DIR: packagesDir,
    ADMIN_EMAILS: 'integrations-admin@test.dev',
    /* the slow packages are refused past it */
    DOOP_INTEGRATIONS_HOOK_MS: '1000',
    DOOP_INTEGRATION_REFUSED_LISTENER__EVENTS: refusedListenerEvents,
    DOOP_INTEGRATION_FIXTURE__GREETING: 'hello from the environment',
    DOOP_INTEGRATION_OTHER__GREETING: 'not the fixture’s',
    DOOP_INTEGRATION_FIXTURE_GREETING: 'one underscore: nobody’s',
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
      {
        id: 'async-routers',
        folder: 'async-routers',
        name: 'Async routers',
        version: '1.0.0',
        loaded: false,
        reason:
          'its extension is refused: webhookRouter is an async function, which answers a promise of a router rather than the router; connectRouter is an async function, which answers a promise of a router rather than the router; canvasRouter is an async function, which answers a promise of a router rather than the router',
      },
      {
        id: 'bad-manifest',
        folder: 'bad-manifest',
        loaded: false,
        reason: expect.stringContaining('id: must be lowercase'),
      },
      {
        id: 'dangling',
        folder: 'dangling',
        loaded: false,
        reason: `the folder is a link to ${path.join(packagesDir, 'nowhere')}, which is not there`,
      },
      {
        id: 'doop-tool-name',
        folder: 'doop-tool-name',
        name: 'Doop tool name',
        version: '1.0.0',
        loaded: false,
        reason:
          'its MCP tools are refused: the tool name delete_frame does not start with doop-tool-name_, its package’s id and an underscore; the tool name screenshot_frame does not start with doop-tool-name_, its package’s id and an underscore',
      },
      {
        id: 'drops-table',
        folder: 'drops-table',
        name: 'Drops table',
        version: '1.0.0',
        loaded: false,
        reason: 'its migrations dropped "live_activity_starters", outside its tables (named "drops_table__…")',
      },
      {
        id: 'failing-migration',
        folder: 'failing-migration',
        name: 'Failing migration',
        version: '1.0.0',
        loaded: false,
        reason: expect.stringMatching(/^migrations failed: .*failing_migration__missing/),
      },
      { id: 'fixture', folder: 'fixture', name: 'Fixture', version: '1.0.0', loaded: true },
      {
        id: 'fixture',
        folder: 'fixture-again',
        name: 'Fixture',
        version: '1.0.0',
        loaded: false,
        reason: 'id "fixture" is already the package\'s in the folder "fixture"',
      },
      {
        id: 'foreign-table',
        folder: 'foreign-table',
        name: 'Foreign table',
        version: '1.0.0',
        loaded: false,
        reason: 'its migrations made "elsewhere_items", outside its tables (named "foreign_table__…")',
      },
      /* its get_canvas is Doop's: that tool alone is left out */
      { id: 'get', folder: 'colliding-tool', name: 'Colliding tool', version: '1.0.0', loaded: true },
      {
        id: 'global-route-pattern',
        folder: 'global-route-pattern',
        name: 'Global route pattern',
        version: '1.0.0',
        loaded: false,
        reason:
          'its extension is refused: htmlFreeCanvasRoutes pattern /^\\/state$/g has the g flag; htmlFreeCanvasRoutes pattern /^\\/export$/y has the y flag',
      },
      {
        id: 'missing-annotation',
        folder: 'missing-annotation',
        name: 'Missing annotation',
        version: '1.0.0',
        loaded: false,
        reason:
          'its MCP tools are refused: the tool missing-annotation_half_annotated does not set openWorldHint; the tool missing-annotation_untitled has no title',
      },
      {
        id: 'missing-dependency',
        folder: 'missing-dependency',
        name: 'Missing dependency',
        version: '1.0.0',
        loaded: false,
        reason: expect.stringMatching(/^server\.js could not be imported: .*missing-dependency-of-the-package/),
      },
      {
        id: 'refused-listener',
        folder: 'refused-listener',
        name: 'Refused listener',
        version: '1.0.0',
        loaded: false,
        reason:
          'its MCP tools are refused: the tool name get_canvas does not start with refused-listener_, its package’s id and an underscore',
      },
      {
        id: 'registers-prompt',
        folder: 'registers-prompt',
        name: 'Registers a prompt',
        version: '1.0.0',
        loaded: false,
        reason:
          "registerMcpTools failed: an integration's tools are registered with registerTool alone, and it used server.registerPrompt",
      },
      { id: 'rejecting-status', folder: 'rejecting-status', name: 'Rejecting status', version: '1.0.0', loaded: true },
      {
        id: 'slow-factory',
        folder: 'slow-factory',
        name: 'Slow factory',
        version: '1.0.0',
        loaded: false,
        reason: "server.js's default export took longer than 1000 ms",
      },
      {
        id: 'slow-import',
        folder: 'slow-import',
        name: 'Slow import',
        version: '1.0.0',
        loaded: false,
        reason: 'importing server.js took longer than 1000 ms',
      },
      {
        id: 'step-without-action',
        folder: 'step-without-action',
        name: 'Step without action',
        version: '1.0.0',
        loaded: false,
        reason: 'its extension is refused: automationStep has no runAutomationAction to run it',
      },
      { id: 'stray-rejection', folder: 'stray-rejection', name: 'Stray rejection', version: '1.0.0', loaded: true },
      {
        id: 'taken-tool-name',
        folder: 'taken-tool-name',
        name: 'Taken tool name',
        version: '1.0.0',
        loaded: false,
        reason:
          'its MCP tools are refused: the tool name get_linear_issue does not start with taken-tool-name_, its package’s id and an underscore; the tool name fixture_note does not start with taken-tool-name_, its package’s id and an underscore',
      },
      {
        id: 'throwing-factory',
        folder: 'throwing-factory',
        name: 'Throwing factory',
        version: '1.0.0',
        loaded: false,
        reason: 'server.js failed: the throwing factory refuses to start',
      },
      { id: 'throwing-routers', folder: 'throwing-routers', name: 'Throwing routers', version: '1.0.0', loaded: true },
      {
        id: 'throwing-tools',
        folder: 'throwing-tools',
        name: 'Throwing tools',
        version: '1.0.0',
        loaded: false,
        reason: 'registerMcpTools failed: cannot read /srv/doop-integrations/throwing-tools/tools.json',
      },
      { id: 'throwing-worker', folder: 'throwing-worker', name: 'Throwing worker', version: '1.0.0', loaded: true },
      {
        id: 'unmountable-routers',
        folder: 'unmountable-routers',
        name: 'Unmountable routers',
        version: '1.0.0',
        loaded: true,
      },
      {
        id: 'unreadable-client',
        folder: 'unreadable-client',
        name: 'Unreadable client',
        version: '1.0.0',
        loaded: false,
        reason: expect.stringMatching(/^client\.js could not be read: EISDIR/),
      },
      {
        id: 'unreadable-manifest',
        folder: 'unreadable-manifest',
        loaded: false,
        reason: expect.stringMatching(/^manifest\.json could not be read: EISDIR/),
      },
      {
        id: 'unsupported-api',
        folder: 'unsupported-api',
        name: 'Unsupported API',
        version: '1.0.0',
        loaded: false,
        reason: expect.stringMatching(
          `^apiVersion 99.0.0 is not supported: this server is Doop ${doopPackage.version}, which`,
        ),
      },
    ])
  })

  it('tells everyone else why without what an error said, which can name the server’s paths or SQL', async () => {
    const full: { id: string; reason?: string }[] = (await (await admin.get('/api/integrations')).json()).packages
    const shown = (await (await owner.get('/api/integrations')).json()).packages
    const short: Record<string, string> = {
      dangling: 'the folder is a link to nothing',
      'unreadable-client': 'client.js could not be read',
      'unreadable-manifest': 'manifest.json could not be read',
      'drops-table': 'migrations refused',
      'failing-migration': 'migrations failed',
      'foreign-table': 'migrations refused',
      'missing-dependency': 'server.js could not be imported',
      'throwing-factory': 'server.js failed',
      'throwing-tools': 'registerMcpTools failed',
    }
    expect(shown).toEqual(full.map((listed) => (short[listed.id] ? { ...listed, reason: short[listed.id] } : listed)))
    expect(JSON.stringify(full)).toContain('doop-integrations-')
    expect(JSON.stringify(shown)).not.toContain('doop-integrations-')
    expect(JSON.stringify(shown)).not.toContain('/srv/')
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

  it('answers a package path no route takes with a JSON 404, never the app', async () => {
    const canvas = await (await owner.post('/api/canvases', { name: 'No such route' })).json()
    for (const pathname of [
      '/api/integrations/fixture/no-such-route',
      `/api/canvases/${canvas.id}/fixture/no-such-route`,
      '/api/integrations/throwing-routers/ping',
      '/api/no-such-route',
    ]) {
      const res = await owner.get(pathname)
      expect(res.status, pathname).toBe(404)
      expect(await res.json(), pathname).toEqual({ error: 'not found' })
    }
    const webhook = await fetch(`${server.base}/webhooks/fixture/no-such-route`)
    expect(webhook.status).toBe(404)
    expect(await webhook.json()).toEqual({ error: 'not found' })
  })

  it('never mounts a package that failed to load', async () => {
    for (const id of ['failing-migration', 'foreign-table', 'unsupported-api']) {
      expect((await owner.get(`/api/integrations/${id}/ping`)).status, id).toBe(404)
    }
  })
})

describe('a production server', () => {
  it('answers an /api or /webhooks path no route takes with a JSON 404, not the app page', async () => {
    const prod = await startServer({
      DOOP_INTEGRATIONS_DIR: packagesDir,
      NODE_ENV: 'production',
      BETTER_AUTH_SECRET: 'test-secret-at-least-32-chars-long-1234',
      DOOP_INTEGRATIONS_HOOK_MS: '1000',
    })
    try {
      const person = await new Client(prod).signUp('integrations-prod@test.dev', 'Prod')
      for (const pathname of ['/api/integrations/fixture/no-such-route', '/api/no-such-route']) {
        const res = await person.get(pathname)
        expect(res.status, pathname).toBe(404)
        expect(await res.json(), pathname).toEqual({ error: 'not found' })
      }
      expect((await fetch(`${prod.base}/webhooks/fixture/no-such-route`)).status).toBe(404)
      /* a path of the app is still the app's (a server with no client build says so) */
      expect((await person.get('/integrations')).status).toBe(503)
    } finally {
      await prod.stop()
    }
  })
})

describe('an integrations directory that does not exist', () => {
  it('is no packages, and the server says so once', async () => {
    const missing = path.join(packagesDir, 'not-made')
    const bare = await startServer({ DOOP_INTEGRATIONS_DIR: missing })
    try {
      const said = bare
        .output()
        .split('\n')
        .filter((line) => line.includes('[integrations]'))
      expect(said).toEqual([
        `[integrations] no integration packages: ${missing} (DOOP_INTEGRATIONS_DIR) does not exist`,
      ])
    } finally {
      await bare.stop()
    }
  })
})

describe('a loaded package whose hooks fail', () => {
  it('logs a rejection it leaves unhandled while it loads, and the server boots all the same', () => {
    const output = server.output()
    expect(output).toContain('[unhandled-rejection] Error: the stray rejection of the module')
    expect(output).toContain('[unhandled-rejection] Error: the stray rejection of the factory')
  })

  it('logs a router hook that answers something other than a router, once, and goes on', async () => {
    const output = server.output()
    for (const [hook, answer] of [
      ['webhookRouter', 'a promise'],
      ['connectRouter', 'an object'],
      ['canvasRouter', 'nothing'],
    ])
      expect(output, hook).toContain(
        `[integrations] unmountable-routers ${hook} failed: TypeError: it answered ${answer}, not a router`,
      )
  })

  /* the server got this far: throwing-routers' webhook router, built as the app is put together,
     and throwing-worker's worker, started once the server listens, took nothing down */
  it('answers the Integrations status, with the failed connection status said and the others in it', async () => {
    const res = await owner.get('/api/integrations')
    expect(res.status).toBe(200)
    const status = await res.json()
    expect(status['rejecting-status']).toEqual({ error: 'its connection status could not be read' })
    expect(status.linear).toMatchObject({ connected: false })
    expect(status.packages).toHaveLength(BROKEN.length + MISTAKES.length + 1)
  })

  it('mounts none of the routers it could not build, and every other package’s still answer', async () => {
    const canvas = await (await owner.post('/api/canvases', { name: 'Routers' })).json()
    for (const id of ['throwing-routers', 'unmountable-routers']) {
      expect((await fetch(`${server.base}/webhooks/${id}/ping`, { method: 'POST' })).status, id).toBe(404)
      expect((await owner.get(`/api/integrations/${id}/ping`)).status, id).toBe(404)
      expect((await owner.get(`/api/canvases/${canvas.id}/${id}/ping`)).status, id).toBe(404)
    }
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
        'operation',
        'restyle',
        'runCanvasWrite',
        'sealedText',
        'withFrames',
        'zod',
      ].sort(),
    )
  })

  it("gives the package its own DOOP_INTEGRATION_FIXTURE__ variables and no one else's", async () => {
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
    expect(byName.get('fixture_get_note')).toMatchObject({
      title: 'Read the fixture note',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    })
    for (const name of ['missing-annotation_half_annotated', 'missing-annotation_untitled'])
      expect(byName.has(name), name).toBe(false)
    expect(tools.filter((tool) => tool.name === 'delete_frame')).toHaveLength(1)
  })

  it('offers a package without the one tool a name of Doop’s took, and the rest of its tools', async () => {
    const { tools } = (await mcp(ownerKey, 'tools/list')) as { tools: ListedTool[] }
    const canvases = tools.filter((tool) => tool.name === 'get_canvas')
    expect(canvases).toHaveLength(1)
    expect(canvases[0]?.title).not.toBe('Colliding canvas')
    expect(tools.find((tool) => tool.name === 'get_weather')).toMatchObject({ title: 'Read the weather' })
    const weather = await callTool(ownerKey, 'get_weather', { canvas_id: canvasId })
    expect(weather).toEqual({ isError: false, text: JSON.stringify({ from: 'get' }, null, 2) })
  })

  it('runs a call as the connected account, under its role on the canvas', async () => {
    const written = await callTool(ownerKey, 'fixture_note', {
      canvas_id: canvasId,
      text: '  Ship it  ',
      agent_name: 'Claude',
    })
    expect(written.isError, written.text).toBe(false)
    expect(JSON.parse(written.text)).toMatchObject({ canvas_id: canvasId, text: 'Ship it', agent: 'Claude' })
    const read = await callTool(ownerKey, 'fixture_get_note', { canvas_id: canvasId })
    expect(JSON.parse(read.text)).toMatchObject({ text: 'Ship it', user_id: JSON.parse(written.text).user_id })

    /* nobody else's agent reaches the canvas, until a view link lets it read */
    for (const [tool, args] of [
      ['fixture_get_note', { canvas_id: canvasId }],
      ['fixture_note', { canvas_id: canvasId, text: 'mine now', agent_name: 'Codex' }],
    ] as const) {
      const refused = await callTool(strangerKey, tool, args)
      expect(refused.isError, tool).toBe(true)
      expect(refused.text, tool).toContain(`no canvas with id ${canvasId}`)
    }
    expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
    const viewed = await callTool(strangerKey, 'fixture_get_note', { canvas_id: canvasId })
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
    const read = await callTool(ownerKey, 'fixture_get_note', { canvas_id: canvasId })
    expect(JSON.parse(read.text)).toMatchObject({ text: 'Ship it' })
  })

  it("puts the package's guide lines in get_guide", async () => {
    const guide = await callTool(ownerKey, 'get_guide', { topic: 'doop-instructions' })
    expect(guide.text).toContain('- Fixture: fixture_note leaves a canvas one note')
  })

  it('keeps a write only when the tool answers what its outputSchema declares', async () => {
    const frame = await (
      await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Home', html: '<p>home</p>' })
    ).json()
    renamedFrameId = frame.id
    const rename = (name: string, answer: string) =>
      mcp(ownerKey, 'tools/call', {
        name: 'fixture_rename_frame',
        arguments: { frame_id: frame.id, name, answer, agent_name: 'Claude' },
      }) as Promise<{ isError?: boolean; content: { text: string }[]; structuredContent?: unknown }>
    const kept = await rename('Kept', 'as declared')
    expect(kept).toMatchObject({ structuredContent: { frame_id: frame.id, name: 'Kept' } })
    expect(kept.isError).toBeFalsy()
    const refused = await rename('Lost', 'otherwise')
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toBe(
      'Error: fixture_rename_frame answered structuredContent that does not match its outputSchema (name: Invalid input: expected string, received number): nothing it changed on the canvas was kept',
    )
    const canvas = await (await owner.get(`/api/canvases/${canvasId}`)).json()
    expect(canvas.frames.find((listed: { id: string }) => listed.id === frame.id)?.name).toBe('Kept')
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
  it("records the fixture's migrations under __integration_fixture, and keeps nothing of a refused one", async () => {
    await server.stop({ keepData: true })
    const db = new PGlite(path.join(server.dataDir, 'data', 'pg'))
    try {
      /* once: the folder giving the fixture's id again ran none of its own */
      const fixtureMigrations = await db.query('SELECT hash FROM drizzle.__integration_fixture')
      expect(fixtureMigrations.rows).toHaveLength(5)
      const items = await db.query('SELECT id, name FROM fixture__items ORDER BY id')
      expect(items.rows).toEqual([
        { id: 'a', name: 'First' },
        { id: 'b', name: 'Second' },
      ])
      for (const id of [
        'failing-migration',
        'foreign-table',
        'drops-table',
        'missing-dependency',
        'unreadable-client',
      ]) {
        const journal = await db.query<{ table: string | null }>(
          `SELECT to_regclass('drizzle."__integration_${id}"')::text AS table`,
        )
        const kept = journal.rows[0]?.table ? (await db.query(`SELECT hash FROM ${journal.rows[0].table}`)).rows : []
        expect(kept, id).toEqual([])
      }
      const tables = await db.query<{ name: string; table: string | null }>(
        `SELECT name, to_regclass('public.' || name)::text AS table FROM unnest(ARRAY[
           'failing_migration__items', 'foreign_table__items', 'elsewhere_items', 'drops_table__starters',
           'live_activity_starters', 'missing_dependency__items', 'unreadable_client__items'
         ]) AS name`,
      )
      expect(Object.fromEntries(tables.rows.map((row) => [row.name, row.table]))).toEqual({
        failing_migration__items: null,
        foreign_table__items: null,
        elsewhere_items: null,
        drops_table__starters: null,
        live_activity_starters: 'live_activity_starters',
        /* a package that cannot load is refused before its migrations run */
        missing_dependency__items: null,
        unreadable_client__items: null,
      })
      /* a tool's write whose answer broke its outputSchema was never stored */
      const renamed = await db.query('SELECT name FROM frames WHERE id = $1', [renamedFrameId])
      expect(renamed.rows).toEqual([{ name: 'Kept' }])
    } finally {
      await db.close()
    }
  })
})
