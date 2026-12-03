import {
  composeFrameHtml,
  sharedDependencies,
  sourceOf,
  type ComposeOptions,
  type FrameResources,
} from '../shared/frameCompose.ts'
import {
  THEMES_DEPENDENCY,
  componentDependency,
  integrationDependency,
  stampDependencies,
  tokenDependency,
  type RenderStamp,
} from './styleVersion.ts'
import type { Canvas, Frame, WireFrame } from '../shared/types.ts'
import { env } from './env.ts'
import type { ServerExtension } from './extensions.ts'
import { carriesHtml, withHtml } from './frameHtml.ts'
import { store } from './store.ts'

/**
 * Where the server turns a frame's stored HTML (its source) into the document
 * someone renders, and back (shared/frameCompose.ts). Stored HTML carries no
 * component stylesheets, component head tags or token block; a frame stored
 * before that still carries them, stale or not, and composes to the same
 * document. `DOOP_LEAN_FRAME_STORAGE=false` is the temporary switch back to
 * storing the composed document; reads compose either way.
 *
 * After the canvas's part, each integration with a `compose` puts in its own
 * (spec: Frame pipeline), in `extensions` order: the built-ins as listed, then
 * the packages by id. Its `strip` takes that out of every write, under either
 * setting, since a client that cannot compose sends back what it was sent.
 */

/** Which frame, on which canvas: what composing for a frame needs of it. */
type FrameRef = Pick<Frame, 'id' | 'canvasId'>

type Composer = Pick<ServerExtension, 'id' | 'compose'>

/* the integrations, read when a frame is composed: server/index.ts hands them over at boot,
   since server/extensions.ts imports much of the core */
let composers: () => readonly Composer[] = () => []

export function composeFramesThrough(integrations: () => readonly Composer[]) {
  composers = integrations
}

/* whether an agent is streaming into a frame, so that every HTML of it is a document cut off part
   way: server/actions.ts, which holds the streams and imports this module, says as it loads */
let streamedInto: (frameId: string) => boolean = () => false

export function composeStreamsThrough(midStream: (frameId: string) => boolean) {
  streamedInto = midStream
}

/* an integration hook that failed once is said once, not on every frame it is handed */
const failed = new Set<string>()

/** `run`, or `fallback` when it throws: what an integration gets wrong never stops a render or a write. */
function guarded<T>(integrationId: string, hook: string, fallback: T, run: () => T): T {
  try {
    return run()
  } catch (error) {
    const said = `${integrationId}:${hook}`
    if (!failed.has(said)) {
      failed.add(said)
      console.error(`[integrations] ${integrationId} ${hook} failed:`, error)
    }
    return fallback
  }
}

function checkedHtml(html: unknown, hook: string): string {
  if (typeof html !== 'string') throw new TypeError(`${hook} must answer the document as a string`)
  return html
}

/** The document with each integration's part composed in (`compose.apply`), after the canvas's.
 *  One still streaming in is left as it is, an integration being handed whole documents: a prefix
 *  passed as `partial` (a playback's revealed part), and any HTML of a frame an agent is streaming
 *  into, whoever composes it and whether they say so or not. */
export function withIntegrations(frame: FrameRef, html: string, options?: ComposeOptions): string {
  if (options?.partial || streamedInto(frame.id)) return html
  let composed = html
  for (const { id, compose } of composers()) {
    if (!compose) continue
    composed = guarded(id, 'compose', composed, () => {
      const data = compose.frameData(frame.canvasId, frame.id)
      return data === undefined ? composed : checkedHtml(compose.apply(composed, data), 'compose.apply')
    })
  }
  return composed
}

/** The document without what the integrations composed in (`compose.strip`), the last one's first,
 *  each told the frame it was composed for: '' for a new frame that names none, which a `strip`
 *  takes its part out of by what its `apply` marked alone. */
function withoutIntegrations(composedFor: string, html: string): string {
  let source = html
  for (const { id, compose } of [...composers()].reverse()) {
    if (!compose) continue
    source = guarded(id, 'strip', source, () => checkedHtml(compose.strip(source, composedFor), 'compose.strip'))
  }
  return source
}

export function resourcesOf(canvas: Pick<Canvas, 'tokens' | 'tokenThemes' | 'components'>): FrameResources {
  return { tokens: canvas.tokens ?? [], themes: canvas.tokenThemes ?? [], components: canvas.components ?? [] }
}

/** The document as the canvas alone composes HTML of it: what a frame's asset refs are read from,
 *  an integration's part following its own data. */
export function canvasComposedHtml(canvasId: string, html: string, options?: ComposeOptions): string {
  const canvas = store.getCanvas(canvasId)
  return canvas ? composeFrameHtml(html, resourcesOf(canvas), options) : html
}

/** The self-contained document for HTML of this frame (its own, or a version of it): what a
 *  renderer, an export or a client that cannot compose is handed. */
export function composedHtml(frame: FrameRef, html: string, options?: ComposeOptions): string {
  const canvas = store.getCanvas(frame.canvasId)
  return canvas ? withIntegrations(frame, composeFrameHtml(html, resourcesOf(canvas), options), options) : html
}

/** A copy of the frame carrying its composed document; the frame itself when
 *  composing changes nothing, or it carries no HTML. */
export function composedFrame<F extends WireFrame>(frame: F, options?: ComposeOptions): F {
  if (!carriesHtml(frame)) return frame
  const source = frame.html as string
  const html = composedHtml(frame, source, options)
  return html === source ? frame : (withHtml(frame as unknown as Frame, html) as unknown as F)
}

/** HTML of this frame without what the canvas and the integrations supply to it. `composedFor`: the
 *  frame whose composition it may carry, when not this one (a new frame made from another, which a
 *  client that cannot compose sends as it was sent that one). */
export function sourceHtml(frame: FrameRef, html: string, composedFor = frame.id): string {
  return sourceOf(withoutIntegrations(composedFor, html), store.getCanvas(frame.canvasId)?.components ?? [])
}

/** A prepared (composed) document as the store keeps it: its source, unless lean storage is
 *  switched off, and never with an integration's part (`composedFor` as for `sourceHtml`). */
export function storedHtml(frame: FrameRef, composed: string, composedFor = frame.id): string {
  return env.DOOP_LEAN_FRAME_STORAGE
    ? sourceHtml(frame, composed, composedFor)
    : withoutIntegrations(composedFor, composed)
}

/** Would storing `next` (already in stored form) change this frame? A frame still holding
 *  blocks from before lean storage is unchanged when its source is: a shared-style change
 *  is no reason to write it. */
export function sameStored(frame: FrameRef, next: string, current: string): boolean {
  if (next === current) return true
  return env.DOOP_LEAN_FRAME_STORAGE && next === sourceHtml(frame, current)
}

/* Documents that are whole as given (a print shell, a component preview sheet):
   a renderer loads them as written, with nothing of the canvas composed in. */
const wholeDocuments = new WeakSet<object>()

/** Mark a frame-shaped document as already whole: the renderer (server/screenshot.ts)
 *  loads its HTML as given. The mark is the object's, so a copy of it is composed again. */
export function wholeDocument<F extends Frame>(frame: F): F {
  wholeDocuments.add(frame)
  return frame
}

export function isWholeDocument(frame: Frame): boolean {
  return wholeDocuments.has(frame)
}

/** Fill in what a render of this frame is supplied by its canvas and its integrations, now that
 *  its HTML is at hand (server/styleVersion.ts): the stamp then goes stale when one of those changes. */
export function stampRender(stamp: RenderStamp, source: Frame): RenderStamp {
  const canvas = store.getCanvas(source.canvasId)
  if (!canvas || !source.html) return stampDependencies(source.canvasId, stamp, [])
  const { tokens, components } = sharedDependencies(source.html, resourcesOf(canvas))
  return stampDependencies(source.canvasId, stamp, [
    ...(tokens.length ? [THEMES_DEPENDENCY] : []),
    ...tokens.map(tokenDependency),
    ...components.map(componentDependency),
    ...integrationDependencies(source),
  ])
}

/** The keys each integration says a render of this frame read (`compose.renderKeys`). */
function integrationDependencies(frame: Frame): string[] {
  return composers().flatMap(({ id, compose }) => {
    const renderKeys = compose?.renderKeys
    if (!renderKeys) return []
    return guarded<string[]>(id, 'renderKeys', [], () => {
      const keys: unknown = renderKeys.call(compose, frame)
      if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string'))
        throw new TypeError('compose.renderKeys must answer a list of strings')
      return keys.map((key) => integrationDependency(id, key))
    })
  })
}
