import type { Frame as BrowserFrame, Page } from 'puppeteer-core'
import { beforeEach, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/screenshot'
import type { DesignToken } from '../shared/designTokens'
import type { Canvas, Frame } from '../shared/types'
import { fixtureUrl, pagePerTest } from './browser'
import { canvasFrame, prepareCanvasPage } from './canvasPageFixture'

/* An integration package's part of the documents frames show (spec: integration packages, Frame
   pipeline), on the real canvas page (tests/fixtures/integrationCanvas.html). The fixture's `l10n`
   package swaps the text of the elements its translations name, marking each with a package
   attribute, and its `strip` puts the element's own text back and notes a text the person changed;
   `broken` throws from its `apply` once it has data. The page composes after the canvas's own part,
   in the browser, and what it saves of an edit is the frame's source. */

declare global {
  interface Window {
    composeHarness: {
      translate: (frameId: string, translations: Record<string, string>) => void
      translationEdits: () => { frameId: string; elementId: string; text: string }[]
      keepEdits: (keep: boolean) => void
      breakStrip: () => void
      breakCompose: (frameId: string) => void
      watchShown: (frameId: string) => void
      shown: () => number
      unwatch: () => void
    }
  }
}

const INK: DesignToken = {
  name: '--ink',
  type: 'color',
  value: 'rgb(255, 0, 0)',
  order: 1,
  updatedAt: 0,
  updatedBy: 'Tester',
}

/* a title in the canvas's ink and a paragraph, both wearing element ids */
const SOURCE =
  '<body style="margin:0"><h1 data-doop-id="title1" style="position:absolute;left:40px;top:40px;width:300px;height:50px;margin:0;color:var(--ink)">Title</h1>' +
  '<p data-doop-id="body01" style="position:absolute;left:40px;top:150px;width:300px;height:40px;margin:0">Body</p></body>'

const home: Frame = {
  ...canvasFrame({ id: 'home', name: 'Home', x: 40, y: 60, width: 480, height: 360 }),
  html: SOURCE,
}

describe.skipIf(!findBrowserPath())('integration packages composing into frames', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  let patches: { html?: string }[]
  let logged: string[]

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 1280, height: 900 })
    patches = []
    logged = []
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/frames/home')
        patches.push(JSON.parse(request.postData() ?? '{}') as { html?: string })
    })
    page.on('console', (message) => {
      if (message.type() === 'error') logged.push(message.text())
    })
    await prepareCanvasPage(page)
  })

  /** Open the fixture on the frame, with `before` done once the packages have registered and
   *  before the canvas is seeded: data a package holds as the frame first shows. */
  async function open(before?: () => Promise<unknown>) {
    await page.goto(fixtureUrl('integrationCanvas.html'))
    await page.waitForFunction(() => !!window.canvasPageHarness && !!document.querySelector('.stage'))
    await before?.()
    await page.evaluate((frames, canvas) => window.canvasPageHarness.seed(frames, canvas), [home], {
      tokens: [INK],
    } as Partial<Canvas>)
    await page.waitForSelector('[data-frame-title]')
  }

  const translate = (translations: Record<string, string>) =>
    page.evaluate((translations) => window.composeHarness.translate('home', translations), translations)

  const frameDocument = async (): Promise<BrowserFrame> =>
    (await (await page.waitForSelector('iframe[title="Home"]'))!.contentFrame())!

  const waitForText = (doc: BrowserFrame, selector: string, text: string) =>
    doc.waitForFunction((selector, text) => document.querySelector(selector)?.textContent === text, {}, selector, text)

  const storedHtml = () => page.evaluate(() => window.canvasPageHarness.frameHtml('home'))

  it('shows the package’s part composed in after the canvas’s, and keeps it out of the frame', async () => {
    await open(() => translate({ title1: 'Título' }))
    const doc = await frameDocument()
    await waitForText(doc, 'h1', 'Título')
    expect(await doc.$eval('h1', (el) => el.getAttribute('data-l10n-source'))).toBe('Title')
    /* the canvas's token values went in first, and the package changed nothing else */
    expect(await doc.$eval('h1', (el) => getComputedStyle(el).color)).toBe('rgb(255, 0, 0)')
    expect(await doc.$eval('p', (el) => el.textContent)).toBe('Body')
    expect(await storedHtml()).toBe(SOURCE)
  })

  it('composes the frame again when the package’s data changes, writing nothing', async () => {
    await open()
    const doc = await frameDocument()
    await waitForText(doc, 'h1', 'Title')
    await doc.$eval('h1', (el) => Object.assign(el, { seen: 'kept' }))

    await translate({ title1: 'Titre' })
    await waitForText(doc, 'h1', 'Titre')
    await translate({ title1: 'Título', body01: 'Corpo' })
    await waitForText(doc, 'h1', 'Título')
    await waitForText(doc, 'p', 'Corpo')
    /* the document was morphed, not reloaded: the same element took the new text */
    expect(await doc.$eval('h1', (el) => (el as Element & { seen?: string }).seen)).toBe('kept')
    expect(await storedHtml()).toBe(SOURCE)
    expect(patches).toEqual([])
  })

  it('says when the frame shows a new document: the package’s data changed, or the frame did', async () => {
    await open()
    const doc = await frameDocument()
    await waitForText(doc, 'h1', 'Title')
    await page.evaluate(() => window.composeHarness.watchShown('home'))
    const shown = () => page.evaluate(() => window.composeHarness.shown())
    /* a shown document can be followed by the runtime saying it finished loading, so each step
       waits for the count to stop moving before the next one is told apart */
    const settled = async () => {
      for (;;) {
        const before = await shown()
        await new Promise((resolve) => setTimeout(resolve, 300))
        if ((await shown()) === before) return before
      }
    }

    await translate({ title1: 'Titre' })
    await expect.poll(shown).toBeGreaterThan(0)
    /* said once the runtime has taken the composition in */
    expect(await doc.$eval('h1', (el) => el.textContent)).toBe('Titre')

    let seen = await settled()
    await page.evaluate(
      (html) => window.integrationHarness.patchFrame('home', { html, updatedAt: 1 }),
      SOURCE.replace('>Body<', '>Corps<'),
    )
    await expect.poll(shown).toBeGreaterThan(seen)
    expect(await doc.$eval('p', (el) => el.textContent)).toBe('Corps')
    expect(await doc.$eval('h1', (el) => el.textContent)).toBe('Titre')

    /* and when the shown document's look changes as it finishes loading: here a font arrives */
    seen = await settled()
    await doc.evaluate(() => document.fonts.dispatchEvent(new Event('loadingdone')))
    await expect.poll(shown).toBeGreaterThan(seen)

    /* no more once the package stops listening */
    seen = await settled()
    await page.evaluate(() => window.composeHarness.unwatch())
    await translate({ title1: 'Título' })
    await waitForText(doc, 'h1', 'Título')
    expect(await settled()).toBe(seen)
    expect(patches).toEqual([])
  })

  /** Type `text` over the text of `selector` in the frame, as a double-click and typing do, and end
   *  the edit. */
  async function editText(doc: BrowserFrame, selector: string, text: string) {
    const inner = await doc.$eval(selector, (el) => el.getBoundingClientRect().toJSON() as DOMRect)
    const outer = await page.$eval('iframe[title="Home"]', (el) => el.getBoundingClientRect().toJSON() as DOMRect)
    const zoom = outer.width / home.width
    await page.mouse.click(outer.x + (inner.x + 5) * zoom, outer.y + (inner.y + 5) * zoom, { count: 2 })
    await doc.waitForSelector('[contenteditable]')
    await page.keyboard.type(text)
    await page.keyboard.press('Escape')
  }

  it('leaves the frame alone when a person edits the composed text: the package’s strip takes the edit', async () => {
    await open(() => translate({ title1: 'Título' }))
    const doc = await frameDocument()
    await waitForText(doc, 'h1', 'Título')
    /* every text the title shows from here on, and any redundant doop:html reposts */
    await doc.evaluate(() => {
      const seen: string[] = []
      const htmlPosts: unknown[] = []
      Object.assign(window, { seen, htmlPosts })
      window.addEventListener('message', (event) => {
        if (event.data && typeof event.data === 'object' && (event.data as { type?: string }).type === 'doop:html') {
          htmlPosts.push(event.data)
        }
      })
      new MutationObserver(() => {
        const text = document.querySelector('h1')?.textContent ?? ''
        if (seen.at(-1) !== text) seen.push(text)
      }).observe(document.documentElement, { subtree: true, childList: true, characterData: true })
    })
    await editText(doc, 'h1', 'Editado')

    await expect
      .poll(async () => (await page.evaluate(() => window.composeHarness.translationEdits())).at(-1))
      .toEqual({ frameId: 'home', elementId: 'title1', text: 'Editado' })
    /* the package took the edit as its translation, and the frame shows it composed */
    await waitForText(doc, 'h1', 'Editado')
    /* kept as the package's data before its strip returned, the edit is never followed by the
       stored translation, not even for a moment: the editor had nothing to put back, and does
       not redundantly repost doop:html */
    await new Promise((resolve) => setTimeout(resolve, 300))
    const seen = await doc.evaluate(() => (window as unknown as { seen: string[] }).seen)
    expect(seen.at(-1)).toBe('Editado')
    expect(seen.slice(seen.indexOf('Editado'))).not.toContain('Título')
    const htmlPosts = await doc.evaluate(() => (window as unknown as { htmlPosts: unknown[] }).htmlPosts)
    expect(htmlPosts).toEqual([])
    expect(await doc.$eval('h1', (el) => el.getAttribute('data-l10n-source'))).toBe('Title')
    /* what the runtime sent back, stripped, is the stored source over again (the runtime's mark on
       the edited title and its own spelling of the document aside): nothing was written */
    expect(patches).toEqual([])
    expect(await storedHtml()).toBe(SOURCE)
  })

  it('shows what is stored again when the package’s strip takes an edit of its part without keeping it', async () => {
    await open(() => translate({ title1: 'Título' }))
    await page.evaluate(() => window.composeHarness.keepEdits(false))
    const doc = await frameDocument()
    await waitForText(doc, 'h1', 'Título')
    await editText(doc, 'h1', 'Editado')
    /* nothing of the edit is saved, so the frame shows the stored design, composed, again */
    await waitForText(doc, 'h1', 'Título')
    expect(await doc.$eval('h1', (el) => el.getAttribute('data-l10n-source'))).toBe('Title')
    expect(patches).toEqual([])
    expect(await storedHtml()).toBe(SOURCE)
  })

  it('refuses a save whose package strip fails, with a notice, and shows what is stored', async () => {
    await open(() => translate({ title1: 'Título' }))
    const doc = await frameDocument()
    await waitForText(doc, 'h1', 'Título')
    await page.evaluate(() => window.composeHarness.breakStrip())
    await editText(doc, 'p', 'Corpo')
    await expect
      .poll(() => page.evaluate(() => window.integrationHarness.notice()))
      .toContain('Not saved: the l10n integration could not take its part out of this frame')
    await waitForText(doc, 'p', 'Body')
    expect(patches).toEqual([])
    expect(await storedHtml()).toBe(SOURCE)
  })

  it('saves an edit of the frame’s own text beside a composed one, as the source', async () => {
    await open(() => translate({ title1: 'Título' }))
    const doc = await frameDocument()
    await waitForText(doc, 'h1', 'Título')
    await editText(doc, 'p', 'Corpo')

    await expect.poll(() => patches.at(-1)?.html).toContain('>Corpo</p>')
    /* every save carries the paragraph's edit: none was sent for the composed title alone, and
       what was sent is the frame's source, the title keeping its own text */
    for (const patch of patches) {
      expect(patch.html).not.toContain('>Body</p>')
      expect(patch.html).not.toContain('data-l10n-source')
      expect(patch.html).toContain('>Title</h1>')
    }
    expect(await storedHtml()).toContain('>Corpo</p>')
    expect(await storedHtml()).toContain('>Title</h1>')
    expect(await page.evaluate(() => window.composeHarness.translationEdits())).toEqual([])
    /* the frame still shows the title composed */
    expect(await doc.$eval('h1', (el) => el.textContent)).toBe('Título')
  })

  it('leaves out the part of a package whose apply throws, and says so once', async () => {
    await open(() => page.evaluate(() => window.composeHarness.breakCompose('home')))
    const doc = await frameDocument()
    /* the canvas's own composition */
    await doc.waitForFunction(() => getComputedStyle(document.querySelector('h1')!).color === 'rgb(255, 0, 0)')
    expect(await doc.$eval('h1', (el) => el.textContent)).toBe('Title')

    /* the other package's part still goes in, after the canvas's */
    await translate({ title1: 'Título' })
    await waitForText(doc, 'h1', 'Título')
    await translate({ title1: 'Titre' })
    await waitForText(doc, 'h1', 'Titre')
    expect(await doc.$eval('h1', (el) => getComputedStyle(el).color)).toBe('rgb(255, 0, 0)')
    expect(logged.filter((line) => line.startsWith('[integrations] broken compose.apply failed'))).toHaveLength(1)
  })
})
