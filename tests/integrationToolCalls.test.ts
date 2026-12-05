import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { ServerExtension } from '../server/extensions.ts'

/**
 * An integration's MCP tools as an agent calls them over MCP (spec: .context/specs/integration-packages.md, MCP
 * tools): registered on each request's server one by one, so one the SDK refuses is left out alone, and each call's
 * answer checked against the tool's outputSchema before its write is committed.
 */

const persisted = vi.hoisted(() => ({ saveFrame: vi.fn() }))

vi.mock('../server/db/persist.ts', () => ({
  refreshAssetRefs: () => {},
  saveCanvas: () => {},
  saveFrame: persisted.saveFrame,
  saveFrameNow: async () => {},
  saveFrameVersion: () => {},
  deleteFrame: () => {},
  saveTask: () => {},
  saveActivity: () => {},
  saveComponent: () => {},
}))

const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')
const { extensions } = await import('../server/extensions.ts')
const { buildMcpServer } = await import('../server/mcp.ts')
const { callIntegrationTool } = await import('../server/integrationTools.ts')
const { integrationApi } = await import('../server/integrationApi.ts')
const { runCanvasWrite } = await import('../server/canvasWrites.ts')
const { WriteRefusedError } = await import('../server/writeRefusal.ts')
const { inTransaction } = await import('../server/journal.ts')
const { enqueue } = await import('../server/propagation.ts')
const { gatePropagation } = await import('./propagationGate.ts')
const { stubEnv, unstubAllEnvs } = await import('./envStub.ts')

const OWNER = 'owner-1'
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const WRITES = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
const answer = () => ({ content: [{ type: 'text' as const, text: 'ok' }] })
const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

const added: ServerExtension[] = []
function add(...extension: ServerExtension[]) {
  added.push(...extension)
  extensions.push(...extension)
}

let client: Client | undefined
async function connected(): Promise<Client> {
  const server = buildMcpServer('Owner', OWNER)
  client = new Client({ name: 'integration-tool-calls-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return client
}

interface Called {
  isError: boolean
  text: string
  structuredContent?: unknown
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<Called> {
  const result = (await client!.callTool({ name, arguments: args })) as {
    isError?: boolean
    content: { type: string; text?: string }[]
    structuredContent?: unknown
  }
  return {
    isError: !!result.isError,
    text: result.content.map((block) => block.text ?? '').join('\n'),
    ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
  }
}

let canvasId: string
let frameId: string

beforeEach(() => {
  canvasId = store.createCanvas('Work', OWNER).id
  frameId = actions.createFrame(
    canvasId,
    { name: 'Home', width: 390, height: 844, html: page('<h1>Home</h1>'), x: 0, y: 0 },
    actions.resolveActor({ name: 'Kevin', kind: 'user' }),
  )!.id
  persisted.saveFrame.mockClear()
})

afterEach(async () => {
  await client?.close()
  client = undefined
  extensions.splice(extensions.length - added.length, added.length)
  added.length = 0
  vi.restoreAllMocks()
})

describe('registering an integration’s tools on a request’s server', () => {
  it('leaves out a tool whose outputSchema MCP cannot list or check, and answers for every other tool', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    add({
      id: 'sample',
      registerMcpTools(server) {
        server.registerTool(
          'sample_described',
          { title: 'Described', annotations: ANNOTATIONS, outputSchema: { type: 'object' } as never },
          answer,
        )
        server.registerTool(
          'sample_dated',
          { title: 'Dated', annotations: ANNOTATIONS, outputSchema: { at: z.date() } },
          answer,
        )
        server.registerTool('sample_fine', { title: 'Fine', annotations: ANNOTATIONS }, answer)
      },
    })
    await connected()
    const { tools } = await client!.listTools()
    const names = tools.map((tool) => tool.name)
    expect(names).toContain('sample_fine')
    expect(names).toContain('get_canvas')
    expect(names).not.toContain('sample_described')
    expect(names).not.toContain('sample_dated')
    expect(await call('sample_fine')).toEqual({ isError: false, text: 'ok' })
    expect(error).toHaveBeenCalledWith(
      "[integrations] sample's MCP tool sample_described left out: the tool sample_described takes an outputSchema that is not a shape or object schema of doop.zod, or that JSON Schema cannot say",
    )
  })

  it('leaves out a tool the MCP SDK refuses to register, said once, and registers the rest', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    add({
      id: 'sample',
      registerMcpTools(server) {
        const unreadable = {
          title: 'Unreadable',
          annotations: ANNOTATIONS,
          get _meta(): Record<string, unknown> {
            throw new Error('this config cannot be read')
          },
        }
        server.registerTool('sample_unreadable', unreadable, answer)
        server.registerTool('sample_fine', { title: 'Fine', annotations: ANNOTATIONS }, answer)
      },
    })
    await connected()
    await connected()
    const names = (await client!.listTools()).tools.map((tool) => tool.name)
    expect(names).toContain('sample_fine')
    expect(names).not.toContain('sample_unreadable')
    expect(error.mock.calls.filter(([line]) => String(line).includes('sample_unreadable'))).toEqual([
      ["[integrations] sample's MCP tool sample_unreadable left out: this config cannot be read"],
    ])
  })

  it('leaves out a package tool colliding with a Doop resident-only tool name like screenshot_frame', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    add({
      id: 'screenshot',
      registerMcpTools(server) {
        server.registerTool('screenshot_frame', { title: 'Mine', annotations: ANNOTATIONS }, answer)
        server.registerTool('screenshot_other', { title: 'Other', annotations: ANNOTATIONS }, answer)
      },
    })
    await connected()
    const names = (await client!.listTools()).tools.map((tool) => tool.name)
    expect(names).toContain('screenshot_other')
    expect(names).not.toContain('screenshot_frame')
    expect(error.mock.calls.some(([line]) => String(line).includes('screenshot_frame'))).toBe(true)
  })
})

/* a tool that renames a frame and answers its new name as structured content, as its outputSchema says, or not */
const renamer: ServerExtension = {
  id: 'sample',
  registerMcpTools(server, helpers) {
    server.registerTool(
      'sample_rename',
      {
        title: 'Rename a frame',
        annotations: WRITES,
        inputSchema: { frame_id: z.string(), name: z.string(), answer: z.enum(['as declared', 'otherwise', 'none']) },
        outputSchema: { frame_id: z.string(), name: z.string() },
      },
      async ({ frame_id, name, answer: answered }) => {
        const frame = store.getFrame(frame_id)
        if (!frame || !helpers.canvasFor(frame.canvasId, 'edit')) return helpers.err(`no frame ${frame_id}`)
        await runCanvasWrite(frame.canvasId, {
          type: 'frame-meta',
          frameId: frame_id,
          patch: { name },
          actor: helpers.actorFrom('Tester'),
        })
        const text = [{ type: 'text' as const, text: `renamed to ${name}` }]
        if (answered === 'none') return { content: text }
        return {
          content: text,
          structuredContent: answered === 'as declared' ? { frame_id, name } : { frame_id, name: 7 },
        }
      },
    )
  },
}

describe('an integration tool’s answer over MCP', () => {
  beforeEach(() => add(renamer))

  it('is checked against its outputSchema before its write is kept', async () => {
    await connected()
    const kept = await call('sample_rename', { frame_id: frameId, name: 'Kept', answer: 'as declared' })
    expect(kept).toEqual({
      isError: false,
      text: 'renamed to Kept',
      structuredContent: { frame_id: frameId, name: 'Kept' },
    })
    expect(store.getFrame(frameId)!.name).toBe('Kept')
    persisted.saveFrame.mockClear()

    for (const answered of ['otherwise', 'none']) {
      const refused = await call('sample_rename', { frame_id: frameId, name: 'Lost', answer: answered })
      expect(refused.isError, answered).toBe(true)
      expect(refused.text, answered).toMatch(/^Error: sample_rename answered .* its outputSchema/)
      expect(store.getFrame(frameId)!.name, answered).toBe('Kept')
    }
    /* the frame's row is only ever stored as it was kept */
    const stored = persisted.saveFrame.mock.calls.map(([frame]) => (frame as { name: string }).name)
    expect(stored).not.toContain('Lost')
  })
})

describe('an integration tool call over MCP', () => {
  it('is an operation of its own whatever its arity: what a tool without input wrote is undone when it throws', async () => {
    const seen: boolean[] = []
    add({
      id: 'sample',
      registerMcpTools(server, helpers) {
        server.registerTool('sample_scribble', { title: 'Scribble', annotations: WRITES }, async () => {
          seen.push(inTransaction())
          await runCanvasWrite(canvasId, {
            type: 'frame-meta',
            frameId,
            patch: { name: 'Scribbled' },
            actor: helpers.actorFrom('Tester'),
          })
          throw new Error('the scribble went wrong')
        })
      },
    })
    await connected()
    const scribbled = await call('sample_scribble')
    expect(scribbled).toMatchObject({ isError: true, text: expect.stringContaining('the scribble went wrong') })
    expect(seen).toEqual([true])
    expect(store.getFrame(frameId)!.name).toBe('Home')
  })

  it('waits, as Doop’s own reads do, for component changes queued on a canvas it names', async () => {
    const settledFirst: boolean[] = []
    const gate = gatePropagation()
    add({
      id: 'sample',
      registerMcpTools(server) {
        server.registerTool(
          'sample_look',
          { title: 'Look', annotations: ANNOTATIONS, inputSchema: { frame_id: z.string() } },
          () => {
            settledFirst.push(gate.open)
            return answer()
          },
        )
      },
    })
    try {
      await connected()
      enqueue('propagate', canvasId, ['a-component'], actions.resolveActor({ name: 'Kevin', kind: 'user' }))
      const look = call('sample_look', { frame_id: frameId })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(settledFirst).toEqual([])
      gate.release()
      expect(await look).toEqual({ isError: false, text: 'ok' })
      expect(settledFirst).toEqual([true])
    } finally {
      gate.release()
      gate.restore()
    }
  })
})

describe('an integration tool call that does not answer', () => {
  afterEach(unstubAllEnvs)

  it('is stopped past DOOP_INTEGRATIONS_TOOL_MS: what it wrote is undone, its canvas let go, its signal aborted', async () => {
    stubEnv('DOOP_INTEGRATIONS_TOOL_MS', '100')
    const signals: AbortSignal[] = []
    add({
      id: 'sample',
      registerMcpTools(server, helpers) {
        server.registerTool(
          'sample_stuck',
          { title: 'Stuck', annotations: WRITES, inputSchema: { frame_id: z.string() } },
          async ({ frame_id }, extra) => {
            signals.push(extra.signal)
            await runCanvasWrite(canvasId, {
              type: 'frame-meta',
              frameId: frame_id,
              patch: { name: 'Stuck' },
              actor: helpers.actorFrom('Tester'),
            })
            return new Promise<never>(() => {})
          },
        )
      },
    })
    const releases: string[] = []
    const hold = store.hold.bind(store)
    vi.spyOn(store, 'hold').mockImplementation((id, scope) => {
      const release = hold(id, scope)
      return () => {
        releases.push(id)
        release()
      }
    })
    await connected()
    const started = Date.now()
    const stuck = await call('sample_stuck', { frame_id: frameId })
    expect(Date.now() - started).toBeLessThan(2000)
    expect(stuck).toEqual({
      isError: true,
      text: 'Error: sample_stuck took longer than 100 ms, so it was stopped: nothing it changed on the canvas was kept',
    })
    expect(store.getFrame(frameId)!.name).toBe('Home')
    expect(signals[0]?.aborted).toBe(true)
    expect(releases).toContain(canvasId)
  })

  it('stops waiting on settleCanvasesForRead when aborted or timed out, never invoking the callback', async () => {
    stubEnv('DOOP_INTEGRATIONS_TOOL_MS', '80')
    const gate = gatePropagation()
    const invoked = vi.fn(answer)
    try {
      enqueue('propagate', canvasId, ['a-component'], actions.resolveActor({ name: 'Kevin', kind: 'user' }))
      const tool = {
        extension: 'sample',
        name: 'sample_never_run',
        config: { title: 'Never run', annotations: ANNOTATIONS, inputSchema: { frame_id: z.string() } },
        callback: invoked,
      }
      const started = Date.now()
      await expect(callIntegrationTool(tool, { frame_id: frameId }, {}, { canvasIds: [canvasId] })).rejects.toThrow(
        /took longer than 80 ms/,
      )
      expect(Date.now() - started).toBeLessThan(1000)
      expect(invoked).not.toHaveBeenCalled()

      /* pre-aborted signal rejects immediately without calling callback */
      const stop = new AbortController()
      stop.abort()
      await expect(
        callIntegrationTool(tool, { frame_id: frameId }, {}, { canvasIds: [canvasId], signal: stop.signal }),
      ).rejects.toThrow(/was stopped before it answered/)
      expect(invoked).not.toHaveBeenCalled()
    } finally {
      gate.release()
      gate.restore()
    }
  })

  it('bounds a hanging async outputSchema refinement by DOOP_INTEGRATIONS_TOOL_MS and undoes canvas writes', async () => {
    stubEnv('DOOP_INTEGRATIONS_TOOL_MS', '80')
    add({
      id: 'sample',
      registerMcpTools(server, helpers) {
        server.registerTool(
          'sample_slow_output',
          {
            title: 'Slow output check',
            annotations: WRITES,
            inputSchema: { frame_id: z.string() },
            outputSchema: z.object({ ok: z.boolean() }).refine(async () => new Promise<boolean>(() => {})),
          },
          async ({ frame_id }) => {
            await runCanvasWrite(canvasId, {
              type: 'frame-meta',
              frameId: frame_id,
              patch: { name: 'PendingOutput' },
              actor: helpers.actorFrom('Tester'),
            })
            return { content: [{ type: 'text' as const, text: 'ok' }], structuredContent: { ok: true } }
          },
        )
      },
    })
    await connected()
    const started = Date.now()
    const res = await call('sample_slow_output', { frame_id: frameId })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(res.isError).toBe(true)
    expect(res.text).toContain('took longer than 80 ms')
    expect(store.getFrame(frameId)!.name).toBe('Home')
  })

  it('refuses a non-object tool answer even without outputSchema and undoes canvas writes', async () => {
    add({
      id: 'sample',
      registerMcpTools(server, helpers) {
        server.registerTool(
          'sample_bad_return',
          { title: 'Bad return', annotations: WRITES, inputSchema: { frame_id: z.string() } },
          (async ({ frame_id }: { frame_id: string }) => {
            await runCanvasWrite(canvasId, {
              type: 'frame-meta',
              frameId: frame_id,
              patch: { name: 'BadReturn' },
              actor: helpers.actorFrom('Tester'),
            })
            return undefined
          }) as never,
        )
      },
    })
    await connected()
    const res = await call('sample_bad_return', { frame_id: frameId })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('sample_bad_return answered an invalid tool result')
    expect(store.getFrame(frameId)!.name).toBe('Home')
  })

  it('refuses late writes from a stopped tool after its transaction closed', async () => {
    stubEnv('DOOP_INTEGRATIONS_TOOL_MS', '80')
    const { api: doop } = integrationApi('late')
    let resume!: () => void
    const lateErrors: unknown[] = []
    let finishedLate!: () => void
    const lateDone = new Promise<void>((resolve) => (finishedLate = resolve))

    add({
      id: 'late',
      registerMcpTools(server, helpers) {
        server.registerTool(
          'late_write',
          { title: 'Late write', annotations: WRITES, inputSchema: { frame_id: z.string() } },
          async ({ frame_id }) => {
            await new Promise<void>((resolve) => (resume = resolve))
            /* tool resumes after timeout rolled back and closed its transaction */
            for (const attempt of [
              () =>
                doop.runCanvasWrite(canvasId, {
                  type: 'frame-meta',
                  frameId: frame_id,
                  patch: { name: 'LatePackageWrite' },
                  actor: helpers.actorFrom('Tester'),
                }),
              () =>
                doop.operation('late-op', () =>
                  runCanvasWrite(canvasId, {
                    type: 'frame-meta',
                    frameId: frame_id,
                    patch: { name: 'LateOperation' },
                    actor: helpers.actorFrom('Tester'),
                  }),
                ),
              () => doop.ensureElementId(frame_id, 'body > h1', 'Tester'),
              () => Promise.resolve().then(() => doop.broadcast(canvasId, { late: true })),
              () =>
                runCanvasWrite(canvasId, {
                  type: 'frame-meta',
                  frameId: frame_id,
                  patch: { name: 'LateDirectWrite' },
                  actor: helpers.actorFrom('Tester'),
                }),
            ]) {
              try {
                await attempt()
                lateErrors.push('unexpectedly succeeded')
              } catch (error) {
                lateErrors.push(error)
              }
            }
            finishedLate()
            return answer()
          },
        )
      },
    })

    await connected()
    const res = await call('late_write', { frame_id: frameId })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('took longer than 80 ms')
    expect(store.getFrame(frameId)!.name).toBe('Home')

    /* now let the slow service answer after the tool was already stopped */
    resume()
    await lateDone
    expect(lateErrors).toHaveLength(5)
    for (const error of lateErrors) expect(error).toBeInstanceOf(WriteRefusedError)
    expect(store.getFrame(frameId)!.name).toBe('Home')
    expect(persisted.saveFrame).not.toHaveBeenCalled()
  })
})
