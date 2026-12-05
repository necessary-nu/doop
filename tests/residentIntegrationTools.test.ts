import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type Anthropic from '@anthropic-ai/sdk'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AgentTurnRequest } from '../server/agentModel.ts'
import type { ServerExtension } from '../server/extensions.ts'
import type { LocalHarnessRequest } from '../server/localAgentRuns.ts'
import type { AgentTask } from '../shared/types.ts'

/**
 * The integrations' MCP tools in a Doop Agent run (spec: .context/specs/integration-packages.md, MCP tools): the
 * fixture package (tests/fixtures/integrations/fixture/server.js, on a database of its own here) and the built-in
 * Linear, offered to the run's model, checked, called for the run's reader on the run's canvas, and counted as its
 * work; on the API path and the desktop harness alike.
 */

const mocks = vi.hoisted(() => ({ pickModel: vi.fn() }))

vi.mock('../server/db/persist.ts', () => ({
  refreshAssetRefs: () => {},
  saveCanvas: () => {},
  saveFrame: () => {},
  saveFrameNow: async () => {},
  saveFrameVersion: () => {},
  deleteFrame: () => {},
  saveTask: () => {},
  saveFeedback: () => {},
  saveComment: () => {},
  saveActivity: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
}))
vi.mock('../server/agentModel.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/agentModel.ts')>()),
  pickModel: mocks.pickModel,
}))
vi.mock('../server/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/auth.ts')>()),
  isBanned: async () => false,
}))

const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')
const resident = await import('../server/resident.ts')
const { extensions } = await import('../server/extensions.ts')
const { integrationApi } = await import('../server/integrationApi.ts')
const { jsonSchemaOf } = await import('../server/agentToolShapes.ts')
const { runCanvasWrite } = await import('../server/canvasWrites.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')
const { PGlite } = await import('@electric-sql/pglite')
const { drizzle } = await import('drizzle-orm/pglite')
const { migrate } = await import('drizzle-orm/pglite/migrator')
const { enqueue } = await import('../server/propagation.ts')
const { noteFrameWritten, tracingFrameWrites, untraced } = await import('../server/frameWriteTrace.ts')
const { resultBlocks } = await import('../server/residentIntegrationTools.ts')
const { gatePropagation } = await import('./propagationGate.ts')
const { stubEnv, unstubAllEnvs } = await import('./envStub.ts')

type RunState = Parameters<typeof resident.execTool>[3]

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')
const KEVIN = 'kevin'
const ANA = 'ana'
const AGENT = roleName(DEFAULT_ROLE_ID)
const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`
const actor = () => actions.resolveActor({ name: AGENT, kind: 'agent' })
const person = (name: string) => actions.resolveActor({ name, kind: 'user' })

let calls = 0
const call = (name: string, input: Record<string, unknown>): Anthropic.ToolUseBlockParam => ({
  type: 'tool_use',
  id: `t${++calls}`,
  name,
  input,
})

function text(result: Anthropic.ToolResultBlockParam): string {
  const content = result.content
  if (typeof content === 'string') return content
  return (content ?? []).map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
}

/** One call of a run on `canvasId`: whether it failed, and its text. */
async function exec(state: RunState, name: string, input: Record<string, unknown>, canvasId = workId) {
  const result = await resident.execTool(call(name, input), canvasId, actor(), state)
  return { error: result.is_error === true, text: text(result), result }
}
/** The tool's own answer, its first block, as JSON. */
const answer = ({ result }: { result: Anthropic.ToolResultBlockParam }) => {
  const [first] = result.content as Anthropic.TextBlockParam[]
  return JSON.parse(first!.text) as Record<string, unknown>
}

/* a tool that writes a frame and answers a picture, as a package would through doop.runCanvasWrite */
const painter: ServerExtension = {
  id: 'painter',
  registerMcpTools(server, helpers) {
    server.registerTool(
      'painter_paint_frame',
      {
        title: 'Paint a frame',
        description: 'Write a heading into a frame, and answer a picture of it.',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        inputSchema: { frame_id: z.string(), heading: z.string(), agent_name: helpers.agentName },
      },
      async ({ frame_id, heading, agent_name }) => {
        const frame = store.getFrame(frame_id)
        if (!frame || !helpers.canvasFor(frame.canvasId, 'edit')) return helpers.err(`no frame ${frame_id}`)
        const actor = helpers.actorFrom(agent_name)
        await runCanvasWrite(frame.canvasId, {
          type: 'write-frame',
          frameId: frame_id,
          patch: { html: page(`<h1>${heading}</h1>`) },
          actor,
        })
        return {
          content: [
            { type: 'text' as const, text: `painted by ${actor.name}` },
            { type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' },
            { type: 'image' as const, data: 'PHN2Zz4=', mimeType: 'image/svg+xml' },
          ],
        }
      },
    )
  },
}

/* a tool that only reads, telling the test what it saw as it ran */
let onLook: (input: { frame_ids?: string[] }) => void = () => {}
const looker: ServerExtension = {
  id: 'looker',
  registerMcpTools(server, helpers) {
    server.registerTool(
      'looker_look',
      {
        title: 'Look at frames',
        description: 'Read frames, anywhere the person you work for can view.',
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        inputSchema: { frame_ids: z.array(z.string()).optional() },
      },
      (input) => {
        onLook(input)
        return helpers.text('looked')
      },
    )
    /* renames a frame, then never answers */
    server.registerTool(
      'looker_hang',
      {
        title: 'Rename and hang',
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        inputSchema: { frame_id: z.string() },
      },
      async ({ frame_id }, extra) => {
        hangSignals.push(extra.signal)
        await runCanvasWrite(workId, { type: 'frame-meta', frameId: frame_id, patch: { name: 'Hung' }, actor: actor() })
        return new Promise<never>(() => {})
      },
    )
    /* rename a frame if asked, then wait for the test (`waiting`) before answering: one tool marked read-only (an
       element-id stamp is a write such a tool makes), one not */
    for (const [name, readOnlyHint] of [
      ['looker_note', true],
      ['looker_edit', false],
    ] as const)
      server.registerTool(
        name,
        {
          title: name,
          annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
          inputSchema: { frame_id: z.string().optional() },
        },
        async ({ frame_id }) => {
          if (frame_id)
            await runCanvasWrite(workId, { type: 'frame-meta', frameId: frame_id, patch: { name }, actor: actor() })
          await waiting()
          return helpers.text('done')
        },
      )
  },
}
const hangSignals: AbortSignal[] = []
let waiting: () => Promise<void> = async () => {}

let client: InstanceType<typeof PGlite>
let workId: string
let frameId: string
let sharedId: string
let privateId: string

beforeAll(async () => {
  /* the fixture's database, migrated as the loader migrates it */
  client = new PGlite()
  const db = drizzle(client)
  await migrate(db, { migrationsFolder: path.join(FIXTURE, 'migrations'), migrationsTable: '__integration_fixture' })
  const module = (await import(pathToFileURL(path.join(FIXTURE, 'server.js')).href)) as {
    default: (doop: unknown) => ServerExtension
  }
  const fixtureApi = integrationApi('fixture')
  extensions.push(module.default({ ...fixtureApi.api, db }), painter, looker)
  fixtureApi.accept()
}, 30_000)

afterAll(async () => {
  extensions.splice(extensions.length - 3, 3)
  await client?.close()
})

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  mocks.pickModel.mockReset()
  workId = store.createCanvas('Work', KEVIN).id
  frameId = actions.createFrame(
    workId,
    { name: 'Home', width: 390, height: 844, html: page('<h1>Home</h1>'), x: 0, y: 0 },
    person('Kevin'),
  )!.id
  sharedId = store.createCanvas('Ana shared', ANA).id
  store.getCanvas(sharedId)!.linkAccess = 'view'
  privateId = store.createCanvas('Ana private', ANA).id
})

describe("a run's integration tools", () => {
  it('offers the fixture’s tools and a built-in’s, their parameters converted as the run’s own are', () => {
    const tools = resident.runTools(workId, actor(), resident.newRunState({ requesterId: KEVIN }))
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    /* the MCP call context: the run's name is its role, and its canvas the one it works on */
    const note = byName.get('fixture_note')!
    expect(note.description).toBe("Write a canvas's fixture note, replacing the one it had.")
    expect(note.input_schema).toMatchObject({
      properties: { canvas_id: { type: 'string' }, text: { type: 'string', minLength: 1, maxLength: 200 } },
      required: ['text'],
    })
    expect(Object.keys(note.input_schema.properties ?? {})).toEqual(['canvas_id', 'text'])
    expect(byName.get('fixture_get_note')?.input_schema.required).toBeUndefined()
    expect(byName.get('get_linear_issue')?.input_schema).toEqual(
      jsonSchemaOf(z.object({ id: z.string().trim().min(1).max(100) })),
    )
    /* after Doop's own, which keep their names */
    expect(tools.slice(0, resident.RESIDENT_TOOLS.length)).toEqual(resident.RESIDENT_TOOLS)
  })

  it('runs a call for the run: its canvas, the person who asked, its role', async () => {
    const state = resident.newRunState({ requesterId: KEVIN, payerId: 'payer' })
    const written = await exec(state, 'fixture_note', { text: '  Ship it  ' })
    expect(written.error, written.text).toBe(false)
    expect(answer(written)).toEqual({ canvas_id: workId, text: 'Ship it', user_id: KEVIN, agent: AGENT })
    expect(answer(await exec(state, 'fixture_get_note', {}))).toEqual({
      canvas_id: workId,
      text: 'Ship it',
      user_id: KEVIN,
    })
    /* a run nobody asked for (an automation) works for the account it is billed to (when that account can edit the canvas) */
    store.getCanvas(workId)!.memberIds = ['payer']
    const billed = await exec(resident.newRunState({ payerId: 'payer' }), 'fixture_note', { text: 'Nightly' })
    expect(billed.error, billed.text).toBe(false)
    expect(answer(billed)).toMatchObject({ user_id: 'payer', agent: AGENT })
    /* a reader without edit access on the canvas is refused */
    const denied = await exec(resident.newRunState({ requesterId: ANA }), 'fixture_note', { text: 'Nope' })
    expect(denied.error).toBe(true)
  })

  it('refuses input the tool does not take, before the tool runs', async () => {
    const state = resident.newRunState({ requesterId: KEVIN })
    for (const input of [{ text: 42 }, { text: '   ' }, {}]) {
      const refused = await exec(state, 'fixture_note', input)
      expect(refused.error, JSON.stringify(input)).toBe(true)
      expect(refused.text).toMatch(/^Invalid arguments for fixture_note: text: /)
    }
    expect(answer(await exec(state, 'fixture_get_note', {}))).toMatchObject({ text: null })
    expect(resident.deliveredWork(state)).toBe(false)
  })

  it('reads a canvas the person who asked can view, and changes only its own', async () => {
    await exec(resident.newRunState({ requesterId: ANA }), 'fixture_note', { text: 'Brand' }, sharedId)
    const state = resident.newRunState({ requesterId: KEVIN })
    expect(answer(await exec(state, 'fixture_get_note', { canvas_id: sharedId }))).toMatchObject({ text: 'Brand' })
    const edit = await exec(state, 'fixture_note', { canvas_id: sharedId, text: 'Mine' })
    expect(edit).toMatchObject({ error: true, text: expect.stringContaining(`canvas ${sharedId} is only for reading`) })
    for (const [name, input] of [
      ['fixture_get_note', { canvas_id: privateId }],
      ['fixture_note', { canvas_id: privateId, text: 'Mine' }],
    ] as const) {
      const refused = await exec(state, name, input)
      expect(refused, name).toMatchObject({
        error: true,
        text: `Error: no canvas with id ${privateId} that the person you work for can view`,
      })
    }
    expect(
      answer(await exec(resident.newRunState({ requesterId: ANA }), 'fixture_get_note', {}, sharedId)),
    ).toMatchObject({ text: 'Brand' })
  })

  it('counts a write that took as delivered work, and a read or a refusal as none', async () => {
    const state = resident.newRunState({ requesterId: KEVIN })
    await exec(state, 'fixture_get_note', {})
    await exec(state, 'fixture_note', { canvas_id: privateId, text: 'Refused' })
    expect(resident.deliveredWork(state)).toBe(false)
    await exec(state, 'fixture_note', { text: 'Done' })
    expect(resident.deliveredWork(state)).toBe(true)
  })

  it('keeps a write only when the tool answers what its outputSchema declares', async () => {
    const state = resident.newRunState({ requesterId: KEVIN })
    const kept = await exec(state, 'fixture_rename_frame', { frame_id: frameId, name: 'Kept' })
    expect(kept.error, kept.text).toBe(false)
    expect(store.getFrame(frameId)!.name).toBe('Kept')
    const refused = await exec(state, 'fixture_rename_frame', { frame_id: frameId, name: 'Lost', answer: 'otherwise' })
    expect(refused).toMatchObject({
      error: true,
      text: 'fixture_rename_frame answered structuredContent that does not match its outputSchema (name: Invalid input: expected string, received number): nothing it changed on the canvas was kept',
    })
    expect(store.getFrame(frameId)!.name).toBe('Kept')
  })

  it('loads and holds every other canvas a call names that the person can view, as MCP does', async () => {
    const otherId = store.createCanvas('Ana other', ANA).id
    store.getCanvas(otherId)!.linkAccess = 'view'
    const frameOn = (canvas: string) =>
      actions.createFrame(
        canvas,
        { name: 'F', width: 100, height: 100, html: page('<p>f</p>'), x: 0, y: 0 },
        person('Ana'),
      )!.id
    const named = [frameOn(sharedId), frameOn(otherId), frameOn(privateId)]
    const load = vi.spyOn(store, 'load')
    const held: string[] = []
    const hold = vi.spyOn(store, 'hold')
    onLook = () => held.push(...hold.mock.calls.map(([id]) => id))
    try {
      const looked = await exec(resident.newRunState({ requesterId: KEVIN }), 'looker_look', { frame_ids: named })
      expect(looked.text).toBe('looked')
      expect(load.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining([sharedId, otherId]))
      expect(held).toEqual(expect.arrayContaining([sharedId, otherId]))
      expect(held).not.toContain(privateId)
    } finally {
      load.mockRestore()
      hold.mockRestore()
      onLook = () => {}
    }
  })

  describe('what a call counts as the run’s', () => {
    let otherId: string
    let release = () => {}
    beforeEach(() => {
      otherId = actions.createFrame(
        workId,
        { name: 'Other', width: 390, height: 844, html: page('<h1>Other</h1>'), x: 500, y: 0 },
        person('Kevin'),
      )!.id
      const held = new Promise<void>((resolve) => (release = resolve))
      waiting = () => held
    })
    afterEach(() => {
      release()
      waiting = async () => {}
    })

    /** `tool` called, with a person renaming the other frame while it runs */
    async function callWhileAPersonWrites(state: RunState, tool: string, input: Record<string, unknown>) {
      const called = exec(state, tool, input)
      await new Promise((resolve) => setTimeout(resolve, 20))
      await runCanvasWrite(workId, {
        type: 'frame-meta',
        frameId: otherId,
        patch: { name: 'Renamed' },
        actor: person('Kevin'),
      })
      release()
      return called
    }

    it('notes only the frames the call itself wrote, never another writer’s meanwhile', async () => {
      const state = resident.newRunState({ requesterId: KEVIN, vision: true })
      const edited = await callWhileAPersonWrites(state, 'looker_edit', { frame_id: frameId })
      expect(edited.text).toContain('done')
      expect(store.getFrame(otherId)!.name).toBe('Renamed')
      expect(resident.uncheckedChanges(state, workId)).toEqual([{ frameIds: [frameId] }])
    })

    it('makes no delivered work of a read-only call, whatever was written meanwhile', async () => {
      const state = resident.newRunState({ requesterId: KEVIN, vision: true })
      await callWhileAPersonWrites(state, 'looker_note', {})
      expect(resident.uncheckedChanges(state, workId)).toEqual([])
      expect(resident.deliveredWork(state)).toBe(false)
    })

    it('makes no delivered work of what a read-only call writes itself', async () => {
      const state = resident.newRunState({ requesterId: KEVIN })
      release()
      expect((await exec(state, 'looker_note', { frame_id: frameId })).text).toContain('done')
      expect(store.getFrame(frameId)!.name).toBe('looker_note')
      expect(resident.deliveredWork(state)).toBe(false)
    })
  })

  it('stops a call past DOOP_INTEGRATIONS_TOOL_MS, undoing what it wrote', async () => {
    stubEnv('DOOP_INTEGRATIONS_TOOL_MS', '100')
    try {
      hangSignals.length = 0
      const started = Date.now()
      const hung = await exec(resident.newRunState({ requesterId: KEVIN }), 'looker_hang', { frame_id: frameId })
      expect(Date.now() - started).toBeLessThan(2000)
      expect(hung).toMatchObject({
        error: true,
        text: 'looker_hang took longer than 100 ms, so it was stopped: nothing it changed on the canvas was kept',
      })
      expect(store.getFrame(frameId)!.name).toBe('Home')
      expect(hangSignals[0]?.aborted).toBe(true)
    } finally {
      unstubAllEnvs()
    }
  })

  it('stops a call when its run is stopped', async () => {
    hangSignals.length = 0
    const stop = new AbortController()
    const state = resident.newRunState({ requesterId: KEVIN, stop: stop.signal })
    const hung = exec(state, 'looker_hang', { frame_id: frameId })
    await new Promise((resolve) => setTimeout(resolve, 30))
    stop.abort()
    expect(await hung).toMatchObject({
      error: true,
      text: 'looker_hang was stopped before it answered: nothing it changed on the canvas was kept',
    })
    expect(store.getFrame(frameId)!.name).toBe('Home')
    expect(hangSignals[0]?.aborted).toBe(true)
    expect(resident.deliveredWork(state)).toBe(false)
  })

  it('waits, as the run’s own reads do, for component changes queued on its canvas', async () => {
    const gate = gatePropagation()
    const settledFirst: boolean[] = []
    onLook = () => settledFirst.push(gate.open)
    try {
      enqueue('propagate', workId, ['a-component'], person('Kevin'))
      const look = exec(resident.newRunState({ requesterId: KEVIN }), 'looker_look', {})
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(settledFirst).toEqual([])
      gate.release()
      expect((await look).text).toBe('looked')
      expect(settledFirst).toEqual([true])
    } finally {
      gate.release()
      gate.restore()
      onLook = () => {}
    }
  })

  it('asks the run to look at a frame a tool wrote, and hands back its pictures', async () => {
    const state = resident.newRunState({ requesterId: KEVIN, vision: true })
    const painted = await exec(state, 'painter_paint_frame', { frame_id: frameId, heading: 'Pools' })
    expect(painted.error, painted.text).toBe(false)
    expect(store.getFrame(frameId)!.html).toContain('<h1>Pools</h1>')
    expect(resident.uncheckedChanges(state, workId)).toEqual([{ frameIds: [frameId] }])
    expect(painted.text).toContain(`painted by ${AGENT}`)
    expect(painted.text).toContain(`Still to check before you finish: screenshot_frame "Home" (${frameId})`)
    const blocks = painted.result.content as Anthropic.ToolResultBlockParam['content'] & unknown[]
    expect(blocks).toContainEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
    })
    expect(painted.text).toContain('[left out: a image/svg+xml image; a Doop Agent run reads text and PNG, JPEG, GIF')
  })

  it('guards prototype keys in checkedCall and supports async inputSchema refinements', async () => {
    const ext: ServerExtension = {
      id: 'asyncchk',
      registerMcpTools(server, helpers) {
        server.registerTool(
          'asyncchk_go',
          {
            title: 'Async check',
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
            inputSchema: z.object({
              value: z.string().refine(async (v) => {
                await Promise.resolve()
                if (v === 'explode') throw new Error('refinement crashed')
                return v !== 'bad'
              }, 'must not be bad'),
            }),
          },
          ({ value }) => helpers.text(`ok:${value}`),
        )
      },
    }
    extensions.push(ext)
    try {
      const state = resident.newRunState({ requesterId: KEVIN })
      /* prototype-key null values never crash checkedCall */
      const proto = await exec(state, 'asyncchk_go', { value: 'good', toString: null, constructor: null })
      expect(proto.error, proto.text).toBe(false)
      expect(proto.text).toBe('ok:good')

      const bad = await exec(state, 'asyncchk_go', { value: 'bad' })
      expect(bad.error).toBe(true)
      expect(bad.text).toContain('Invalid arguments for asyncchk_go')
      expect(bad.text).toContain('must not be bad')

      const crashed = await exec(state, 'asyncchk_go', { value: 'explode' })
      expect(crashed.error).toBe(true)
      expect(crashed.text).toContain('refinement crashed')
    } finally {
      extensions.splice(extensions.indexOf(ext), 1)
    }
  })

  it('preserves object-level Zod modifiers (.strict, .catchall, .describe) in the resident JSON schema', () => {
    const ext: ServerExtension = {
      id: 'strictmod',
      registerMcpTools(server, helpers) {
        server.registerTool(
          'strictmod_strict',
          {
            title: 'Strict tool',
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
            inputSchema: z
              .strictObject({ canvas_id: z.string(), agent_name: helpers.agentName, label: z.string() })
              .describe('Strict params'),
          },
          () => helpers.text('ok'),
        )
        server.registerTool(
          'strictmod_catchall',
          {
            title: 'Catchall tool',
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
            inputSchema: z.object({ label: z.string() }).catchall(z.number()),
          },
          () => helpers.text('ok'),
        )
      },
    }
    extensions.push(ext)
    try {
      const tools = resident.runTools(workId, actor(), resident.newRunState({ requesterId: KEVIN }))
      const strictTool = tools.find((tool) => tool.name === 'strictmod_strict')!
      expect(strictTool.input_schema).toMatchObject({
        additionalProperties: false,
        description: 'Strict params',
      })
      const catchallTool = tools.find((tool) => tool.name === 'strictmod_catchall')!
      expect(catchallTool.input_schema).toMatchObject({
        additionalProperties: { type: 'number' },
      })
    } finally {
      extensions.splice(extensions.indexOf(ext), 1)
    }
  })

  it('falls back safely in resultBlocks when structuredContent is circular or contains BigInt', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(resultBlocks({ content: [], structuredContent: circular })).toEqual([
      { type: 'text', text: '(unserializable structuredContent)' },
    ])
    expect(resultBlocks({ content: [], structuredContent: { n: 1n } })).toEqual([
      { type: 'text', text: '(unserializable structuredContent)' },
    ])
  })

  it('undoes writes when reading result.isError/content throws, and appends stillToCheck on isError after a committed frame edit', async () => {
    const ext: ServerExtension = {
      id: 'rescheck',
      registerMcpTools(server, helpers) {
        server.registerTool(
          'rescheck_getter_throw',
          {
            title: 'Throwing result getter',
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
            inputSchema: { frame_id: z.string() },
          },
          async ({ frame_id }) => {
            await runCanvasWrite(workId, {
              type: 'frame-meta',
              frameId: frame_id,
              patch: { name: 'ShouldUndo' },
              actor: helpers.actorFrom('Tester'),
            })
            return {
              content: [],
              get isError(): boolean {
                throw new Error('isError getter threw')
              },
            }
          },
        )
        server.registerTool(
          'rescheck_partial_err',
          {
            title: 'Partial error after write',
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
            inputSchema: { frame_id: z.string() },
          },
          async ({ frame_id }) => {
            await runCanvasWrite(workId, {
              type: 'frame-meta',
              frameId: frame_id,
              patch: { name: 'CommittedBeforeErr' },
              actor: helpers.actorFrom('Tester'),
            })
            return { isError: true, content: [{ type: 'text' as const, text: 'failed after writing' }] }
          },
        )
      },
    }
    extensions.push(ext)
    try {
      const state1 = resident.newRunState({ requesterId: KEVIN, vision: true })
      const threw = await exec(state1, 'rescheck_getter_throw', { frame_id: frameId })
      expect(threw.error).toBe(true)
      expect(threw.text).toContain('isError getter threw')
      expect(store.getFrame(frameId)!.name).toBe('Home')
      expect(resident.uncheckedChanges(state1, workId)).toEqual([])

      const state2 = resident.newRunState({ requesterId: KEVIN, vision: true })
      const partial = await exec(state2, 'rescheck_partial_err', { frame_id: frameId })
      expect(partial.error).toBe(true)
      expect(store.getFrame(frameId)!.name).toBe('CommittedBeforeErr')
      expect(resident.uncheckedChanges(state2, workId)).toEqual([{ frameIds: [frameId] }])
      expect(partial.text).toContain('failed after writing')
      expect(partial.text).toContain(
        `Still to check before you finish: screenshot_frame "CommittedBeforeErr" (${frameId})`,
      )
    } finally {
      extensions.splice(extensions.indexOf(ext), 1)
    }
  })

  it('leaves out a package tool colliding with an MCP-only Doop tool name like get_frame', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ext: ServerExtension = {
      id: 'get',
      registerMcpTools(server, helpers) {
        server.registerTool(
          'get_frame',
          { title: 'Mine', annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
          () => helpers.text('mine'),
        )
        server.registerTool(
          'get_widget',
          { title: 'Widget', annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
          () => helpers.text('widget'),
        )
      },
    }
    extensions.push(ext)
    try {
      const names = resident.runTools(workId, actor(), resident.newRunState({ requesterId: KEVIN })).map((t) => t.name)
      expect(names).toContain('get_widget')
      expect(names).not.toContain('get_frame')
    } finally {
      extensions.splice(extensions.indexOf(ext), 1)
      error.mockRestore()
    }
  })

  it('keeps untraced background work out of tracingFrameWrites', async () => {
    const { written } = await tracingFrameWrites(async () => {
      noteFrameWritten('direct-frame')
      untraced(() => noteFrameWritten('background-frame'))
    })
    expect([...written]).toEqual(['direct-frame'])
  })
})

let cardCount = 0
/** A card for the default agent on the work canvas, run by `model` until it ends or fails. */
async function runCard(model: unknown): Promise<AgentTask> {
  const id = `card-${++cardCount}`
  const card: AgentTask = {
    id,
    agentName: '',
    color: '#000',
    status: 'leave a note for the team',
    startedAt: 1000,
    queuedBy: 'Kevin',
    queuedByUserId: KEVIN,
    stage: 0,
  }
  actions.hydrateLogs({
    tasks: new Map([[workId, [card]]]),
    feedback: new Map(),
    comments: new Map(),
    activity: new Map(),
    decisions: new Map(),
    proposals: new Map(),
  })
  mocks.pickModel.mockResolvedValue(model)
  resident.onFeedback(workId)
  const settled = () => actions.getTasks(workId).find((t) => t.id === id)
  await vi.waitFor(() => expect(settled()?.endedAt ?? settled()?.failedAt).toBeDefined(), { timeout: 5000 })
  return settled()!
}

const GUIDE_LINE = '- Fixture: fixture_note leaves a canvas one note'

describe('a run with integration tools', () => {
  it('gives the API path the tools and their guide lines, and finishes on an integration write', async () => {
    const seen: AgentTurnRequest[] = []
    const turns = [[call('fixture_note', { text: 'From the API' })], []]
    const card = await runCard({
      provider: 'anthropic-key',
      label: 'Claude (sonnet)',
      userId: KEVIN,
      run: vi.fn(async (req: AgentTurnRequest) => {
        seen.push(req)
        const blocks = turns[seen.length - 1] ?? []
        return {
          stop_reason: blocks.length ? 'tool_use' : 'end_turn',
          content: blocks.length ? blocks : [{ type: 'text', text: 'Left the note.' }],
        }
      }),
    })
    expect([card.failureReason, card.endedAt]).toEqual([undefined, expect.any(Number)])
    const names = seen[0]!.tools.map((tool) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['fixture_note', 'fixture_get_note', 'get_linear_issue']))
    /* a model API takes no annotations: the tool is as Doop's are */
    expect(Object.keys(seen[0]!.tools.find((tool) => tool.name === 'fixture_note')!)).toEqual([
      'name',
      'description',
      'input_schema',
    ])
    const system = seen[0]!.system.map((block) => block.text).join('\n\n')
    expect(system).toContain('# Integration tools')
    expect(system).toContain(GUIDE_LINE)
    expect(system).toContain('get_component_preview → screenshot_component')
    expect(system).toContain('get_frame → get_frame_html')
    expect(system).toContain('get_frame_screenshot → screenshot_frame')
    const result = seen[1]!.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block): block is Anthropic.ToolResultBlockParam => block.type === 'tool_result')
    expect(answer({ result: result! })).toMatchObject({ text: 'From the API', user_id: KEVIN })
  })

  it('gives the desktop harness the tools with their titles and annotations', async () => {
    let request: LocalHarnessRequest | undefined
    const card = await runCard({
      provider: 'claude-local',
      label: 'Claude CLI (sonnet)',
      userId: KEVIN,
      run: vi.fn(),
      runHarness: vi.fn(async (req: LocalHarnessRequest) => {
        request = req
        await req.execute(call('fixture_note', { text: 'From the desktop' }))
        return { success: true, text: 'Left the note.' }
      }),
    })
    expect([card.failureReason, card.endedAt]).toEqual([undefined, expect.any(Number)])
    expect(request!.tools.find((tool) => tool.name === 'fixture_note')).toMatchObject({
      title: 'Leave the fixture note',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    })
    expect(request!.tools.map((tool) => tool.name)).toContain('get_linear_issue')
    expect(request!.system).toContain(GUIDE_LINE)
  })

  it('fails a card whose run only read through an integration', async () => {
    const card = await runCard({
      provider: 'claude-local',
      label: 'Claude CLI (sonnet)',
      userId: KEVIN,
      run: vi.fn(),
      runHarness: vi.fn(async (req: LocalHarnessRequest) => {
        await req.execute(call('fixture_get_note', {}))
        return { success: true, text: 'Read the note.' }
      }),
    })
    expect(card.failureReason).toMatch(/finished without changing/)
  })

  it('hands a desktop harness’s stop to a call in flight, so the harness can close', async () => {
    hangSignals.length = 0
    let stopped: Anthropic.ToolResultBlockParam | undefined
    await runCard({
      provider: 'claude-local',
      label: 'Claude CLI (sonnet)',
      userId: KEVIN,
      run: vi.fn(),
      runHarness: vi.fn(async (req: LocalHarnessRequest) => {
        const closing = new AbortController()
        const hung = req.execute(call('looker_hang', { frame_id: frameId }), closing.signal)
        await vi.waitFor(() => expect(hangSignals).toHaveLength(1))
        closing.abort()
        stopped = await hung
        return { success: true, text: 'Stopped.' }
      }),
    })
    expect(stopped).toMatchObject({ is_error: true })
    expect(text(stopped!)).toBe('looker_hang was stopped before it answered: nothing it changed on the canvas was kept')
    expect(hangSignals[0]?.aborted).toBe(true)
  })
})
