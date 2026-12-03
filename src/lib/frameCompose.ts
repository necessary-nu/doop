import { useMemo, useSyncExternalStore } from 'react'
import {
  composeFrame as compose,
  composeFrameHtml,
  sourceOf,
  type ComposedFrame,
  type ComposeOptions,
  type FrameResources,
} from '../../shared/frameCompose'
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
 */

type Shared = Pick<ClientCanvas, 'tokens' | 'tokenThemes' | 'components'>

type Composer = Pick<ClientIntegration, 'id' | 'compose'>

/** What one integration composes into a frame with: its hook and the data it answered for the frame. */
interface Contribution {
  id: string
  compose: FrameCompose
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

function checkedHtml(html: unknown, hook: string): string {
  if (typeof html !== 'string') throw new TypeError(`${hook} must answer the document as a string`)
  return html
}

/** Each integration's data for the frame, in composing order. */
function contributionsTo(frameId: string): readonly Contribution[] {
  return composers().flatMap(({ id, compose }) =>
    compose ? [{ id, compose, data: guarded(id, 'compose', undefined, () => compose.frameData(frameId)) }] : [],
  )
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

/** The canvas's composition with each integration's part composed in after it (`compose.apply`),
 *  its `shared` extended by the data each was handed. */
function withIntegrations(canvas: ComposedFrame, contributions: readonly Contribution[]): ComposedFrame {
  let html = canvas.html
  const keys: string[] = []
  for (const { id, compose, data } of contributions) {
    if (data === undefined) continue
    keys.push(`${id}\u0000${dataKey(data)}`)
    const before = html
    html = guarded(id, 'compose', before, () => checkedHtml(compose.apply(before, data), 'compose.apply'))
  }
  return keys.length ? { html, shared: [canvas.shared, ...keys].join('\u0001') } : canvas
}

/** The document without what the integrations composed into the frame (`compose.strip`), the last one's first. */
function withoutIntegrations(html: string, frameId: string): string {
  let source = html
  for (const { id, compose } of [...composers()].reverse()) {
    if (!compose) continue
    const before = source
    source = guarded(id, 'strip', before, () => checkedHtml(compose.strip(before, frameId), 'compose.strip'))
  }
  return source
}

/** The self-contained document for HTML of frame `frameId` on the open canvas: the canvas's part
 *  composed in, then the integrations' (left out of a document still streaming in). */
export function composeFrame(html: string, frameId: string, options?: ComposeOptions): string {
  if (!html) return html
  const canvas = compose(html, resourcesOf(useStore.getState().canvas), options)
  return options?.partial ? canvas.html : withIntegrations(canvas, contributionsTo(frameId)).html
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
 *  takes them out (`sourceHtml` in server/frameCompose.ts). */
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
  const stops = composers().flatMap(({ id, compose }) => {
    if (!compose) return []
    const stop: unknown = guarded(id, 'subscribe', undefined, () => compose.subscribe(dataChanged))
    return typeof stop === 'function' ? [{ id, stop: stop as () => void }] : []
  })
  return () => {
    for (const { id, stop } of stops) guarded(id, 'subscribe', undefined, stop)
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
 *  changed, so an effect keyed on them does not run for an unrelated token edit. */
export function useComposedFrame(html: string, frameId: string, options?: ComposeOptions): ComposedFrame {
  const tokens = useStore((s) => s.canvas?.tokens ?? NO_TOKENS)
  const themes = useStore((s) => s.canvas?.tokenThemes ?? NO_THEMES)
  const components = useStore((s) => s.canvas?.components ?? NO_COMPONENTS)
  const partial = options?.partial === true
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
