import { useMemo, useSyncExternalStore } from 'react'
import {
  COMPOSES_HEADER,
  COMPOSES_INTEGRATIONS_HEADER,
  composeFrame as compose,
  composeFrameHtml,
  sourceOf,
  type ComposedFrame,
  type ComposeOptions,
  type FrameResources,
} from '../../shared/frameCompose'
import { bodyElements } from '../../shared/htmlTokens'
import type { ClientCanvas } from '../../shared/types'
import type { ClientIntegration, FrameCompose } from '../integrations'
import { requestFrame } from './frameBridge'
import { guarded } from './integrationGuard'
import { useStore } from './store'

/**
 * The browser's side of shared/frameCompose.ts. The store holds each frame's
 * source; the document a frame's iframe shows (or a standalone copy of it) is
 * that source with the canvas's component stylesheets and token values
 * composed in from the store, so a `tokens` or `component` room message
 * restyles every mounted frame without any frame being sent. What comes back
 * from a frame's runtime carries those blocks and is stripped (`frameSource`)
 * before it reaches the store, the undo history or the server.
 *
 * After the canvas's part, each integration with a `compose` puts in its own
 * (spec: Frame pipeline) in the order the server does: the built-ins as
 * listed, then the packages by id, which is the order the page lists the
 * packages and src/main.tsx registers them. A change to a package's data
 * composes the frames on screen again, as a token change does, and
 * `frameSource` takes every package's part out again, the last one's first.
 *
 * The room and every request are told which packages' parts this browser
 * composes (`composedIntegrations`, `composesHeaders`): the server composes in
 * the part of every other package before it sends a frame, one whose client did
 * not load here or has no `compose`, and every package's for a signed-out
 * guest, who is sent no package's data. Such a part arrives in the frame's HTML
 * and stays there, as the frame's own markup does, until the frame is sent
 * again; what is saved of it is taken out by the server.
 */

type Shared = Pick<ClientCanvas, 'tokens' | 'tokenThemes' | 'components'>

type Composer = Pick<ClientIntegration, 'id' | 'compose'>

/** An integration that composes into frames, with its hook. */
interface Composing {
  id: string
  compose: FrameCompose
}

/** What one integration composes into a frame with: its hook and the data it answered for the frame. */
interface Contribution extends Composing {
  data: unknown
}

const NO_TOKENS: NonNullable<ClientCanvas['tokens']> = []
const NO_THEMES: string[] = []
const NO_COMPONENTS: NonNullable<ClientCanvas['components']> = []
const NO_CONTRIBUTIONS: readonly Contribution[] = []

function resourcesOf(canvas: Shared | null | undefined): FrameResources {
  return {
    tokens: canvas?.tokens ?? NO_TOKENS,
    themes: canvas?.tokenThemes ?? NO_THEMES,
    components: canvas?.components ?? NO_COMPONENTS,
  }
}

let composers: () => readonly Composer[] = () => []

/** Where frames find the integrations that compose into them: the app's, read each time a frame
 *  is composed or saved. The app wires it as it boots (src/main.tsx); this module does not import
 *  the registry, whose built-ins need a browser to load. */
export function composeFramesThrough(integrations: () => readonly Composer[]) {
  composers = integrations
}

let asGuest = false
/* the integrations whose part the server composes for this browser though its client could (the
   room's `init` says so: their room data could not be read) */
let onServer: ReadonlySet<string> = new Set()

/** The frames on screen listen to, and are composed with, the integrations `composing()` answers:
 *  after that changes they listen again and are composed again. */
function composingChanged() {
  if (stopIntegrations) {
    stopIntegrations()
    stopIntegrations = listenToIntegrations()
  }
  dataChanged()
}

/** Whether the canvas is opened as a signed-out guest: src/lib/ws.ts says as it connects, before it
 *  joins the room. A guest is sent no integration's data, so its browser composes no integration's
 *  part; the server composes them all. */
export function composeAsGuest(guest: boolean) {
  if (asGuest === guest) return
  asGuest = guest
  composingChanged()
}

/** The integrations whose part the server composes for this browser, as the room's `init` names
 *  them: their room data could not be read as it joined, so their clients here have nothing to
 *  compose with. This browser composes them not, nor names them on its requests, until the next
 *  `init` says otherwise. */
export function composeOnServer(integrationIds: readonly string[]) {
  const next = new Set(integrationIds)
  if (next.size === onServer.size && [...next].every((id) => onServer.has(id))) return
  onServer = next
  composingChanged()
}

/** The integrations whose client here composes into frames, in composing order. */
function composable(): readonly Composing[] {
  if (asGuest) return []
  return composers().flatMap(({ id, compose }) => (compose ? [{ id, compose }] : []))
}

/** The integrations whose part this browser composes into frames, in composing order. */
function composing(): readonly Composing[] {
  return composable().filter(({ id }) => !onServer.has(id))
}

/** The ids of the integrations whose client here can compose: what the room's join names, so the
 *  server composes in every other integration's part (and, of these, those it then finds it has
 *  no room data for, `composeOnServer`). */
export function composableIntegrations(): string[] {
  return composable().map(({ id }) => id)
}

/** The ids of the integrations whose part this browser composes into frames itself: what its
 *  requests name, so the server composes in every other integration's part. */
function composedIntegrations(): string[] {
  return composing().map(({ id }) => id)
}

/** The headers by which a request says what of a frame's document this browser composes itself: the
 *  canvas's part, and the integrations' parts `composedIntegrations` names. The frames in the
 *  answer carry the rest. */
export function composesHeaders(): Record<string, string> {
  const ids = composedIntegrations()
  return { [COMPOSES_HEADER]: '1', ...(ids.length ? { [COMPOSES_INTEGRATIONS_HEADER]: ids.join(',') } : {}) }
}

function checkedHtml(html: unknown, hook: string): string {
  if (typeof html !== 'string') throw new TypeError(`${hook} must answer the document as a string`)
  return html
}

/** Each integration's data for the frame, in composing order. */
function contributionsTo(frameId: string): readonly Contribution[] {
  return composing().map(({ id, compose }) => ({
    id,
    compose,
    data: guarded(id, 'compose.frameData', undefined, () => compose.frameData(frameId)),
  }))
}

/* Each object an integration answered as a frame's data, told apart by identity: a package
   answers the same object while its data for a frame is unchanged, so two compositions with the
   same keys were handed the same data. */
const dataKeys = new WeakMap<object, number>()
let lastDataKey = 0

function dataKey(data: unknown): string {
  if ((typeof data !== 'object' || data === null) && typeof data !== 'function') return `${typeof data}:${String(data)}`
  let key = dataKeys.get(data)
  if (key === undefined) dataKeys.set(data, (key = ++lastDataKey))
  return `#${key}`
}

/* a package whose `apply` moved the body's elements is said once, not on every frame */
const movedElements = new Set<string>()

/** The canvas's composition with each integration's part composed in after it (`compose.apply`),
 *  its `shared` extended by the data each was handed. A part that adds, removes or reorders
 *  elements in the body is left out of that document, as the server leaves it out
 *  (`withParts` in server/frameCompose.ts): the runtime's positional paths are read against the
 *  stored source. */
function withIntegrations(canvas: ComposedFrame, contributions: readonly Contribution[]): ComposedFrame {
  let html = canvas.html
  let body: string | undefined
  const keys: string[] = []
  for (const { id, compose, data } of contributions) {
    if (data === undefined) continue
    keys.push(`${id}\u0000${dataKey(data)}`)
    const before = html
    const after = guarded(id, 'compose.apply', before, () => checkedHtml(compose.apply(before, data), 'compose.apply'))
    if (after === before) continue
    body ??= bodyElements(before)
    if (bodyElements(after) === body) html = after
    else if (!movedElements.has(id)) {
      movedElements.add(id)
      console.error(
        `[integrations] ${id} compose.apply added, removed or moved elements in a frame's body: its part is left out of that document`,
      )
    }
  }
  return keys.length ? { html, shared: [canvas.shared, ...keys].join('\u0001') } : canvas
}

/** A save refused because an integration composed here could not take its part out of the
 *  document: sent, the part would be stored as the design (the server does not run the `strip` of a
 *  package this browser says it composes). Its message is the notice to show. */
export class IntegrationStripError extends Error {
  override name = 'IntegrationStripError'
  constructor(integrationId: string) {
    super(`Not saved: the ${integrationId} integration could not take its part out of this frame. Try again.`)
  }
}

/* each refusal is logged, at most once a minute per integration */
const STRIP_LOG_MS = 60_000
const stripLogged = new Map<string, number>()

/** The document without what the integrations composed into the frame (`compose.strip`), the last one's
 *  first. The part of one this browser does not compose stays, for the server to take out. A `strip`
 *  that throws, or answers something other than a document, refuses the save (`IntegrationStripError`). */
function withoutIntegrations(html: string, frameId: string): string {
  let source = html
  for (const { id, compose } of [...composing()].reverse()) {
    try {
      source = checkedHtml(compose.strip(source, frameId), 'compose.strip')
    } catch (error) {
      const now = Date.now()
      if (now - (stripLogged.get(id) ?? -Infinity) >= STRIP_LOG_MS) {
        stripLogged.set(id, now)
        console.error(`[integrations] ${id} strip failed; the save was refused:`, error)
      }
      throw new IntegrationStripError(id)
    }
  }
  return source
}

/** Whether a document of this frame is still on its way: an agent streams into the frame, or its
 *  one-shot write plays back (the room's `frame:streaming`), so what this browser holds of it, and
 *  everything made from that, is cut off part way. */
const streamingInto = (frameId: string) => !!frameId && !!useStore.getState().streams[frameId]

/** The self-contained document and its `shared` stamp for HTML of frame `frameId` on the open
 *  canvas: the canvas's part composed in, then the integrations' (left out of a document still
 *  streaming in). */
export function composeFrameWithShared(html: string, frameId: string, options?: ComposeOptions): ComposedFrame {
  if (!html) return { html, shared: '' }
  const partial = options?.partial ?? streamingInto(frameId)
  const canvas = compose(html, resourcesOf(useStore.getState().canvas), { partial })
  return partial ? canvas : withIntegrations(canvas, contributionsTo(frameId))
}

/** The self-contained document for HTML of frame `frameId` on the open canvas: the canvas's part
 *  composed in, then the integrations' (left out of a document still streaming in). `partial`
 *  unset: the document is cut off while the frame is streaming in, as everything this browser
 *  holds of it is then (an export, a drag's preview, the HTML download). */
export function composeFrame(html: string, frameId: string, options?: ComposeOptions): string {
  return composeFrameWithShared(html, frameId, options).html
}

/** The document with the canvas's part alone composed in, none of the integrations': what the font
 *  scan of a save reads, as the server's does (`withCanvasStyles` in server/canvasFaces.ts). */
export function composeCanvasStyles(html: string): string {
  return html ? composeFrameHtml(html, resourcesOf(useStore.getState().canvas)) : html
}

/** The source of a document of the open canvas as the canvas alone supplied to it: for a frame not
 *  created yet, which no integration has composed anything into. */
export function canvasSource(html: string): string {
  return sourceOf(html, useStore.getState().canvas?.components ?? NO_COMPONENTS)
}

/** The source of a document of frame `frameId`: what the store and the server keep. Each
 *  integration's part is taken out first, the last one's first, then the canvas's, as the server
 *  takes them out (`sourceHtml` in server/frameCompose.ts). Throws `IntegrationStripError` when an
 *  integration's `strip` fails: nothing of the document may be saved then. */
export function frameSource(html: string, frameId: string): string {
  return canvasSource(withoutIntegrations(html, frameId))
}

/* The frames on screen hear a change to any integration's data through one subscription to each
   integration, held while any of them listens; each change is a new version of the data. */
const dataListeners = new Set<() => void>()
let stopIntegrations: (() => void) | null = null
let dataVersion = 0

function dataChanged() {
  dataVersion++
  /* each listener reads its frame's data again before it returns */
  for (const listener of [...dataListeners]) listener()
  for (const [frameId, read] of lastRead) if (read.version !== dataVersion) lastRead.delete(frameId)
}

function listenToIntegrations(): () => void {
  const stops = composing().flatMap(({ id, compose }) => {
    const stop: unknown = guarded(id, 'compose.subscribe', undefined, () => compose.subscribe(dataChanged))
    return typeof stop === 'function' ? [{ id, stop: stop as () => void }] : []
  })
  return () => {
    for (const { id, stop } of stops) guarded(id, 'compose.unsubscribe', undefined, stop)
  }
}

function subscribeToFrameData(listener: () => void): () => void {
  dataListeners.add(listener)
  if (!stopIntegrations) {
    /* data that changed while nothing listened is read again */
    dataVersion++
    stopIntegrations = listenToIntegrations()
  }
  return () => {
    dataListeners.delete(listener)
    if (dataListeners.size) return
    stopIntegrations?.()
    stopIntegrations = null
    lastRead.clear()
  }
}

/* The data each frame on screen was last composed with, and at which version: read again once per
   version, and the same list kept while every integration answered the same data, so a frame
   whose data did not change is not composed again. */
const lastRead = new Map<string, { version: number; contributions: readonly Contribution[] }>()

const sameContributions = (a: readonly Contribution[], b: readonly Contribution[]) =>
  a.length === b.length && a.every((entry, i) => entry.compose === b[i]!.compose && Object.is(entry.data, b[i]!.data))

function frameData(frameId: string): readonly Contribution[] {
  if (!frameId) return NO_CONTRIBUTIONS
  const read = lastRead.get(frameId)
  if (read?.version === dataVersion) return read.contributions
  const next = contributionsTo(frameId)
  const contributions = read && sameContributions(read.contributions, next) ? read.contributions : next
  lastRead.set(frameId, { version: dataVersion, contributions })
  return contributions
}

/** The composed document for frame `frameId`'s HTML and what the canvas and the integrations
 *  supplied to it, recomputed when the HTML, the canvas's tokens, themes or components, or an
 *  integration's data for the frame change. Both strings stay equal while nothing the frame uses
 *  changed, so an effect keyed on them does not run for an unrelated token edit. `partial` unset:
 *  the document is cut off while the frame is streaming in (`composeFrame`). */
export function useComposedFrame(html: string, frameId: string, options?: ComposeOptions): ComposedFrame {
  const tokens = useStore((s) => s.canvas?.tokens ?? NO_TOKENS)
  const themes = useStore((s) => s.canvas?.tokenThemes ?? NO_THEMES)
  const components = useStore((s) => s.canvas?.components ?? NO_COMPONENTS)
  const streaming = useStore((s) => !!frameId && !!s.streams[frameId])
  const partial = options?.partial ?? streaming
  const contributions = useSyncExternalStore(subscribeToFrameData, () => frameData(frameId))
  const canvas = useMemo(
    () => (html ? compose(html, { tokens, themes, components }, { partial }) : { html, shared: '' }),
    [html, tokens, themes, components, partial],
  )
  return useMemo(
    () => (canvas.html && !partial ? withIntegrations(canvas, contributions) : canvas),
    [canvas, contributions, partial],
  )
}

/** Show `html` (a frame's source) in the frame's runtime, composed. */
export function showFrameHtml(frameId: string, html: string) {
  return requestFrame(frameId, 'doop:html', { html: composeFrame(html, frameId) })
}
