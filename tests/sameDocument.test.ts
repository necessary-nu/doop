// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { sameDocument } from '../src/lib/sameDocument'

/* Whether a document a frame's runtime sent back is the stored source over again (FrameView's
   save path sends nothing then): read as the runtime holds a document, so a source that comes back
   respelled, or with the runtime's mark on a text a person typed in, is the same; any change to
   what the document holds is not. */

const STORED =
  '<!DOCTYPE html>\n<html lang=en><head><title>Home</title></head>\n' +
  "<body class='page'><h1 data-doop-id=abc123 style='color:red'>Title</h1><p>Caf&eacute; &amp; more<br/></p></body></html>\n"

/** STORED as the runtime serializes the document it holds: the line after `</html>` is the
 *  body's, where the parser puts it. */
const SERIALIZED =
  '<!doctype html>\n<html lang="en"><head><title>Home</title></head>' +
  '<body class="page"><h1 data-doop-id="abc123" style="color:red">Title</h1><p>Café &amp; more<br></p>\n</body></html>'

describe('sameDocument', () => {
  it('reads a source the runtime respelled as the same document', () => {
    expect(sameDocument(SERIALIZED, STORED)).toBe(true)
    expect(sameDocument(STORED, STORED)).toBe(true)
  })

  it('reads a fragment as the document the parser makes of it', () => {
    expect(sameDocument('<!doctype html>\n<html><head></head><body><p>One</p></body></html>', '<p>One</p>')).toBe(true)
  })

  it('leaves out the mark the runtime puts on a text a person typed in', () => {
    const marked = SERIALIZED.replace('<h1 ', '<h1 data-doop-text="" ')
    expect(sameDocument(marked, STORED)).toBe(true)
    expect(sameDocument(STORED, marked)).toBe(true)
  })

  it('tells a change to the text, an attribute, the head or the root apart', () => {
    expect(sameDocument(SERIALIZED.replace('>Title<', '>Titles<'), STORED)).toBe(false)
    expect(sameDocument(SERIALIZED.replace('color:red', 'color:blue'), STORED)).toBe(false)
    expect(sameDocument(SERIALIZED.replace('class="page"', 'class="page dark"'), STORED)).toBe(false)
    expect(sameDocument(SERIALIZED.replace('<title>Home</title>', '<title>Away</title>'), STORED)).toBe(false)
    expect(sameDocument(SERIALIZED.replace('lang="en"', 'lang="fr"'), STORED)).toBe(false)
    /* the mark taken out, the rest of the edit still counts */
    expect(sameDocument(SERIALIZED.replace('<h1 ', '<h1 data-doop-text="" ').replace('Title', 'Tile'), STORED)).toBe(
      false,
    )
  })

  it('counts the mark’s text as text when it is the content', () => {
    const stored = '<html><head></head><body><code>&lt;p data-doop-text=""&gt;</code></body></html>'
    expect(sameDocument(stored.replace(' data-doop-text=""', ''), stored)).toBe(false)
  })
})
