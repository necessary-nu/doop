import { createHash } from 'node:crypto'
import { type ComponentDef } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import { composeFrame, composeFrameHtml, sourceOf, type ComposeOptions } from '../shared/frameCompose.ts'
import type { Canvas, Frame, WireFrame } from '../shared/types.ts'
import { carriesHtml, htmlLoaded, withHtml } from './frameHtml.ts'
import { composingIntegrations, integrationParts, resourcesOf, withParts } from './frameCompose.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'

/**
 * Frames for connections that do not compose all of a frame's document themselves. One
 * that composes nothing (the native apps, a tab on an older bundle) renders exactly the
 * HTML it is sent, so each frame goes to it composed, and goes again when the canvas's
 * tokens or a component's rules change what was composed into it, or an integration
 * restyles it (`doop.restyle`). A browser composes the canvas's part, and the part of
 * each integration whose client composes in it; the server composes in the rest: an
 * integration whose client did not load there, or has no `compose`, and every one for a
 * signed-out guest, who is sent no integration's data. Such a browser is sent each frame
 * with those parts alone, and again when their integration restyles it. What a connection
 * was last sent is remembered per frame as a short hash, never the document: of
 * `composeFrame(...).shared` (what the canvas supplied), or of the whole document for a
 * frame an integration composes into. Only frames a change can reach are composed, once
 * each for the connections sent the same parts, however many there are.
 */

/** frame id → the key of what was composed into the document last sent */
export type SentFrames = Map<string, string>

/** What a client composes into a frame's document itself; the server composes in the rest. */
export interface Composes {
  /** the canvas's part (token values, component stylesheets): a browser's join says `composesFrames` */
  canvas: boolean
  /** the integrations whose part it composes, by id (`composesIntegrations`) */
  integrations: ReadonlySet<string>
}

/** A client that composes nothing: the native apps, a tab on an older bundle, a script. */
export const COMPOSES_NOTHING: Composes = Object.freeze({ canvas: false, integrations: new Set<string>() })

/** The suffix of `order` that the client may compose itself while preserving global `extensions`
 *  order. Any package at or before the last package missing from `claimed` must run on the server,
 *  so server-composed parts always form a prefix `0..k` and browser-composed parts form the
 *  remaining suffix `k+1..n-1` — both `compose.apply` and `compose.strip` then run in exact global
 *  order instead of reversing packages across the boundary. */
export function effectiveClientIntegrations(
  claimed: ReadonlySet<string>,
  order: readonly string[] = composingIntegrations(),
): Set<string> {
  const suffix = new Set<string>()
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!
    if (!claimed.has(id)) break
    suffix.add(id)
  }
  return suffix
}

/** Does the client compose every part of a frame's document? Then it is sent each frame's source. */
export function composesAll({ canvas, integrations }: Composes): boolean {
  const order = composingIntegrations()
  const effective = effectiveClientIntegrations(integrations, order)
  return canvas && order.every((id) => effective.has(id))
}

/** Clients with the same key are sent the same document for a frame. */
export function composesKey({ canvas, integrations }: Composes): string {
  const effective = effectiveClientIntegrations(integrations)
  return `${canvas ? 'canvas' : ''}:${[...effective].sort().join(',')}`
}

export interface ClientFrame<F extends WireFrame = WireFrame> {
  frame: F
  key: string
}

const keyOf = (shared: string) => createHash('sha1').update(shared).digest('base64')

/** The frame as a client that composes `composes` itself is to get it, and the key of what was
 *  composed into it for that client. */
export function frameForClient<F extends WireFrame>(
  canvas: Canvas | undefined,
  frame: F,
  composes: Composes,
  options?: ComposeOptions,
): ClientFrame<F> {
  if (!canvas || !carriesHtml(frame)) return { frame, key: '' }
  const source = frame.html as string
  const clientComposed = effectiveClientIntegrations(composes.integrations)
  const parts = integrationParts(frame, options, (id) => !clientComposed.has(id))
  const withHtmlOf = (html: string) =>
    html === source ? frame : (withHtml(frame as unknown as Frame, html) as unknown as F)
  if (composes.canvas) {
    if (!parts.length) return { frame, key: '' }
    /* an integration composes after the canvas's part, which the browser puts in itself */
    const composed = composeFrameHtml(source, resourcesOf(canvas), options)
    const html = withParts(composed, parts)
    if (html === composed) return { frame, key: '' }
    const sent = sourceOf(html, canvas.components ?? [])
    return { frame: withHtmlOf(sent), key: keyOf(sent) }
  }
  const composed = composeFrame(source, resourcesOf(canvas), options)
  const html = withParts(composed.html, parts)
  return {
    frame: withHtmlOf(html),
    /* what an integration put in follows its own data, which no key of the canvas's tells */
    key: keyOf(html === composed.html ? composed.shared : `${composed.shared}\u0000${html}`),
  }
}

/* The tokens of each canvas as its legacy connections last knew them, so a `tokens`
   message (which carries the whole list) can be narrowed to the names that changed. */
const knownTokens = new Map<string, { values: Map<string, string>; themes: string }>()

const tokenText = (token: DesignToken) => `${token.value}\n${JSON.stringify(token.themes ?? {})}`

function snapshot(canvas: Canvas) {
  return {
    values: new Map((canvas.tokens ?? []).map((token) => [token.name, tokenText(token)])),
    themes: (canvas.tokenThemes ?? []).join(','),
  }
}

/** A legacy connection joined: the canvas's tokens now are the ones its frames were composed with. */
export function rememberTokens(canvas: Canvas) {
  knownTokens.set(canvas.id, snapshot(canvas))
}

export function forgetTokens(canvasId: string) {
  knownTokens.delete(canvasId)
}

/** The token names whose value changed since the last look, with every token whose value
 *  reads one of them (an alias, a `color-mix`); 'all' when the themes changed, since every
 *  token's theme blocks do then, or when nothing was remembered. */
function changedTokens(canvas: Canvas): ReadonlySet<string> | 'all' {
  const before = knownTokens.get(canvas.id)
  const now = snapshot(canvas)
  knownTokens.set(canvas.id, now)
  if (!before || before.themes !== now.themes) return 'all'
  const changed = new Set<string>()
  for (const name of new Set([...before.values.keys(), ...now.values.keys()]))
    if (before.values.get(name) !== now.values.get(name)) changed.add(name)
  /* dependents, through either side's values: a token that stopped aliasing a changed one changed too */
  for (let grew = true; grew;) {
    grew = false
    for (const values of [before.values, now.values])
      for (const [name, text] of values) {
        if (changed.has(name) || ![...changed].some((other) => text.includes(other))) continue
        changed.add(name)
        grew = true
      }
  }
  return changed
}

/** What changed the frames' composed documents without a write: the canvas's tokens, a component's
 *  rules, or what an integration composes into these frames. */
export type SharedChange = { tokens: true } | { componentId: string } | { frameIds: readonly string[] }

const instanceOf = (id: string) => ` ${DOOP_ATTR.instance}="${id}"`

/** Can this change reach what is composed into the frame? A string check, so a frame it
 *  cannot reach is never composed. Over-inclusive (a name is matched as a substring). */
function reaches(html: string, names: ReadonlySet<string> | 'all', components: readonly ComponentDef[]): boolean {
  const named = (text: string) =>
    names === 'all' ? text.includes('var(') : [...names].some((name) => text.includes(name))
  if (named(html)) return true
  if (!html.includes(DOOP_ATTR.instance)) return false
  return components.some((def) => named(def.css) && html.includes(instanceOf(def.id)))
}

/**
 * The loaded frames whose document as sent to some of `viewers` a shared-style change
 * altered, each composed once for the viewers it is composed alike for, with the viewers
 * to send it to (their `sent` entry is brought up to date). A frame a viewer was never
 * sent with its HTML is not its.
 */
export function restyledFrames<V extends { sent: SentFrames; composes: Composes }>(
  canvas: Canvas,
  change: SharedChange,
  viewers: readonly V[],
  skip: (frame: Frame) => boolean = () => false,
): { frame: Frame; to: V[] }[] {
  if (!viewers.length) return []
  const names = 'tokens' in change ? changedTokens(canvas) : undefined
  if (names !== undefined && names !== 'all' && !names.size) return []
  const components = canvas.components ?? []
  const restyled: { frame: Frame; to: V[] }[] = []
  for (const frame of canvas.frames) {
    if (!htmlLoaded(frame) || skip(frame)) continue
    const holding = viewers.filter((viewer) => viewer.sent.has(frame.id))
    if (!holding.length) continue
    const reached =
      'componentId' in change
        ? frame.html.includes(instanceOf(change.componentId))
        : 'frameIds' in change
          ? change.frameIds.includes(frame.id)
          : reaches(frame.html, names!, components)
    if (!reached) continue
    const alike = new Map<string, V[]>()
    for (const viewer of holding) {
      const key = composesKey(viewer.composes)
      alike.set(key, [...(alike.get(key) ?? []), viewer])
    }
    for (const group of alike.values()) {
      const composed = frameForClient(canvas, frame, group[0]!.composes)
      const to = group.filter((viewer) => viewer.sent.get(frame.id) !== composed.key)
      for (const viewer of to) viewer.sent.set(frame.id, composed.key)
      if (to.length) restyled.push({ frame: composed.frame, to })
    }
  }
  return restyled
}
