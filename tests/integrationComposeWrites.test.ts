import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FrameCompose } from '../server/extensions.ts'
import type { Actor } from '../shared/types.ts'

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
}))
vi.mock('../server/fonts.ts', () => ({ fontsForCanvas: () => [] }))
/* the stream idle sweep is a module-level interval: the clock is faked before actions.ts loads */
vi.useFakeTimers({ now: 1_000_000 })
const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')
const { composeFramesThrough, composedHtml } = await import('../server/frameCompose.ts')
const { heldForms } = await import('../server/inlineData.ts')

/**
 * A package's part of a frame (spec: integration packages, Frame pipeline) as frames are written:
 * a package is handed whole documents only, so nothing composes its part into a frame an agent is
 * still streaming in, wherever the server composes it.
 */

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Claude', kind: 'agent', color: '#e5533c' }
const BADGE = '<i data-badge></i>'

/** Every document `apply` was handed. */
let handed: string[]

/** A package that puts a badge at the end of the body of every frame, and refuses a document
 *  cut off before its end, as one that parses what it is handed might. */
const badge: FrameCompose = {
  frameData: () => 'badge',
  apply: (html) => {
    handed.push(html)
    if (!html.includes('</html>')) throw new Error('a cut-off document')
    return html.includes(BADGE) ? html : html.replace('</body>', `${BADGE}</body>`)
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
    expect(composedHtml(done, done.html)).toContain(`${BADGE}</body>`)
    expect(error).not.toHaveBeenCalled()
  })
})
