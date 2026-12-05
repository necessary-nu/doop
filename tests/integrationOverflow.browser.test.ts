import type { Page } from 'puppeteer-core'
import { beforeEach, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/screenshot'
import type { ElementOverflow } from '../src/lib/frameBridge'
import { fixtureUrl, pagePerTest } from './browser'

interface OverflowHarness {
  show: (html: string) => Promise<void>
  measure: (frameId: string, ids: string[]) => Promise<Record<string, ElementOverflow | null> | null>
}
type OverflowWindow = { overflowHarness: OverflowHarness }

const LONG = 'A label translated far too long'

/* buttons 80px wide (78px inside the border, 62px of it for text), and a
   page of the cases the overflow request tells apart */
const DESIGN = `<!doctype html><html><head><style>
  * { box-sizing: border-box }
  body { margin: 0; font: 16px/1.25 sans-serif }
  .button { width: 80px; padding: 0 8px; border: 1px solid; white-space: nowrap }
  .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
</style></head><body>
  <div class="button" data-doop-id="runsby">${LONG}</div>
  <div class="button" data-doop-id="fitsin">OK</div>
  <div class="button ellipsis" data-doop-id="cutoff">${LONG}</div>
  <div class="button" style="display: flex"><span data-doop-id="inflex">${LONG}</span></div>
  <div class="button" data-doop-id="holder"><span class="ellipsis" style="display: block">${LONG}</span></div>
  <div style="width: 80px; height: 20px" data-doop-id="wraps">one two three four five six</div>
  <h1 style="margin: 0; font-size: 48px; line-height: 1" data-doop-id="solid">Title</h1>
  <div style="position: relative; width: 40px; height: 40px" data-doop-id="avatar">
    <span style="position: absolute; top: -8px; right: -12px" data-doop-id="badge">99+</span>
  </div>
  <div style="width: 80px; overflow-x: auto; white-space: nowrap"><span data-doop-id="scrolls">${LONG}</span></div>
  <p style="display: none" data-doop-id="unseen">${LONG}</p>
  <div style="width: 80px"><canvas style="display: block; width: 80.6px; height: 4px" data-doop-id="nearly"></canvas></div>
  <div style="width: 80px"><canvas style="display: block; width: 82px; height: 4px" data-doop-id="wider"></canvas></div>
  <div class="ellipsis" style="width: 80px"><canvas style="width: 80.5px; height: 4px" data-doop-id="dotted"></canvas></div>
  <div style="transform: scale(0.5); transform-origin: top left">
    <div style="width: 100px; height: 24px; border: 2px solid; padding: 0 4px; font-size: 16px; line-height: 20px; white-space: nowrap" data-doop-id="scaled-fits">OK</div>
    <div style="width: 80px; height: 24px; border: 2px solid; padding: 0 4px; font-size: 16px; line-height: 20px; white-space: nowrap" data-doop-id="scaled-over">${LONG}</div>
  </div>
  <div style="writing-mode: vertical-rl; width: 48px; height: 200px; font-size: 48px; line-height: 1" data-doop-id="vertical-fits">Hi</div>
  <div style="writing-mode: vertical-rl; width: 48px; height: 40px; font-size: 16px; line-height: 20px; white-space: nowrap" data-doop-id="vertical-over">${LONG}</div>
</body></html>`

const FITS: ElementOverflow = { overflows: false, clipped: false, x: 0, y: 0 }

/* The frame runtime's overflow request (spec: integration packages, Frame
   pipeline), asked through the client API's measureOverflow: whether each
   element's content fits its box, for a package asking whether a translated
   label still fits its button. */
describe.skipIf(!findBrowserPath())('the overflow request', () => {
  const pages = pagePerTest()
  let page: Page

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(5_000)
    await page.goto(fixtureUrl('integrationOverflow.html'))
    await page.waitForFunction(() => 'overflowHarness' in window)
    await page.evaluate((html) => (window as unknown as OverflowWindow).overflowHarness.show(html), DESIGN)
  })

  async function measure(ids: string[], frameId = 'f') {
    return page.evaluate(
      (frameId, ids) => (window as unknown as OverflowWindow).overflowHarness.measure(frameId, ids),
      frameId,
      ids,
    )
  }

  async function one(id: string): Promise<ElementOverflow | null> {
    return (await measure([id]))?.[id] ?? null
  }

  it('reports a label whose text runs past its button, and not one that fits', async () => {
    const answer = await measure(['runsby', 'fitsin'])
    expect(answer?.fitsin).toEqual(FITS)
    expect(answer?.runsby).toMatchObject({ overflows: true, clipped: false, y: 0 })
    expect(answer?.runsby?.x).toBeGreaterThan(20)
  })

  it('reports text an ellipsis cut off, asked of the clipping box or of a box around it', async () => {
    expect(await one('cutoff')).toMatchObject({ overflows: true, clipped: true, y: 0 })
    expect(await one('holder')).toMatchObject({ overflows: true, clipped: true, y: 0 })
  })

  it('holds a label with no box of its own to the box it sits in', async () => {
    /* a flex item as wide as its text: its own box fits it, the button does not */
    expect(await one('inflex')).toMatchObject({ overflows: true, clipped: false })
  })

  it('reports lines that wrap past a box of fixed height', async () => {
    const wraps = await one('wraps')
    expect(wraps).toMatchObject({ overflows: true, clipped: false, x: 0 })
    expect(wraps?.y).toBeGreaterThan(10)
  })

  it('measures a line by its line height, not its glyphs', async () => {
    expect(await one('solid')).toEqual(FITS)
  })

  it('leaves out what is placed on purpose or scrolls', async () => {
    const answer = await measure(['avatar', 'badge', 'scrolls'])
    expect(answer).toEqual({ avatar: FITS, badge: FITS, scrolls: FITS })
  })

  it('allows a pixel for rounding, except where an ellipsis shows', async () => {
    const answer = await measure(['nearly', 'wider', 'dotted'])
    expect(answer?.nearly).toEqual(FITS)
    expect(answer?.wider).toMatchObject({ overflows: true, clipped: false, y: 0 })
    expect(answer?.wider?.x).toBeCloseTo(2, 1)
    expect(answer?.dotted).toMatchObject({ overflows: true, clipped: true, y: 0 })
    expect(answer?.dotted?.x).toBeCloseTo(0.5, 1)
  })

  it('answers an id no element carries as not found, and an element not laid out as fitting', async () => {
    expect(await measure(['nosuch', 'unseen'])).toEqual({ nosuch: null, unseen: FITS })
  })

  it('answers nothing for a frame that is not mounted', async () => {
    expect(await measure(['runsby'], 'elsewhere')).toBeNull()
  })

  it('scales borders, padding and line-height inside CSS transform: scale()', async () => {
    const answer = await measure(['scaled-fits', 'scaled-over'])
    expect(answer?.['scaled-fits']).toEqual(FITS)
    expect(answer?.['scaled-over']).toMatchObject({ overflows: true, clipped: false, y: 0 })
    expect(answer?.['scaled-over']?.x).toBeGreaterThan(10)
  })

  it('applies line-height along the block axis in vertical writing-mode', async () => {
    const answer = await measure(['vertical-fits', 'vertical-over'])
    expect(answer?.['vertical-fits']).toEqual(FITS)
    expect(answer?.['vertical-over']).toMatchObject({ overflows: true, clipped: false, x: 0 })
    expect(answer?.['vertical-over']?.y).toBeGreaterThan(20)
  })
})
