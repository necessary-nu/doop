import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types.ts'
import type { FrameCompose } from '../server/extensions.ts'
import { composeFramesThrough, composedHtml, stampRender, storedHtml } from '../server/frameCompose.ts'
import { legacyFrame, restyledFrames, type SentFrames } from '../server/legacyFrames.ts'
import { store } from '../server/store.ts'
import { bumpStyle, integrationDependency, renderStamp, stampCurrent } from '../server/styleVersion.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/**
 * What the server does with each integration's `compose` (spec: Frame pipeline), without a
 * server: its part goes in after the canvas's, in `extensions` order, and comes out of every
 * write; what a render read of it is in the render's stamp; a restyle reaches the clients that
 * cannot compose with the frames whose document changed; and a hook that throws is skipped.
 */

const BODY = '<!doctype html><html><head></head><body><p>design</p></body></html>'

/** A compose that adds `<i data-<id>="<data>"></i>` at the end of the body, its data per frame in `data`. */
function marker(id: string, data: Map<string, string>): FrameCompose {
  const added = new RegExp(`<i data-${id}="[^"]*"></i>`, 'g')
  return {
    frameData: (_canvasId, frameId) => data.get(frameId),
    apply: (html, value) =>
      html.includes(`data-${id}=`) ? html : html.replace('</body>', `<i data-${id}="${String(value)}"></i></body>`),
    strip: (html) => html.replace(added, ''),
    renderKeys: (frame) => (data.has(frame.id) ? [`frame:${frame.id}`] : []),
  }
}

let canvas: Canvas
let first: Frame
let second: Frame
const alpha = new Map<string, string>()
const beta = new Map<string, string>()

beforeEach(() => {
  first = { id: 'first', canvasId: 'composed', name: 'First', html: BODY, updatedAt: 1, updatedBy: 'o' } as Frame
  second = { id: 'second', canvasId: 'composed', name: 'Second', html: BODY, updatedAt: 1, updatedBy: 'o' } as Frame
  canvas = { id: 'composed', ownerId: 'o', name: 'Composed', frames: [first, second], createdAt: 0, updatedAt: 0 }
  store.init([canvas])
  alpha.clear()
  beta.clear()
  composeFramesThrough(() => [
    { id: 'alpha', compose: marker('alpha', alpha) },
    { id: 'no-compose' },
    { id: 'beta', compose: marker('beta', beta) },
  ])
})

afterEach(() => {
  composeFramesThrough(() => [])
  unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('composing', () => {
  it('puts each integration’s part in after the canvas’s, in their order, for frames it has data for', () => {
    alpha.set(first.id, 'one')
    beta.set(first.id, 'two')
    expect(composedHtml(first, first.html)).toContain('<i data-alpha="one"></i><i data-beta="two"></i></body>')
    expect(composedHtml(second, second.html)).toBe(BODY)
  })

  it('hands an integration whole documents only, never one still streaming in', () => {
    alpha.set(first.id, 'one')
    expect(composedHtml(first, first.html, { partial: true })).toBe(BODY)
  })

  it.each([
    ['lean storage (the default)', undefined],
    ['DOOP_LEAN_FRAME_STORAGE=false', 'false'],
  ])('takes every part out of what is written, under %s', (_name, setting) => {
    stubEnv('DOOP_LEAN_FRAME_STORAGE', setting)
    alpha.set(first.id, 'one')
    beta.set(first.id, 'two')
    expect(storedHtml(first, composedHtml(first, first.html))).toBe(BODY)
  })

  it('skips a hook that throws, leaves the document as it was and says so once', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    alpha.set(first.id, 'one')
    composeFramesThrough(() => [
      {
        id: 'broken',
        compose: {
          frameData: () => 'anything',
          apply: () => {
            throw new Error('broken apply')
          },
          strip: () => undefined as unknown as string,
        },
      },
      { id: 'alpha', compose: marker('alpha', alpha) },
    ])
    const composed = composedHtml(first, first.html)
    expect(composed).toContain('<i data-alpha="one"></i>')
    expect(composedHtml(first, first.html)).toBe(composed)
    expect(storedHtml(first, composed)).toBe(BODY)
    expect(error.mock.calls.map(([message]) => String(message))).toEqual([
      '[integrations] broken compose failed:',
      '[integrations] broken strip failed:',
    ])
  })
})

describe('render stamps', () => {
  it('records the keys an integration read, so bumping one retires the render and nothing else does', () => {
    alpha.set(first.id, 'one')
    const stamp = stampRender(renderStamp(first), first)
    expect(stamp.dependencies).toContain(integrationDependency('alpha', 'frame:first'))
    bumpStyle(canvas.id, integrationDependency('alpha', 'frame:second'))
    bumpStyle(canvas.id, integrationDependency('beta', 'frame:first'))
    expect(stampCurrent(first, stamp)).toBe(true)
    bumpStyle(canvas.id, integrationDependency('alpha', 'frame:first'))
    expect(stampCurrent(first, stamp)).toBe(false)
  })
})

describe('restyling for clients that cannot compose', () => {
  let viewers: { sent: SentFrames }[]

  beforeEach(() => {
    viewers = [{ sent: new Map() }, { sent: new Map() }]
    for (const viewer of viewers) for (const f of canvas.frames) viewer.sent.set(f.id, legacyFrame(canvas, f).key)
  })

  const restyled = (frameIds: string[]) =>
    restyledFrames(canvas, { frameIds }, viewers).map((entry) => [entry.frame.id, entry.to.length])

  it('sends the frames named whose document changed, composed, once', () => {
    alpha.set(first.id, 'one')
    alpha.set(second.id, 'two')
    expect(restyled([first.id])).toEqual([[first.id, 2]])
    expect(restyledFrames(canvas, { frameIds: [second.id] }, viewers)[0]!.frame.html).toContain('data-alpha="two"')
    expect(restyled([first.id, second.id])).toEqual([])
    /* and when the part goes, the frame goes again without it */
    alpha.delete(first.id)
    expect(restyled([first.id])).toEqual([[first.id, 2]])
  })
})
