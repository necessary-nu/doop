import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FrameCompose } from '../server/extensions.ts'
import type { Actor, ServerMessage } from '../shared/types.ts'

/* persistence is not under test: what the server composes into a frame as it is written is */
vi.mock('../server/db/persist.ts', () => ({
  saveTask: () => {},
  saveActivity: () => {},
  saveCanvas: () => {},
  refreshAssetRefs: () => {},
  saveFrame: () => {},
  saveFrameNow: async () => {},
  saveFrameVersion: () => {},
  deleteFrame: () => {},
  frameWritePending: () => false,
  saveFeedback: () => {},
  saveComment: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
  saveComponent: () => {},
  deleteComponent: () => {},
  saveToken: () => {},
}))
vi.mock('../server/fonts.ts', () => ({ fontsForCanvas: () => [] }))
/* the stream idle sweep is a module-level interval: the clock is faked before actions.ts loads */
vi.useFakeTimers({ now: 1_000_000 })
const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')
const { composeFramesThrough, composedHtml } = await import('../server/frameCompose.ts')
const { heldForms } = await import('../server/inlineData.ts')
const { compactFrameHtml, createComponentFromElement, createComponentFromHtml } =
  await import('../server/componentActions.ts')
const { integrationApi } = await import('../server/integrationApi.ts')
const { WriteRefusedError } = await import('../server/writeRefusal.ts')
const { clientMessageSchema } = await import('../shared/roomSchemas.ts')

/**
 * A package's part of a frame (spec: integration packages, Frame pipeline) as frames are written:
 * a package is handed whole documents only, so nothing composes its part into a frame an agent is
 * still streaming in, wherever the server composes it.
 */

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Claude', kind: 'agent', color: '#e5533c' }
const BADGE = '<meta data-badge>'

/** Every document `apply` was handed. */
let handed: string[]

/** A package that puts a badge at the end of the head of every frame, and refuses a document
 *  cut off before its end, as one that parses what it is handed might. */
const badge: FrameCompose = {
  frameData: () => 'badge',
  apply: (html) => {
    handed.push(html)
    if (!html.includes('</html>')) throw new Error('a cut-off document')
    return html.includes(BADGE) ? html : html.replace('</head>', `${BADGE}</head>`)
  },
  strip: (html) => html.replace(BADGE, ''),
}

beforeEach(() => {
  handed = []
  actions.wire(
    () => {},
    () => {},
  )
  composeFramesThrough(() => [{ id: 'badge', compose: badge }])
})

afterEach(() => {
  composeFramesThrough(() => [])
  vi.restoreAllMocks()
})

describe('a frame made from another', () => {
  /** each frame's words swapped in, as a translation would be: frame id → [source text, shown text] */
  const swaps = new Map<string, [string, string]>()
  /** the frame id each `strip` was handed */
  let strippedAs: string[]

  /** A package that swaps a frame's text for its own and marks nothing, so taking its part out
   *  needs the data of the frame the document was composed for. */
  const translating: FrameCompose = {
    frameData: (_canvasId, frameId) => swaps.get(frameId),
    apply: (html, data) => {
      const [from, to] = data as [string, string]
      return html.replace(from, to)
    },
    strip: (html, frameId) => {
      strippedAs.push(frameId)
      const swap = swaps.get(frameId)
      return swap ? html.replace(swap[1], swap[0]) : html
    },
  }

  beforeEach(() => {
    swaps.clear()
    strippedAs = []
    composeFramesThrough(() => [{ id: 'translating', compose: translating }])
  })

  it('stores what a client that cannot compose duplicated without the source’s part', () => {
    const canvasId = store.createCanvas('Copies', 'ada').id
    const source = actions.createFrame(canvasId, { name: 'Hero', html: '<h1>Hello</h1>' }, user)!
    swaps.set(source.id, ['Hello', 'Bonjour'])
    /* what such a client was sent, and sends back as the copy */
    const composed = composedHtml(source, source.html)
    expect(composed).toContain('Bonjour')

    const copy = actions.createFrame(
      canvasId,
      { name: 'Hero copy', html: composed, copiedFrom: { from: { canvasId, frameId: source.id }, reason: 'frame' } },
      user,
    )!
    expect(store.getFrame(copy.id)!.html).toBe('<h1>Hello</h1>')
    expect(strippedAs.at(-1)).toBe(source.id)
  })

  it('hands strip no frame for a creation that names no source', () => {
    const canvasId = store.createCanvas('New frames', 'ada').id
    actions.createFrame(canvasId, { name: 'Fresh', html: '<h1>Fresh</h1>' }, user)
    expect(strippedAs).toEqual([''])
  })
})

describe('what a client that cannot compose sends back', () => {
  /** the frames a package shouts in: every `<h2>`'s text upper-cased, marked with the text it had */
  const loud = new Set<string>()
  const shouting: FrameCompose = {
    frameData: (_canvasId, frameId) => (loud.has(frameId) ? 'loud' : undefined),
    apply: (html) =>
      html.replace(
        /<h2((?:(?!data-shout)[^>])*)>([^<]*)<\/h2>/g,
        (_whole, attributes: string, text: string) =>
          `<h2${attributes} data-shout="${text}">${text.toUpperCase()}</h2>`,
      ),
    strip: (html) => html.replace(/<h2([^>]*) data-shout="([^"]*)"([^>]*)>[^<]*<\/h2>/g, '<h2$1$3>$2</h2>'),
  }
  const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

  beforeEach(() => {
    loud.clear()
    composeFramesThrough(() => [{ id: 'shouting', compose: shouting }])
  })

  it('makes no component revision of the package’s part in a main, and no override in an instance', () => {
    const canvasId = store.createCanvas('Mains', 'ada').id
    const main = actions.createFrame(
      canvasId,
      { name: 'Main', html: page('<div data-doop-id="card"><h2 data-doop-id="title">Title</h2></div>') },
      user,
    )!
    const { component } = createComponentFromElement(
      canvasId,
      { frameId: main.id, element: 'card', name: 'Card' },
      user,
    )
    const using = actions.createFrame(
      canvasId,
      { name: 'Using', html: page(`<doop-use component="${component.id}"></doop-use><p>note</p>`) },
      user,
    )!
    const compactBefore = compactFrameHtml(store.getFrame(using.id)!)
    loud.add(main.id).add(using.id)

    /* a native app saves each as it was sent: composed, with an edit of its own beside the part */
    for (const frame of [store.getFrame(main.id)!, store.getFrame(using.id)!]) {
      const sent = composedHtml(frame, frame.html)
      expect(sent).toContain('>TITLE</h2>')
      actions.updateFrame(frame.id, { html: sent.replace('</body>', '<p>added</p></body>') }, user)
    }

    const def = store.getComponents(canvasId).find((candidate) => candidate.id === component.id)!
    expect(def.rev).toBe(component.rev)
    expect(def.template).not.toContain('data-shout')
    expect(def.template).not.toContain('TITLE')
    expect(store.getFrame(main.id)!.html).not.toContain('data-shout')
    const compact = compactFrameHtml(store.getFrame(using.id)!)
    expect(compact).not.toContain('data-shout')
    expect(compact).not.toContain('TITLE')
    expect(compact).toBe(compactBefore.replace('</body>', '<p>added</p></body>'))
  })
})

describe('a write whose package strip fails', () => {
  it('is refused, nothing of it written, unless the writer took that part out itself', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken: FrameCompose = {
      frameData: () => undefined,
      apply: (html) => html,
      strip: () => {
        throw new Error('strip broke')
      },
    }
    composeFramesThrough(() => [{ id: 'broken', compose: broken }])
    const canvasId = store.createCanvas('Refused strips', 'ada').id
    const frame = actions.createFrame(canvasId, { name: 'Kept' }, user)!
    expect(() => actions.updateFrame(frame.id, { html: '<p>changed</p>' }, user)).toThrow(WriteRefusedError)
    expect(store.getFrame(frame.id)!.html).toBe('')
    expect(() => actions.createFrame(canvasId, { name: 'New', html: '<p>new</p>' }, user)).toThrow(WriteRefusedError)
    expect(store.getCanvas(canvasId)!.frames).toHaveLength(1)
    /* a browser that composes it ran its strip before it saved */
    actions.updateFrame(frame.id, { html: '<p>changed</p>' }, user, { stripped: new Set(['broken']) })
    expect(store.getFrame(frame.id)!.html).toBe('<p>changed</p>')
  })
})

describe('a stream of a document that carries a package’s part', () => {
  /** the fixture package's own transform (tests/fixtures/integrations/fixture/server.js) */
  interface FixtureTransform {
    apply(html: string, ids: string[]): string
    strip(html: string): string
  }
  const fixturePath = new URL('./fixtures/integrations/fixture/server.js', import.meta.url).href

  it('takes the part out at string level as the chunks arrive, one split across chunks once its end has come', async () => {
    const { apply, strip } = (await import(fixturePath)) as FixtureTransform
    const upper = new Map<string, string[]>()
    composeFramesThrough(() => [
      { id: 'fixture', compose: { frameData: (_canvasId, frameId) => upper.get(frameId), apply, strip } },
    ])
    const canvasId = store.createCanvas('Streamed parts', 'ada').id
    const frameId = actions.createFrame(canvasId, { name: 'Hero' }, user)!.id
    const source =
      '<!doctype html><html><head></head><body><h1 data-doop-id="title">Hello world</h1><p>after</p></body></html>'
    /* what an agent read with expand_components, streamed back cut inside the marked element */
    const composed = apply(source, ['title'])
    const cut = composed.indexOf('HELLO') + 3
    actions.appendFrameHtml(frameId, composed.slice(0, cut), agent, { start: true })
    /* its end has not arrived: left as it is, and the next chunk is joined to it as sent */
    expect(store.getFrame(frameId)!.html).toBe(composed.slice(0, cut))
    actions.appendFrameHtml(frameId, composed.slice(cut), agent, { done: true })
    expect(store.getFrame(frameId)!.html).toBe(source)
  })
  it('strips an integration’s part before expanding a streamed <doop-use> override', () => {
    const shouting: FrameCompose = {
      frameData: () => 'loud',
      apply: (html) =>
        html.replace(
          /<h2((?:(?!data-shout)[^>])*)>([^<]*)<\/h2>/g,
          (_whole, attributes: string, text: string) =>
            `<h2${attributes} data-shout="${text}">${text.toUpperCase()}</h2>`,
        ),
      strip: (html) => html.replace(/<h2([^>]*) data-shout="([^"]*)"([^>]*)>[^<]*<\/h2>/g, '<h2$1$3>$2</h2>'),
    }
    composeFramesThrough(() => [{ id: 'shouting', compose: shouting }])
    const canvasId = store.createCanvas('Streamed uses', 'ada').id
    const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`
    const { component } = createComponentFromHtml(
      canvasId,
      { name: 'Card', html: '<div class="card"><div data-doop-slot="body"></div></div>' },
      user,
    )
    const target = actions.createFrame(canvasId, { name: 'Target' }, user)!
    actions.appendFrameHtml(
      target.id,
      page(
        `<doop-use component="${component.id}"><template slot="body"><h2 data-shout="Custom">CUSTOM</h2></template></doop-use>`,
      ),
      agent,
      { start: true, done: true },
    )
    const stored = store.getFrame(target.id)!.html
    expect(stored).not.toContain('data-shout')
    expect(stored).not.toContain('CUSTOM')
    expect(stored).toContain('>Custom</h2>')
  })

  it('does not hand stored source to compose.strip when settling an idle stream', () => {
    const strip = vi.fn((html: string) => html)
    composeFramesThrough(() => [{ id: 'watcher', compose: { frameData: () => undefined, apply: (h) => h, strip } }])
    const canvasId = store.createCanvas('Idle settle', 'ada').id
    const frameId = actions.createFrame(canvasId, { name: 'Hero' }, user)!.id
    actions.appendFrameHtml(frameId, '<!doctype html><html><head></head><body><h1>Hi</h1>', agent, { start: true })
    strip.mockClear()
    const [idle] = actions.idleStreams(Date.now() + 60_000)
    expect(actions.settleStream(frameId, idle!.lastActivity)).toBe(true)
    expect(strip).not.toHaveBeenCalled()
  })
})

describe('what the room is sent of a stream', () => {
  afterEach(() => actions.tellSettledFramesTo(() => {}))

  it('marks its chunks as cut off, and says when it ends with nothing more to send', () => {
    const sent: ServerMessage[] = []
    const settled: { frameId: string; heal: boolean | undefined }[] = []
    actions.wire(
      (_canvasId, message) => sent.push(message),
      () => {},
    )
    actions.tellSettledFramesTo((_canvasId, frameId, heal) => settled.push({ frameId, heal }))
    const canvasId = store.createCanvas('Settled streams', 'ada').id
    const frameId = actions.createFrame(canvasId, { name: 'Hero' }, user)!.id
    actions.appendFrameHtml(frameId, '<!doctype html><html><head></head><body><h1>Hi</h1>', agent, { start: true })
    const chunk = [...sent]
      .reverse()
      .find((message) => message.type === 'frame:updated' && message.frame.id === frameId)
    expect(chunk && 'frame' in chunk && actions.isPartialDocument(chunk.frame)).toBe(true)
    expect(actions.isPartialDocument(store.getFrame(frameId)!)).toBe(false)
    expect(settled).toEqual([])

    /* the agent goes quiet and the stream closes as it stands: no change, so no frame is sent, but
       viewers sent its chunks are to get the healed document */
    const [idle] = actions.idleStreams(Date.now() + 60_000)
    const before = sent.length
    expect(actions.closeStream(frameId, idle!.lastActivity)).toBe(true)
    expect(sent.slice(before).filter((message) => message.type === 'frame:updated')).toEqual([])
    expect(settled).toEqual([{ frameId, heal: true }])
  })
})

describe('an agent one-shot rewrite played back as a reveal', () => {
  afterEach(() => actions.tellFrameWritesTo(() => []))

  it('queues onFrameWritten on commit before the reveal tick and does not double-fire on playback', async () => {
    const writes: { frameId: string; updatedAt: number }[] = []
    actions.tellFrameWritesTo(() => [
      {
        id: 'watcher',
        onFrameWritten: (change) => {
          if (!('deleted' in change)) writes.push({ frameId: change.frame.id, updatedAt: change.frame.updatedAt })
        },
      },
    ])
    const canvasId = store.createCanvas('Reveals', 'ada').id
    const frame = actions.createFrame(canvasId, { name: 'Hero', html: '<p>before</p>' }, user)!
    await vi.waitFor(() => expect(writes).toEqual([{ frameId: frame.id, updatedAt: frame.updatedAt }]))
    writes.length = 0

    /* large rewrite triggers startReveal instead of broadcasting frame:updated immediately */
    const first = actions.updateFrame(
      frame.id,
      {
        html: '<!doctype html><html><body><main><h1>Brand new layout</h1><p>Lots of content here</p></main></body></html>',
      },
      agent,
      { replace: true },
    )!
    const firstUpdatedAt = first.updatedAt
    await vi.waitFor(() => expect(writes).toEqual([{ frameId: frame.id, updatedAt: firstUpdatedAt }]))

    /* second rewrite while reveal is open updates openReveal without an immediate broadcast */
    const second = actions.updateFrame(
      frame.id,
      {
        html: '<!doctype html><html><body><section><h2>Second rewrite</h2><p>Different body</p></section></body></html>',
      },
      agent,
      { replace: true },
    )!
    const secondUpdatedAt = second.updatedAt
    await vi.waitFor(() =>
      expect(writes).toEqual([
        { frameId: frame.id, updatedAt: firstUpdatedAt },
        { frameId: frame.id, updatedAt: secondUpdatedAt },
      ]),
    )

    /* advancing through the entire playback must not re-fire onFrameWritten for the same version */
    vi.advanceTimersByTime(6_000)
    await Promise.resolve()
    expect(writes).toEqual([
      { frameId: frame.id, updatedAt: firstUpdatedAt },
      { frameId: frame.id, updatedAt: secondUpdatedAt },
    ])
  })
})

describe('a frame an agent streams into', () => {
  it('is composed without any package’s part until the stream is done', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const canvasId = store.createCanvas('Streams', 'ada').id
    const frameId = actions.createFrame(canvasId, { name: 'Hero' }, user)!.id
    actions.appendFrameHtml(frameId, '<!doctype html><html><head></head><body><h1>Hi</h1>', agent, { start: true })

    /* a render (renderDocument), MCP's get_frame with expand_components, the agent API, and the
       inline-data check of the next chunk all compose through composedHtml */
    const streaming = store.getFrame(frameId)!
    expect(composedHtml(streaming, streaming.html)).not.toContain(BADGE)
    expect(heldForms(streaming)).not.toContain(BADGE)
    expect(handed).toEqual([])

    actions.appendFrameHtml(frameId, '<p>more</p></body></html>', agent, { done: true })
    const done = store.getFrame(frameId)!
    expect(composedHtml(done, done.html)).toContain(`${BADGE}</head>`)
    expect(error).not.toHaveBeenCalled()
  })
})

describe('integrationApi.ensureElementId isolation', () => {
  it('runs detached so stamping never commits unrelated writes in an enclosing operation that fails', async () => {
    const canvasId = store.createCanvas('Detached stamps', 'ada').id
    const frameA = actions.createFrame(canvasId, { name: 'Frame A', html: '<p>A</p>' }, user)!
    const frameB = actions.createFrame(canvasId, { name: 'Frame B', html: '<h1>Title</h1>' }, user)!
    const { api } = integrationApi('test-pkg')

    await expect(
      api.operation('stamp-and-fail', async () => {
        await api.runCanvasWrite(canvasId, {
          type: 'frame-meta',
          frameId: frameA.id,
          patch: { name: 'Should Roll Back' },
          actor: user,
        })
        const stamped = await api.ensureElementId(frameB.id, 'body > h1', 'Ada')
        expect(stamped?.id).toMatch(/^[a-z0-9]{6}$/)
        throw new Error('abort outer operation')
      }),
    ).rejects.toThrow('abort outer operation')

    /* the unrelated rename in the enclosing operation rolled back; the element-id stamp stood */
    expect(store.getFrame(frameA.id)!.name).toBe('Frame A')
    expect(store.getFrame(frameB.id)!.html).toContain('data-doop-id=')
  })
})

describe('room join composesIntegrations schema bounds', () => {
  const baseJoin = { type: 'join', canvasId: 'c1', clientId: 'u1', name: 'Ada', kind: 'user' } as const

  it('rejects oversized lists or overly long integration ids', () => {
    expect(clientMessageSchema.safeParse({ ...baseJoin, composesIntegrations: ['fixture'] }).success).toBe(true)
    expect(
      clientMessageSchema.safeParse({
        ...baseJoin,
        composesIntegrations: Array.from({ length: 101 }, (_, i) => `pkg-${i}`),
      }).success,
    ).toBe(false)
    expect(clientMessageSchema.safeParse({ ...baseJoin, composesIntegrations: ['a'.repeat(65)] }).success).toBe(false)
  })
})
