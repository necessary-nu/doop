import { DOOP_ATTR } from '../../shared/doopAttrs'

/**
 * Whether two sources of a frame are the same document as a frame's runtime holds one: what
 * FrameView's save path asks before it sends what the runtime sent back, which is often the stored
 * source over again. An integration's `strip` put back what was composed in, a person left a text
 * edit without changing anything, and so on.
 *
 * Two readings make documents that differ as strings the same:
 * - The runtime serializes the document it holds, so a source written by hand or by an agent comes
 *   back respelled though nothing in it changed (quotes, entities, a doctype, `<br/>`). Both are
 *   read the way the runtime takes a document in (`render` in src/frame-runtime/morph.ts): the
 *   root's attributes, the head and the body, each as the parser makes them, which leaves out what
 *   the runtime never keeps (whitespace or a comment between the head and the body).
 * - The runtime marks every element a person types in `data-doop-text`, so that a text layer whose
 *   markup the editing changed (a paragraph turned into a list) stays one layer. Where the markup
 *   did not change, the mark adds nothing: the element is already picked as one text layer, and the
 *   next edit marks it again. So it is left out, and an edit that changed nothing else is no change.
 */
export function sameDocument(a: string, b: string): boolean {
  return a === b || canonical(a) === canonical(b)
}

/* A save compares the runtime's document with the store's source, which is most often the last
   save's: that one is kept, rather than parsed again. */
const recent = new Map<string, string>()
const KEPT = 2

function canonical(html: string): string {
  const known = recent.get(html)
  if (known !== undefined) return known
  const doc = new DOMParser().parseFromString(html, 'text/html')
  for (const marked of doc.querySelectorAll(`[${DOOP_ATTR.text}]`)) marked.removeAttribute(DOOP_ATTR.text)
  const root = (doc.documentElement.cloneNode(false) as Element).outerHTML
  const read = `${root}\n${doc.head.outerHTML}\n${doc.body.outerHTML}`
  recent.set(html, read)
  for (const oldest of recent.keys()) {
    if (recent.size <= KEPT) break
    recent.delete(oldest)
  }
  return read
}
