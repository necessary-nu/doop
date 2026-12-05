import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types.ts'
import type { FrameCompose } from '../server/extensions.ts'
import {
  composeFramesThrough,
  composeStreamsThrough,
  composedHtml,
  retireIntegrationRenders,
  stampRender,
  storedHtml,
  withoutIntegrations,
} from '../server/frameCompose.ts'
import { unloadHtml } from '../server/frameHtml.ts'
import {
  COMPOSES_NOTHING,
  composesAll,
  effectiveClientIntegrations,
  frameForClient,
  restyledFrames,
  type Composes,
  type SentFrames,
} from '../server/legacyFrames.ts'
import { store } from '../server/store.ts'
import { bumpStyle, integrationDependency, renderStamp, stampCurrent } from '../server/styleVersion.ts'
import { bodyElements } from '../shared/htmlTokens.ts'
import { WriteRefusedError } from '../server/writeRefusal.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/**
 * What the server does with each integration's `compose` (spec: Frame pipeline), without a
 * server: its part goes in after the canvas's, in `extensions` order, and comes out of every
 * write; what a render read of it is in the render's stamp; a client that does not compose a part
 * itself is sent it composed in, and a restyle sends it the frames whose document changed; and a
 * hook that throws is skipped.
 */

const BODY = '<!doctype html><html><head></head><body><p>design</p></body></html>'

/** A compose that adds `<meta data-<id>="<data>">` at the end of the head, its data per frame in `data`. */
function marker(id: string, data: Map<string, string>): FrameCompose {
  const added = new RegExp(`<meta data-${id}="[^"]*">`, 'g')
  return {
    frameData: (_canvasId, frameId) => data.get(frameId),
    apply: (html, value) =>
      html.includes(`data-${id}=`) ? html : html.replace('</head>', `<meta data-${id}="${String(value)}"></head>`),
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
  composeStreamsThrough(() => false)
  unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('composing', () => {
  it('puts each integration’s part in after the canvas’s, in their order, for frames it has data for', () => {
    alpha.set(first.id, 'one')
    beta.set(first.id, 'two')
    expect(composedHtml(first, first.html)).toContain('<meta data-alpha="one"><meta data-beta="two"></head>')
    expect(composedHtml(second, second.html)).toBe(BODY)
  })

  it('hands an integration whole documents only, never one still streaming in', () => {
    alpha.set(first.id, 'one')
    expect(composedHtml(first, first.html, { partial: true })).toBe(BODY)
  })

  it('composes an explicit whole snapshot ({ partial: false }) even while the live frame is mid-stream', () => {
    alpha.set(first.id, 'one')
    composeStreamsThrough((frameId) => frameId === first.id)
    /* live renders and omitted partial skip packages while streaming */
    expect(composedHtml(first, first.html)).toBe(BODY)
    expect(composedHtml(first, first.html, { partial: true })).toBe(BODY)
    /* an independent complete document (a stored version preview) still composes packages */
    expect(composedHtml(first, first.html, { partial: false })).toContain('<meta data-alpha="one"></head>')
  })

  it.each([
    ['lean storage (the default)', undefined],
    ['DOOP_LEAN_FRAME_STORAGE=false', 'false'],
  ])('takes every part out of what is written, under %s', (_name, setting) => {
    stubEnv('DOOP_LEAN_FRAME_STORAGE', setting)
    alpha.set(first.id, 'one')
    beta.set(first.id, 'two')
    expect(storedHtml(first, withoutIntegrations(composedHtml(first, first.html), first.id))).toBe(BODY)
  })

  it('skips an apply that throws, leaves the document as it was and says so once', () => {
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
          strip: (html) => html,
        },
      },
      { id: 'alpha', compose: marker('alpha', alpha) },
    ])
    const composed = composedHtml(first, first.html)
    expect(composed).toContain('<meta data-alpha="one">')
    expect(composedHtml(first, first.html)).toBe(composed)
    expect(storedHtml(first, withoutIntegrations(composed, first.id))).toBe(BODY)
    expect(error.mock.calls.map(([message]) => String(message))).toEqual(['[integrations] broken compose failed:'])
  })
})

describe('a strip that fails', () => {
  /** an integration whose strip throws, or answers no document */
  const failing = (strip: () => string): FrameCompose => ({ frameData: () => 'on', apply: (html) => html, strip })

  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }))
  afterEach(() => vi.useRealTimers())

  it('refuses what a writer sends rather than store the part, and logs every failure at most once a minute', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    composeFramesThrough(() => [
      {
        id: 'thrower',
        compose: failing(() => {
          throw new Error('strip broke')
        }),
      },
      { id: 'mute', compose: failing(() => undefined as unknown as string) },
    ])
    /* the last one's first */
    expect(() => withoutIntegrations(BODY, first.id)).toThrow(/the mute integration could not take its part out/)
    expect(() => withoutIntegrations(BODY, first.id)).toThrow(WriteRefusedError)
    expect(error.mock.calls.map(([message]) => String(message))).toEqual([
      '[integrations] mute compose.strip failed; the write was refused:',
    ])
    vi.advanceTimersByTime(60_000)
    expect(() => withoutIntegrations(BODY, first.id)).toThrow(WriteRefusedError)
    expect(error.mock.calls.map(([message]) => String(message)).at(-1)).toBe(
      '[integrations] mute compose.strip failed; the write was refused (and 1 more since the last time this was logged):',
    )
    /* the writer composed `mute` and took its part out itself: its strip is not run again */
    expect(() => withoutIntegrations(BODY, first.id, new Set(['mute']))).toThrow(/the thrower integration/)
    expect(withoutIntegrations(BODY, first.id, new Set(['mute', 'thrower']))).toBe(BODY)
  })
})

describe('a part that changes the body’s elements', () => {
  /** A compose that runs `change` on the document whenever it has data for the frame. */
  const changing = (change: (html: string) => string): FrameCompose => ({
    frameData: (_canvasId, frameId) => (frameId === first.id ? 'on' : undefined),
    apply: (html) => change(html),
    strip: (html) => html,
  })

  it('reads the body’s elements as the parser would, in a document or a fragment', () => {
    expect(bodyElements(BODY)).toBe('p /p')
    expect(bodyElements('<p>one</p><ul><li>two</li></ul>')).toBe('p /p ul li /li /ul')
    /* head content ahead of a fragment's first element is the head's */
    expect(bodyElements('<style>p{}</style><meta charset="utf-8"><p>x</p><script></script>')).toBe(
      'p /p script /script',
    )
    expect(bodyElements('<title>t</title> text <b>bold</b>')).toBe('b /b')
    expect(bodyElements('<p data-x="<div>">a<!-- <div> --></p>')).toBe('p /p')
    /* `<template>` nesting and whitespace character references stay in the head */
    expect(bodyElements('<head><template><div>x</div></template></head><body><p>hi</p></body>')).toBe('p /p')
    expect(bodyElements('<head><template><template><div>x</div></template></template><meta></head><p>hi</p>')).toBe(
      'p /p',
    )
    expect(bodyElements('<head>&#10;&Tab;<meta charset="utf-8"></head><p>hi</p>')).toBe('p /p')
    /* void elements match with or without a trailing slash */
    expect(bodyElements('<p>a<br>b</p>')).toBe(bodyElements('<p>a<br/>b</p>'))
    /* reparenting an element changes the signature even when start tags stay in the same order */
    expect(bodyElements('<div><p>A</p></div><span>B</span>')).not.toBe(
      bodyElements('<div><p>A<span>B</span></p></div>'),
    )
  })

  it('leaves out a part that adds, removes or moves an element of the body, and says so once', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    alpha.set(first.id, 'one')
    composeFramesThrough(() => [
      { id: 'wrapping', compose: changing((html) => html.replace('<p>design</p>', '<div><p>design</p></div>')) },
      { id: 'dropping', compose: changing((html) => html.replace('<p>design</p>', '')) },
      { id: 'alpha', compose: marker('alpha', alpha) },
      /* its text and attributes, and the head, are a package's to change */
      { id: 'shouting', compose: changing((html) => html.replace('<p>design</p>', '<p class="loud">DESIGN</p>')) },
    ])
    const composed = composedHtml(first, first.html)
    expect(composed).not.toContain('<div>')
    expect(composed).toContain('<meta data-alpha="one"></head>')
    expect(composed).toContain('<p class="loud">DESIGN</p>')
    composedHtml(first, first.html)
    expect(error.mock.calls.map(([message]) => String(message))).toEqual([
      "[integrations] wrapping compose.apply added, removed or moved elements in a frame's body: its part is left out of that document",
      "[integrations] dropping compose.apply added, removed or moved elements in a frame's body: its part is left out of that document",
    ])
    /* and out of what a client that does not compose it is sent */
    expect(frameForClient(canvas, first, COMPOSES_NOTHING).frame.html).not.toContain('<div>')
  })

  it('leaves out a part that reparents an element in the body', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    first.html = '<!doctype html><html><head></head><body><div><p>A</p></div><span>B</span></body></html>'
    composeFramesThrough(() => [
      {
        id: 'reparenting',
        compose: changing((html) =>
          html.replace('<div><p>A</p></div><span>B</span>', '<div><p>A<span>B</span></p></div>'),
        ),
      },
    ])
    expect(composedHtml(first, first.html)).toBe(first.html)
  })
})

describe('render stamps', () => {
  it('records the frame’s own key for an integration that names none, so bumping it retires the render', () => {
    const unkeyed = new Map<string, string>()
    const { renderKeys: _named, ...withoutKeys } = marker('unkeyed', unkeyed)
    composeFramesThrough(() => [{ id: 'unkeyed', compose: withoutKeys }])
    unkeyed.set(first.id, 'one')
    const stamp = stampRender(renderStamp(first), first)
    expect(stamp.dependencies).toContain(integrationDependency('unkeyed', first.id))
    bumpStyle(canvas.id, integrationDependency('unkeyed', second.id))
    expect(stampCurrent(first, stamp)).toBe(true)
    bumpStyle(canvas.id, integrationDependency('unkeyed', first.id))
    expect(stampCurrent(first, stamp)).toBe(false)
  })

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

  it('retires renders for an unloaded frame without throwing on its html getter', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const htmlReader: FrameCompose = {
      frameData: () => 'on',
      apply: (html) => html,
      strip: (html) => html,
      renderKeys: (frame) => (frame.html.includes('design') ? ['by-html'] : []),
    }
    composeFramesThrough(() => [{ id: 'reader', compose: htmlReader }])
    const stamp = stampRender(renderStamp(first), first)
    expect(stamp.dependencies).toContain(integrationDependency('reader', 'by-html'))

    const copy = { ...first }
    const frameCopy = vi.spyOn(store, 'frameCopy').mockResolvedValue(copy)
    const loadForFrames = vi.spyOn(store, 'loadForFrames')
    unloadHtml(first)

    retireIntegrationRenders(canvas.id, 'reader', [first.id])
    await vi.waitFor(() => expect(stampCurrent(first, stamp)).toBe(false))
    expect(frameCopy).toHaveBeenCalledWith(first.id)
    expect(loadForFrames).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })
})

/** A browser that composes the canvas's part and these integrations' parts itself. */
const composing = (...integrations: string[]): Composes => ({ canvas: true, integrations: new Set(integrations) })

describe('frames for clients that compose part of the document themselves', () => {
  const TOKENED = '<!doctype html><html><head></head><body><p style="color:var(--ink)">design</p></body></html>'

  beforeEach(() => {
    canvas.tokens = [{ name: '--ink', type: 'color', value: 'red', order: 0, updatedAt: 0, updatedBy: 'o' }]
    first.html = TOKENED
  })

  it('knows a client composes everything only when it composes the canvas’s part and every integration’s', () => {
    expect(composesAll(composing('alpha', 'beta'))).toBe(true)
    expect(composesAll(composing('beta'))).toBe(false)
    expect(composesAll({ canvas: false, integrations: new Set(['alpha', 'beta']) })).toBe(false)
    expect(composesAll(COMPOSES_NOTHING)).toBe(false)
  })

  it('sends a browser the source with the parts of the integrations it does not compose, the canvas’s left to it', () => {
    alpha.set(first.id, 'one')
    beta.set(first.id, 'two')
    const sent = frameForClient(canvas, first, composing('beta')).frame.html
    expect(sent).toContain('<meta data-alpha="one"></head>')
    expect(sent).not.toContain('data-beta')
    expect(sent).not.toContain('data-doop-tokens')
    /* what it sends back, stripped, is the source */
    expect(storedHtml(first, withoutIntegrations(sent, first.id))).toBe(TOKENED)
    /* one composing every part is sent the source, and so is one whose missing part has no data */
    expect(frameForClient(canvas, first, composing('alpha', 'beta')).frame).toBe(first)
    alpha.delete(first.id)
    expect(frameForClient(canvas, first, composing('beta')).frame).toBe(first)
  })

  it('promotes earlier packages to the server when a later package falls back, preserving global order', () => {
    alpha.set(first.id, 'one')
    beta.set(first.id, 'two')
    expect([...effectiveClientIntegrations(new Set(['alpha']))]).toEqual([])
    expect([...effectiveClientIntegrations(new Set(['beta']))]).toEqual(['beta'])
    expect([...effectiveClientIntegrations(new Set(['alpha', 'beta']))]).toEqual(['beta', 'alpha'])
    /* browser claims alpha only while beta falls back to server: server composes alpha THEN beta in order */
    const sent = frameForClient(canvas, first, composing('alpha')).frame.html
    expect(sent).toContain('<meta data-alpha="one"><meta data-beta="two"></head>')
    expect(sent).not.toContain('data-doop-tokens')
    /* browser claims beta only while alpha falls back to server: server composes alpha alone, browser adds beta on top */
    const suffixOnly = frameForClient(canvas, first, composing('beta')).frame.html
    expect(suffixOnly).toContain('<meta data-alpha="one"></head>')
    expect(suffixOnly).not.toContain('data-beta')
  })

  it('sends a client that composes nothing every part, the canvas’s included', () => {
    alpha.set(first.id, 'one')
    const sent = frameForClient(canvas, first, COMPOSES_NOTHING).frame.html
    expect(sent).toContain('data-doop-tokens')
    expect(sent).toContain('<meta data-alpha="one"></head>')
  })

  it('leaves out every integration’s part while an agent streams into the frame', () => {
    alpha.set(first.id, 'one')
    expect(frameForClient(canvas, first, composing(), { partial: true }).frame).toBe(first)
  })
})

describe('restyling for clients that do not compose an integration’s part', () => {
  let legacy: { sent: SentFrames; composes: Composes }
  let withoutAlpha: { sent: SentFrames; composes: Composes }
  let withoutBeta: { sent: SentFrames; composes: Composes }
  let viewers: { sent: SentFrames; composes: Composes }[]

  beforeEach(() => {
    legacy = { sent: new Map(), composes: COMPOSES_NOTHING }
    withoutAlpha = { sent: new Map(), composes: composing('beta') }
    withoutBeta = { sent: new Map(), composes: composing('alpha') }
    viewers = [legacy, { sent: new Map(), composes: COMPOSES_NOTHING }, withoutAlpha, withoutBeta]
    for (const viewer of viewers)
      for (const f of canvas.frames) viewer.sent.set(f.id, frameForClient(canvas, f, viewer.composes).key)
  })

  const restyled = (frameIds: string[]) =>
    restyledFrames(canvas, { frameIds }, viewers).map((entry) => [entry.frame.id, entry.to.length])

  it('sends the frames named whose document changed, composed, once', () => {
    alpha.set(first.id, 'one')
    alpha.set(second.id, 'two')
    /* legacy (2), withoutAlpha (1 — beta stays on browser), withoutBeta (1 — alpha promoted to server behind beta) */
    expect(restyled([first.id])).toEqual([
      [first.id, 2],
      [first.id, 1],
      [first.id, 1],
    ])
    expect(restyledFrames(canvas, { frameIds: [second.id] }, viewers)[0]!.frame.html).toContain('data-alpha="two"')
    expect(restyled([first.id, second.id])).toEqual([])
    /* and when the part goes, the frame goes again without it */
    alpha.delete(first.id)
    expect(restyled([first.id])).toEqual([
      [first.id, 2],
      [first.id, 1],
      [first.id, 1],
    ])
  })

  it('sends each the document it is to show, promoting earlier packages to the server when a later one falls back', () => {
    alpha.set(first.id, 'one')
    beta.set(first.id, 'two')
    const sent = restyledFrames(canvas, { frameIds: [first.id] }, viewers)
    const to = (viewer: { composes: Composes }) => sent.find((entry) => entry.to.includes(viewer as never))
    expect(to(legacy)!.frame.html).toContain('<meta data-alpha="one"><meta data-beta="two"></head>')
    /* withoutAlpha composes beta on the browser, so the server sends alpha alone */
    expect(to(withoutAlpha)!.frame.html).toBe(first.html.replace('</head>', '<meta data-alpha="one"></head>'))
    /* withoutBeta lacks beta (later), so alpha (earlier) is promoted to the server too — preserving [alpha, beta] order */
    expect(to(withoutBeta)!.frame.html).toBe(
      first.html.replace('</head>', '<meta data-alpha="one"><meta data-beta="two"></head>'),
    )
  })
})
