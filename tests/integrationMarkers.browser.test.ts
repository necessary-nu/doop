import type { Page } from 'puppeteer-core'
import { beforeEach, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/screenshot'
import type { Frame } from '../shared/types'
import { pagePerTest } from './browser'
import { canvasFrame, prepareCanvasPage, showCanvasPage } from './canvasPageFixture'

/* Integration packages on the real canvas page (tests/fixtures/integrationCanvas.html;
   spec: integration packages, `useMarkers` and Client API). The fixture
   registers three packages before the page mounts: `planning` and `l10n` draw
   the markers a test hands them, `broken` throws from its hook on demand. */

interface GivenMarker {
  frameId: string
  elementId: string
  label: string
  clickable?: boolean
}

declare global {
  interface Window {
    integrationHarness: {
      setMarkers: (id: string, markers: GivenMarker[]) => void
      breakMarkers: () => void
      clicks: () => string[]
      patchFrame: (id: string, patch: Partial<Frame>) => void
      selectedElement: () => unknown
      notice: () => string | null
      undo: () => Promise<void>
      redo: () => Promise<void>
      saveFrameHtml: (id: string, html: string) => void
      link: () => void
      linked: () => { state: string; calls: string[] }
      ensureElementId: (frameId: string, selector: string) => Promise<string>
    }
  }
}

/* a title and a paragraph that wear element ids, and a link that does not */
const design = (titleLeft: number) =>
  `<body style="margin:0"><h1 data-doop-id="title1" style="position:absolute;left:${titleLeft}px;top:40px;width:200px;height:50px;margin:0">Title</h1>` +
  '<p data-doop-id="body01" style="position:absolute;left:30px;top:150px;width:300px;height:40px;margin:0">Body</p>' +
  '<a style="position:absolute;left:30px;top:250px">Read more</a></body>'

const home: Frame = {
  ...canvasFrame({ id: 'home', name: 'Home', x: 40, y: 60, width: 480, height: 360 }),
  html: design(60),
}

describe.skipIf(!findBrowserPath())('integration package markers', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1280, height: 900 })
    /* the file's pages share one browser context, and so its storage: a switch one test left off stays off */
    await page.evaluateOnNewDocument(() => localStorage.removeItem('doop:view-options'))
    await prepareCanvasPage(page)
    await showCanvasPage(page, [home], '', {}, 'integrationCanvas.html')
  })

  const setMarkers = (id: string, markers: GivenMarker[]) =>
    page.evaluate((id, markers) => window.integrationHarness.setMarkers(id, markers), id, markers)

  /** Where an element of the frame has its top-right corner on screen. */
  async function corner(selector: string) {
    const iframe = (await page.$('iframe[title="Home"]'))!
    const box = await iframe.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return { x: rect.x, y: rect.y, width: rect.width }
    })
    const rect = await (await iframe.contentFrame())!.$eval(selector, (el) => {
      const r = el.getBoundingClientRect()
      return { right: r.right, top: r.top }
    })
    const zoom = box.width / home.width
    return { x: box.x + rect.right * zoom, y: box.y + rect.top * zoom }
  }

  /** Where the row of markers on an element is anchored on screen: its right end, half way up. */
  const anchor = (elementId: string) =>
    page.$eval(`[data-marker-element="${elementId}"]`, (row) => {
      const rect = row.getBoundingClientRect()
      return { x: rect.right, y: rect.top + rect.height / 2 }
    })

  async function markedOn(selector: string, elementId: string) {
    await page.waitForSelector(`[data-marker-element="${elementId}"]`)
    await expect
      .poll(async () => {
        const [at, want] = [await anchor(elementId), await corner(selector)]
        return Math.max(Math.abs(at.x - want.x), Math.abs(at.y - want.y))
      })
      .toBeLessThan(1.5)
  }

  const labels = (elementId: string) =>
    page.$$eval(`[data-marker-element="${elementId}"] [data-integration-marker]`, (chips) =>
      chips.map((chip) => `${chip.getAttribute('data-integration-marker')}:${chip.textContent}`),
    )

  async function toggleFromZoomMenu(label: string) {
    await page.click('button[aria-label="Zoom level"]')
    await page.waitForSelector('[role="menu"]')
    await page.evaluate((label) => {
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent === label,
      )
      if (!item) throw new Error(`no menu item "${label}"`)
      item.click()
    }, label)
    await page.waitForSelector('[role="menu"]', { hidden: true })
  }

  it('sits each marker on its element, beside the other packages’ there, and follows the element', async () => {
    await setMarkers('planning', [
      /* not in the frame: located first, and never drawn */
      { frameId: 'home', elementId: 'zzzzzz', label: 'ENG-0' },
      { frameId: 'home', elementId: 'title1', label: 'ENG-42' },
      { frameId: 'home', elementId: 'body01', label: 'ENG-7' },
    ])
    await setMarkers('l10n', [{ frameId: 'home', elementId: 'title1', label: 'pt-BR' }])
    await markedOn('h1', 'title1')
    await markedOn('p', 'body01')
    expect(await labels('title1')).toEqual(['planning:ENG-42', 'l10n:pt-BR'])
    expect(await page.$('[data-marker-element="zzzzzz"]')).toBeNull()

    await page.evaluate(() => window.integrationHarness.patchFrame('home', { x: 300, y: 200 }))
    await markedOn('h1', 'title1')

    /* the element moves inside the frame */
    await page.evaluate((html) => window.integrationHarness.patchFrame('home', { html, updatedAt: 5 }), design(180))
    await markedOn('h1', 'title1')

    /* and is no longer there */
    await page.evaluate(
      (html) => window.integrationHarness.patchFrame('home', { html, updatedAt: 6 }),
      design(180).replace(' data-doop-id="title1"', ''),
    )
    await page.waitForSelector('[data-marker-element="title1"]', { hidden: true })
    expect(await page.$('[data-marker-element="body01"]')).not.toBeNull()
  })

  it('hides one package’s markers from the zoom pill’s menu, and remembers it', async () => {
    await setMarkers('planning', [{ frameId: 'home', elementId: 'title1', label: 'ENG-42' }])
    await setMarkers('l10n', [{ frameId: 'home', elementId: 'body01', label: 'pt-BR' }])
    await markedOn('h1', 'title1')
    await markedOn('p', 'body01')

    await toggleFromZoomMenu('Hide Planning markers')
    await page.waitForSelector('[data-marker-element="title1"]', { hidden: true })
    expect(await page.$('[data-marker-element="body01"]')).not.toBeNull()
    expect(
      await page.evaluate(() => JSON.parse(localStorage.getItem('doop:view-options') ?? '{}').hiddenMarkers),
    ).toEqual(['planning'])

    await toggleFromZoomMenu('Show Planning markers')
    await markedOn('h1', 'title1')
  })

  it('makes a marker with an action a button whose press stays off the frame', async () => {
    await setMarkers('planning', [{ frameId: 'home', elementId: 'title1', label: 'ENG-42', clickable: true }])
    const chip = (await page.waitForSelector('[data-marker-element="title1"] button[data-integration-marker]'))!
    expect(await chip.evaluate((el) => el.getAttribute('aria-label'))).toBe('planning: ENG-42')
    await chip.click()
    expect(await page.evaluate(() => window.integrationHarness.clicks())).toEqual(['ENG-42'])
    expect(await page.evaluate(() => window.integrationHarness.selectedElement())).toBeNull()
  })

  it('keeps the other packages’ markers when one package’s hook throws', async () => {
    await setMarkers('planning', [{ frameId: 'home', elementId: 'title1', label: 'ENG-42' }])
    await setMarkers('l10n', [{ frameId: 'home', elementId: 'title1', label: 'pt-BR' }])
    await markedOn('h1', 'title1')
    await page.evaluate(() => window.integrationHarness.breakMarkers())
    await markedOn('h1', 'title1')
    expect(await labels('title1')).toEqual(['planning:ENG-42', 'l10n:pt-BR'])
    expect(await page.$('[data-slot="error-fallback"]')).toBeNull()
  })
})

describe.skipIf(!findBrowserPath())('the client API on the canvas page', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  /* what the page saved, and the elements it asked the server to stamp */
  let saved: Record<string, unknown>[]
  let stampRequests: string[]

  beforeEach(async () => {
    saved = []
    stampRequests = []
    page = await pages.open()
    await page.setViewport({ width: 1280, height: 900 })
    await prepareCanvasPage(page, (request) => {
      const url = new URL(request.url())
      if (request.method() === 'PATCH' && url.pathname === '/api/frames/home') {
        const patch = JSON.parse(request.postData() ?? '{}') as Record<string, unknown>
        saved.push(patch)
        return { ...home, ...patch, updatedAt: saved.length }
      }
      if (request.method() === 'POST' && url.pathname === '/api/frames/home/element-id') {
        stampRequests.push((JSON.parse(request.postData() ?? '{}') as { selector: string }).selector)
        return { elementId: 'stmp01', frameUpdatedAt: 1 }
      }
      return undefined
    })
    await showCanvasPage(page, [home], '', {}, 'integrationCanvas.html')
  })

  const html = () => page.evaluate(() => window.canvasPageHarness.frameHtml('home'))
  const save = (html: string) => page.evaluate((html) => window.integrationHarness.saveFrameHtml('home', html), html)
  const undo = () => page.evaluate(() => window.integrationHarness.undo())
  const redo = () => page.evaluate(() => window.integrationHarness.redo())
  const linked = () => page.evaluate(() => window.integrationHarness.linked())

  it('makes each saveFrameHtml one undo step', async () => {
    await save(design(100))
    await save(design(140))
    await expect.poll(() => saved.length).toBe(2)

    await undo()
    expect(await html()).toBe(design(100))
    expect(saved.at(-1)).toMatchObject({ html: design(100) })
    await undo()
    expect(await html()).toBe(home.html)
    await redo()
    expect(await html()).toBe(design(100))
  })

  it('undoes and redoes a package’s step through the package’s own functions', async () => {
    await save(design(100))
    await page.evaluate(() => window.integrationHarness.link())

    await undo()
    expect(await linked()).toEqual({ state: 'unlinked', calls: ['undo'] })
    expect(await html()).toBe(design(100))
    await undo()
    expect(await html()).toBe(home.html)

    await redo()
    await redo()
    expect(await linked()).toEqual({ state: 'linked', calls: ['undo', 'redo'] })
    expect(await html()).toBe(design(100))
  })

  it('stamps an element once and answers the same id after', async () => {
    const ensure = (selector: string) =>
      page.evaluate((selector) => window.integrationHarness.ensureElementId('home', selector), selector)
    expect(await ensure('body > a')).toBe('stmp01')
    expect(stampRequests).toEqual(['body > a'])

    /* the stamped frame reaches the page through the room */
    await page.evaluate(
      (html) => window.integrationHarness.patchFrame('home', { html, updatedAt: 1 }),
      home.html.replace('<a ', '<a data-doop-id="stmp01" '),
    )
    expect(await ensure('body > a')).toBe('stmp01')
    expect(await ensure('body > h1')).toBe('title1')
    expect(stampRequests).toEqual(['body > a'])
  })
})
