import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type Anthropic from '@anthropic-ai/sdk'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
      'paint_frame',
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
  extensions.push(module.default({ ...fixtureApi.api, db }), painter)
  fixtureApi.accept()
}, 30_000)

afterAll(async () => {
  extensions.splice(extensions.length - 2, 2)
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
    expect(byName.get('get_fixture_note')?.input_schema.required).toBeUndefined()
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
    expect(answer(await exec(state, 'get_fixture_note', {}))).toEqual({
      canvas_id: workId,
      text: 'Ship it',
      user_id: KEVIN,
    })
    /* a run nobody asked for (an automation) works for the account it is billed to */
    const billed = await exec(resident.newRunState({ payerId: 'payer' }), 'fixture_note', { text: 'Nightly' })
    expect(answer(billed)).toMatchObject({ user_id: 'payer', agent: AGENT })
  })

  it('refuses input the tool does not take, before the tool runs', async () => {
    const state = resident.newRunState({ requesterId: KEVIN })
    for (const input of [{ text: 42 }, { text: '   ' }, {}]) {
      const refused = await exec(state, 'fixture_note', input)
      expect(refused.error, JSON.stringify(input)).toBe(true)
      expect(refused.text).toMatch(/^Invalid arguments for fixture_note: text: /)
    }
    expect(answer(await exec(state, 'get_fixture_note', {}))).toMatchObject({ text: null })
    expect(resident.deliveredWork(state)).toBe(false)
  })

  it('reads a canvas the person who asked can view, and changes only its own', async () => {
    await exec(resident.newRunState({ requesterId: ANA }), 'fixture_note', { text: 'Brand' }, sharedId)
    const state = resident.newRunState({ requesterId: KEVIN })
    expect(answer(await exec(state, 'get_fixture_note', { canvas_id: sharedId }))).toMatchObject({ text: 'Brand' })
    const edit = await exec(state, 'fixture_note', { canvas_id: sharedId, text: 'Mine' })
    expect(edit).toMatchObject({ error: true, text: expect.stringContaining(`canvas ${sharedId} is only for reading`) })
    for (const [name, input] of [
      ['get_fixture_note', { canvas_id: privateId }],
      ['fixture_note', { canvas_id: privateId, text: 'Mine' }],
    ] as const) {
      const refused = await exec(state, name, input)
      expect(refused, name).toMatchObject({
        error: true,
        text: `Error: no canvas with id ${privateId} that the person you work for can view`,
      })
    }
    expect(
      answer(await exec(resident.newRunState({ requesterId: ANA }), 'get_fixture_note', {}, sharedId)),
    ).toMatchObject({ text: 'Brand' })
  })

  it('counts a write that took as delivered work, and a read or a refusal as none', async () => {
    const state = resident.newRunState({ requesterId: KEVIN })
    await exec(state, 'get_fixture_note', {})
    await exec(state, 'fixture_note', { canvas_id: privateId, text: 'Refused' })
    expect(resident.deliveredWork(state)).toBe(false)
    await exec(state, 'fixture_note', { text: 'Done' })
    expect(resident.deliveredWork(state)).toBe(true)
  })

  it('asks the run to look at a frame a tool wrote, and hands back its pictures', async () => {
    const state = resident.newRunState({ requesterId: KEVIN, vision: true })
    const painted = await exec(state, 'paint_frame', { frame_id: frameId, heading: 'Pools' })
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
    expect(names).toEqual(expect.arrayContaining(['fixture_note', 'get_fixture_note', 'get_linear_issue']))
    /* a model API takes no annotations: the tool is as Doop's are */
    expect(Object.keys(seen[0]!.tools.find((tool) => tool.name === 'fixture_note')!)).toEqual([
      'name',
      'description',
      'input_schema',
    ])
    const system = seen[0]!.system.map((block) => block.text).join('\n\n')
    expect(system).toContain('# Integration tools')
    expect(system).toContain(GUIDE_LINE)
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
        await req.execute(call('get_fixture_note', {}))
        return { success: true, text: 'Read the note.' }
      }),
    })
    expect(card.failureReason).toMatch(/finished without changing/)
  })
})
