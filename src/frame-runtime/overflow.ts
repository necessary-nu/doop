import type { ElementOverflow } from '../lib/frameBridge'
import { DOOP_ATTR } from '../../shared/doopAttrs'

/* The overflow request: for element ids, whether each element's content
   fits its box, for an integration package asking, say, whether a
   translated label still fits its button. What counts is set out on
   ElementOverflow (src/lib/frameBridge.ts), which packages read; this is
   how it is measured.

   Every piece of content (a line of a text node, a media element's box)
   walks up from where it sits, through each box around it, and is held to
   each one's padding box on each axis until a box scrolls on that axis or
   the walk leaves an element placed on purpose or reaches body. The boxes
   and their styles are read once per request. */

/** less than a pixel past a box is layout rounding, not a label that runs past */
const TOLERANCE = 1
/** an ellipsis shows at any amount past its line's end: only float noise is let through */
const ELLIPSIS_TOLERANCE = 0.01

/** measured by their boxes and not looked into; an outer svg is one too */
const MEDIA = ['img', 'video', 'canvas', 'iframe', 'embed', 'object', 'input', 'select', 'textarea']
const SVG_NS = 'http://www.w3.org/2000/svg'

interface Edges {
  left: number
  top: number
  right: number
  bottom: number
}

/** what a box does with content past it on one axis */
type Hold = 'paints' | 'clips' | 'scrolls'

interface Box {
  /** the padding box; null for an element with no box of its own (inline, display: contents) */
  padding: Edges | null
  /** the content box, where its lines' ellipsis cuts; null when its lines carry none */
  ellipsis: Edges | null
  x: Hold
  y: Hold
  /** out of flow or transformed: where the design put it, overhangs included */
  placed: boolean
}

/** one piece of content, in viewport px, and the element its walk up starts from */
interface Piece {
  edges: Edges
  from: Element | null
}

function isMedia(el: Element): boolean {
  if (el.namespaceURI === SVG_NS) return el.localName === 'svg' && el.parentElement?.namespaceURI !== SVG_NS
  return MEDIA.indexOf(el.localName) !== -1
}

function holdOf(overflow: string): Hold {
  if (overflow === 'visible') return 'paints'
  return overflow === 'hidden' || overflow === 'clip' ? 'clips' : 'scrolls'
}

function inset(r: DOMRect | Edges, top: number, right: number, bottom: number, left: number): Edges {
  return { left: r.left + left, top: r.top + top, right: r.right - right, bottom: r.bottom - bottom }
}

function scaleOf(el: Element, rect: DOMRect): { x: number; y: number } {
  if (!(el instanceof HTMLElement)) return { x: 1, y: 1 }
  return {
    x: el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1,
    y: el.offsetHeight > 0 ? rect.height / el.offsetHeight : 1,
  }
}

function textScale(el: Element): { x: number; y: number } {
  for (let at: Element | null = el; at; at = at.parentElement) {
    if (!(at instanceof HTMLElement)) continue
    const display = getComputedStyle(at).display
    if (display === 'inline' || display === 'contents') continue
    return scaleOf(at, at.getBoundingClientRect())
  }
  return { x: 1, y: 1 }
}

function readBox(el: Element): Box {
  const cs = getComputedStyle(el)
  const x = holdOf(cs.overflowX)
  const y = holdOf(cs.overflowY)
  const boxless =
    cs.display === 'none' ||
    cs.display === 'contents' ||
    (el.namespaceURI === SVG_NS && !isMedia(el)) ||
    (cs.display === 'inline' && !isMedia(el))
  if (boxless) return { padding: null, ellipsis: null, x, y, placed: false }
  const n = (v: string) => parseFloat(v) || 0
  const rect = el.getBoundingClientRect()
  const scale = scaleOf(el, rect)
  const padding = inset(
    rect,
    n(cs.borderTopWidth) * scale.y,
    n(cs.borderRightWidth) * scale.x,
    n(cs.borderBottomWidth) * scale.y,
    n(cs.borderLeftWidth) * scale.x,
  )
  /* text-overflow marks the lines of a block container; a flex or grid
     container's text sits in an anonymous item, which has none */
  const marksLines = cs.textOverflow !== 'clip' && x !== 'paints' && !/flex|grid/.test(cs.display)
  const ellipsis = marksLines
    ? inset(
        padding,
        n(cs.paddingTop) * scale.y,
        n(cs.paddingRight) * scale.x,
        n(cs.paddingBottom) * scale.y,
        n(cs.paddingLeft) * scale.x,
      )
    : null
  const placed =
    cs.position === 'absolute' ||
    cs.position === 'fixed' ||
    cs.float !== 'none' ||
    cs.transform !== 'none' ||
    cs.translate !== 'none' ||
    cs.rotate !== 'none' ||
    cs.scale !== 'none'
  return { padding, ellipsis, x, y, placed }
}

/** how far `inner` reaches past `outer` on one axis, 0 when it does not */
function past(inner: Edges, outer: Edges, axis: 'x' | 'y'): number {
  return axis === 'x'
    ? Math.max(outer.left - inner.left, inner.right - outer.right, 0)
    : Math.max(outer.top - inner.top, inner.bottom - outer.bottom, 0)
}

/* A text node's lines, its white space at either end left out (a space
   that hangs past the line end is not content). A line counts as tall as
   the line height its inline box takes, centred on its glyphs' box, since
   that is what the line box holds; a normal line height is at least the
   glyphs' box, which is then measured as it is. */
function textPieces(text: Text, range: Range, out: Piece[]): void {
  const value = text.data
  const end = value.trimEnd().length
  const parent = text.parentElement
  if (end === 0 || !parent) return
  const cs = getComputedStyle(parent)
  if (cs.visibility !== 'visible') return
  const lineHeight = parseFloat(cs.lineHeight)
  const vertical = /^(vertical|sideways)-/.test(cs.writingMode)
  const scale = isNaN(lineHeight) ? { x: 1, y: 1 } : textScale(parent)
  range.setStart(text, value.length - value.trimStart().length)
  range.setEnd(text, end)
  for (const r of range.getClientRects()) {
    if (vertical ? r.height === 0 : r.width === 0) continue
    let edges: Edges
    if (isNaN(lineHeight)) {
      edges = { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    } else if (vertical) {
      const scaled = lineHeight * scale.x
      const middle = (r.left + r.right) / 2
      edges = { left: middle - scaled / 2, top: r.top, right: middle + scaled / 2, bottom: r.bottom }
    } else {
      const scaled = lineHeight * scale.y
      const middle = (r.top + r.bottom) / 2
      edges = { left: r.left, top: middle - scaled / 2, right: r.right, bottom: middle + scaled / 2 }
    }
    out.push({ edges, from: parent })
  }
}

function mediaPiece(el: Element, boxOf: (el: Element) => Box, out: Piece[]): void {
  /* what is placed on purpose is held to nothing around it */
  if (boxOf(el).placed || getComputedStyle(el).visibility !== 'visible') return
  const r = el.getBoundingClientRect()
  if (r.width === 0 && r.height === 0) return
  out.push({ edges: { left: r.left, top: r.top, right: r.right, bottom: r.bottom }, from: el.parentElement })
}

function contentOf(el: Element, boxOf: (el: Element) => Box): Piece[] {
  const pieces: Piece[] = []
  const range = document.createRange()
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) return textPieces(node as Text, range, pieces)
    if (node.nodeType !== Node.ELEMENT_NODE) return
    if (isMedia(node as Element)) return mediaPiece(node as Element, boxOf, pieces)
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child)
  }
  visit(el)
  return pieces
}

function measureElement(el: Element, boxOf: (el: Element) => Box): ElementOverflow {
  const found = { x: 0, y: 0, clipped: false }
  const note = (amount: number, clipped: boolean, axis: 'x' | 'y') => {
    found[axis] = Math.max(found[axis], amount)
    found.clipped ||= clipped
  }
  for (const piece of contentOf(el, boxOf)) {
    const open = { x: true, y: true }
    /* the first box up holds the piece in its lines, where an ellipsis would cut it */
    let first = true
    for (let at = piece.from; at && (open.x || open.y); at = at.parentElement) {
      const box = boxOf(at)
      if (!box.padding) continue
      for (const axis of ['x', 'y'] as const) {
        if (!open[axis]) continue
        if (box[axis] === 'scrolls') {
          open[axis] = false
          continue
        }
        const beyond = past(piece.edges, box.padding, axis)
        if (beyond > TOLERANCE) note(beyond, box[axis] === 'clips', axis)
      }
      if (first && box.ellipsis && open.x) {
        const cut = past(piece.edges, box.ellipsis, 'x')
        if (cut > ELLIPSIS_TOLERANCE) note(cut, true, 'x')
      }
      first = false
      if (box.placed || at === document.body) break
    }
  }
  const round = (v: number) => Math.round(v * 100) / 100
  return { overflows: found.x > 0 || found.y > 0, clipped: found.clipped, x: round(found.x), y: round(found.y) }
}

/** each id's answer: null for an id no element carries; the first element carrying it answers */
export function overflowById(ids: unknown[]): Record<string, ElementOverflow | null> {
  const wanted = new Set(ids.filter((id): id is string => typeof id === 'string'))
  const elements = new Map<string, Element>()
  for (const el of document.querySelectorAll(`[${DOOP_ATTR.id}]`)) {
    const id = el.getAttribute(DOOP_ATTR.id)!
    if (wanted.has(id) && !elements.has(id)) elements.set(id, el)
  }
  const boxes = new Map<Element, Box>()
  const boxOf = (el: Element): Box => {
    let box = boxes.get(el)
    if (!box) boxes.set(el, (box = readBox(el)))
    return box
  }
  const answers: Record<string, ElementOverflow | null> = Object.create(null)
  for (const id of wanted) {
    const el = elements.get(id)
    answers[id] = el ? measureElement(el, boxOf) : null
  }
  return answers
}
