import {
  composeFrameHtml,
  sharedDependencies,
  sourceOf,
  type ComposeOptions,
  type FrameResources,
} from '../shared/frameCompose.ts'
import { bodyElements } from '../shared/htmlTokens.ts'
import {
  THEMES_DEPENDENCY,
  bumpStyle,
  componentDependency,
  integrationDependency,
  stampDependencies,
  tokenDependency,
  type RenderStamp,
} from './styleVersion.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import { env } from './env.ts'
import type { FrameCompose, ServerExtension } from './extensions.ts'
import { carriesHtml } from './frameHtml.ts'
import { store } from './store.ts'
import { WriteRefusedError } from './writeRefusal.ts'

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
 * the packages by id. Its `strip` takes that out of every write a writer sends,
 * first, before the components, font faces and hosted icons are read from it,
 * under either setting, since a client that cannot compose sends back what it
 * was sent.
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

/** The ids of the integrations that compose into frames, in composing order. */
export function composingIntegrations(): string[] {
  return composers().flatMap(({ id, compose }) => (compose ? [id] : []))
}

/** What one integration composes into a frame: its hook, and the data it answered for the frame. */
interface IntegrationPart {
  id: string
  compose: FrameCompose
  data: unknown
}

const everyIntegration = () => true

/** The part each integration `admits` takes has for this frame, in composing order: one for each that
 *  answered data for it. None for a document still streaming in, an integration being handed whole
 *  documents only: a prefix passed as `partial: true` (a playback's revealed part), and any HTML of a
 *  frame an agent is streaming into unless the caller explicitly certifies `{ partial: false }` (an
 *  independent complete snapshot such as a stored historical version preview). */
export function integrationParts(
  frame: FrameRef,
  options?: ComposeOptions,
  admits: (integrationId: string) => boolean = everyIntegration,
): IntegrationPart[] {
  if (options?.partial === true || (options?.partial === undefined && streamedInto(frame.id))) return []
  return composers().flatMap(({ id, compose }) => {
    if (!compose || !admits(id)) return []
    const data: unknown = guarded(id, 'compose', undefined, () => compose.frameData(frame.canvasId, frame.id))
    return data === undefined ? [] : [{ id, compose, data }]
  })
}

/* a package whose `apply` moved the body's elements is said once, not on every frame */
const movedElements = new Set<string>()

/** The document with these parts composed in (`compose.apply`), in order. A part that adds,
 *  removes or reorders elements in the body is left out of that document (`bodyElements`):
 *  positional element paths (stamps, comment anchors, the Layers tree, the slots' `selector`)
 *  are read against the stored source, and must find the same element in what is shown. */
export function withParts(html: string, parts: readonly IntegrationPart[]): string {
  let composed = html
  let body: string | undefined
  for (const { id, compose, data } of parts) {
    const before = composed
    const after = guarded(id, 'compose', before, () => checkedHtml(compose.apply(before, data), 'compose.apply'))
    if (after === before) continue
    body ??= bodyElements(before)
    if (bodyElements(after) === body) composed = after
    else if (!movedElements.has(id)) {
      movedElements.add(id)
      console.error(
        `[integrations] ${id} compose.apply added, removed or moved elements in a frame's body: its part is left out of that document`,
      )
    }
  }
  return composed
}

/** The document with each integration's part composed in, after the canvas's (`integrationParts`). */
function withIntegrations(frame: FrameRef, html: string, options?: ComposeOptions): string {
  return withParts(html, integrationParts(frame, options))
}

const NONE: ReadonlySet<string> = new Set()

/** A write refused because an integration could not take its part out of the HTML it carries:
 *  stored, the part would become the design. Nothing of the write is kept. */
class IntegrationStripRefusal extends WriteRefusedError {
  override name = 'IntegrationStripRefusal'
  constructor(integrationId: string) {
    super(
      `Refused, nothing was written: the ${integrationId} integration could not take its part out of the frame's HTML, which would otherwise be saved into the design. Try again; if it keeps failing, whoever runs this server can see why in its log.`,
    )
  }
}

/* A failing strip refuses every write it is handed, so each failure is logged, at most once a
   minute per integration, with how many there were since the last line. */
const STRIP_LOG_MS = 60_000
const stripFailures = new Map<string, { at: number; since: number }>()

function stripFailed(integrationId: string, error: unknown) {
  const now = Date.now()
  const last = stripFailures.get(integrationId)
  if (last && now - last.at < STRIP_LOG_MS) {
    last.since++
    return
  }
  stripFailures.set(integrationId, { at: now, since: 0 })
  const more = last?.since ? ` (and ${last.since} more since the last time this was logged)` : ''
  console.error(`[integrations] ${integrationId} compose.strip failed; the write was refused${more}:`, error)
}

/** HTML a writer sent without what the integrations composed into it (`compose.strip`), the last
 *  one's first, each told the frame it was composed for: '' for a new frame that names none, which a
 *  `strip` takes its part out of by what its `apply` marked alone. `stripped`: the integrations whose
 *  part the writer took out itself (a browser runs the `strip` of each package it composes before it
 *  saves), whose `strip` is not run again. Only for HTML a writer sends: a stored source has no
 *  integration's part in it, and is never handed to a `strip`. A `strip` that throws, or answers
 *  something other than a document, refuses the write (`IntegrationStripRefusal`), since what it
 *  would have taken out would be stored as the design; each such failure is logged. */
export function withoutIntegrations(html: string, composedFor: string, stripped: ReadonlySet<string> = NONE): string {
  let source = html
  for (const { id, compose } of [...composers()].reverse()) {
    if (!compose || stripped.has(id)) continue
    try {
      source = checkedHtml(compose.strip(source, composedFor), 'compose.strip')
    } catch (error) {
      stripFailed(id, error)
      throw new IntegrationStripRefusal(id)
    }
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
 *  renderer or an export is handed (a client is sent it by server/legacyFrames.ts). */
export function composedHtml(frame: FrameRef, html: string, options?: ComposeOptions): string {
  const canvas = store.getCanvas(frame.canvasId)
  return canvas ? withIntegrations(frame, composeFrameHtml(html, resourcesOf(canvas), options), options) : html
}

/** HTML of this frame without what the canvas supplies to it: for HTML that carries no integration's
 *  part (a stored source, or a write the integrations' parts were taken out of first). */
export function canvasSourceHtml(frame: FrameRef, html: string): string {
  return sourceOf(html, store.getCanvas(frame.canvasId)?.components ?? [])
}

/** HTML a writer sent for this frame, without what the canvas and the integrations supply to it.
 *  `composedFor`: the frame whose composition it may carry, when not this one (a new frame made from
 *  another, which a client that cannot compose sends as it was sent that one). */
export function sourceHtml(frame: FrameRef, html: string, composedFor = frame.id): string {
  return canvasSourceHtml(frame, withoutIntegrations(html, composedFor))
}

/** A prepared (composed) document as the store keeps it: its source, unless lean storage is
 *  switched off. No integration's part is in it: a write takes those out before it is prepared
 *  (`withoutIntegrations`), so that no component, font face or hosted icon is made of one. */
export function storedHtml(frame: FrameRef, composed: string): string {
  return env.DOOP_LEAN_FRAME_STORAGE ? canvasSourceHtml(frame, composed) : composed
}

/** Would storing `next` (already in stored form) change this frame? A frame still holding
 *  blocks from before lean storage is unchanged when its source is: a shared-style change
 *  is no reason to write it. */
export function sameStored(frame: FrameRef, next: string, current: string): boolean {
  if (next === current) return true
  return env.DOOP_LEAN_FRAME_STORAGE && next === canvasSourceHtml(frame, current)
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
  if (store.lacksPageData(source)) stamp.incomplete = true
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

/** Retire every render of these frames that read integration `integrationId`'s part: the keys its
 *  `renderKeys` names for each (the frame's id without it) are bumped, as `doop.bumpRender` bumps
 *  them. For data that arrived late (`store.onLatePageData`). A frame whose page is not in memory
 *  is never handed to `renderKeys` unloaded (which would throw and pull its page in); a standalone
 *  copy with its HTML is read instead (`store.frameCopy`). */
export function retireIntegrationRenders(canvasId: string, integrationId: string, frameIds: readonly string[]) {
  const composer = composers().find(({ id }) => id === integrationId)
  if (!composer?.compose) return
  const { compose } = composer
  for (const frameId of frameIds) {
    const frame = store.getFrame(frameId)
    if (!frame) continue
    if (!compose.renderKeys || carriesHtml(frame)) {
      for (const dependency of keysOf(integrationId, compose, frame)) bumpStyle(canvasId, dependency)
      continue
    }
    void store
      .frameCopy(frameId)
      .then((copy) => {
        if (!copy) return
        for (const dependency of keysOf(integrationId, compose, copy)) bumpStyle(canvasId, dependency)
      })
      .catch((error: unknown) =>
        console.error(`[integrations] could not read frame ${frameId} to retire ${integrationId} renders:`, error),
      )
  }
}

/** The keys each integration says a render of this frame read (`compose.renderKeys`): the frame's
 *  own id for one that composes and names none, so `doop.bumpRender(canvasId, frameId)` retires it. */
function integrationDependencies(frame: Frame): string[] {
  return composers().flatMap(({ id, compose }) => (compose ? keysOf(id, compose, frame) : []))
}

/** The dependencies one integration's part of a render of this frame takes. */
function keysOf(id: string, compose: FrameCompose, frame: Frame): string[] {
  const renderKeys = compose.renderKeys
  if (!renderKeys) return [integrationDependency(id, frame.id)]
  return guarded<string[]>(id, 'renderKeys', [], () => {
    const keys: unknown = renderKeys.call(compose, frame)
    if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string'))
      throw new TypeError('compose.renderKeys must answer a list of strings')
    return keys.map((key) => integrationDependency(id, key))
  })
}
