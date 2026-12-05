import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { HTTPRequest, Page } from 'puppeteer-core'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { pageHtml, type BuildManifest } from '../server/pageHtml'
import { findBrowserPath } from '../server/screenshot'
import type { PagePackage } from '../shared/integrationPage'
import { INTEGRATION_CLIENT_LOAD_MS } from '../src/integrations/clientImport'
import { browserRig, pagePerTest } from './browser'

/* An integration package's client in the real app (spec: integration packages, Client loading):
   the built app's index.html as server/pageHtml.ts writes it, served for the Integrations page,
   with the package files at /integrations/<id>/ and the API answered by the test. src/main.tsx
   imports each listed client.js before the app mounts and registers it, so the fixture's card
   shows on the page beside the built-ins'. */

const FIXTURE = 'tests/fixtures/integrations/fixture'

/* what the package folders hold, by the path the page loads it from; a listed path missing here is a 404 */
const FILES: Record<string, { type: string; body: string }> = {
  '/integrations/fixture/client.js': {
    type: 'text/javascript',
    body: readFileSync(path.join(FIXTURE, 'client.js'), 'utf8'),
  },
  '/integrations/fixture/client.css': {
    type: 'text/css',
    body: readFileSync(path.join(FIXTURE, 'client.css'), 'utf8'),
  },
  '/integrations/throws/client.js': {
    type: 'text/javascript',
    body: "throw new Error('the throws package fails as it loads')\n",
  },
  '/integrations/shapeless/client.js': { type: 'text/javascript', body: 'export default 42\n' },
  '/integrations/stalls/client.js': {
    type: 'text/javascript',
    body: "await new Promise(() => {})\nexport default { id: 'stalls', name: 'Stalls' }\n",
  },
  '/integrations/linear/client.js': {
    type: 'text/javascript',
    body: "export default { id: 'linear', name: 'Not Linear' }\n",
  },
}

const fixture: PagePackage = {
  id: 'fixture',
  version: '1.0.0',
  client: '/integrations/fixture/client.js?v=0123456789ab',
  css: '/integrations/fixture/client.css?v=ba9876543210',
}
const broken: PagePackage[] = [
  { id: 'throws', version: '0.1.0', client: '/integrations/throws/client.js?v=1' },
  { id: 'missing', version: '0.1.0', client: '/integrations/missing/client.js?v=1' },
  { id: 'shapeless', version: '0.1.0', client: '/integrations/shapeless/client.js?v=1' },
  /* an id the page already has: the server refuses a built-in's id, and the page does too */
  { id: 'linear', version: '0.1.0', client: '/integrations/linear/client.js?v=1' },
]

/* clients the page cannot wait for: a response that never completes, a module that awaits forever,
   and one answered only after the page stopped waiting */
const slow: PagePackage[] = [
  { id: 'hangs', version: '0.1.0', client: '/integrations/hangs/client.js?v=1' },
  { id: 'stalls', version: '0.1.0', client: '/integrations/stalls/client.js?v=1' },
  { id: 'late', version: '0.1.0', client: '/integrations/late/client.js?v=1' },
]
const LATE_CLIENT = `import { createElement } from 'react'
window.lateEvaluated = true
export default { id: 'late', name: 'Late', SettingsCard: () => createElement('div', { 'data-late-card': '' }, 'Late') }
`

const SESSION = { user: { id: 'u', name: 'Tester', email: 'tester@test.dev' }, session: { id: 's', userId: 'u' } }

function apiAnswer(pathname: string, packages: PagePackage[]): unknown {
  switch (pathname) {
    case '/api/auth/get-session':
      return SESSION
    case '/api/integrations':
      /* the server loaded every package the page lists */
      return {
        meta: { enabled: false, connected: false },
        packages: packages.map(({ id, version }) => ({ id, name: id, version, loaded: true })),
      }
    case '/api/workspaces':
      return { workspaces: [], billing: { enabled: false } }
    case '/api/canvases':
    case '/api/automations':
      return []
    default:
      return {}
  }
}

describe.skipIf(!findBrowserPath())('integration package clients', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page
  let index: string
  let manifest: BuildManifest
  let logged: string[]
  let pageErrors: string[]

  beforeAll(() => {
    const { builtDir } = browserRig()
    index = readFileSync(path.join(builtDir, 'index.html'), 'utf8')
    manifest = JSON.parse(readFileSync(path.join(builtDir, '.vite', 'manifest.json'), 'utf8')) as BuildManifest
  })

  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1280, height: 900 })
    logged = []
    pageErrors = []
    page.on('console', (message) => {
      if (message.type() === 'error') logged.push(message.text())
    })
    page.on('pageerror', (error) => pageErrors.push(String(error)))
  })

  /** Open the Integrations page; `held` answers the requests for the paths it names itself, or never. */
  async function openIntegrations(packages: PagePackage[], held: Record<string, (request: HTTPRequest) => void> = {}) {
    const origin = new URL(browserRig().fixtureOrigin).origin
    const html = pageHtml(index, manifest, packages)
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      const url = new URL(request.url())
      /* a font host or anything else outside the test stays out of it */
      if (url.origin !== origin) return void request.abort()
      const hold = held[url.pathname]
      if (hold) return hold(request)
      const file = FILES[url.pathname]
      if (url.pathname === '/integrations')
        return void request.respond({ status: 200, contentType: 'text/html', body: html })
      if (file) return void request.respond({ status: 200, contentType: file.type, body: file.body })
      if (url.pathname.startsWith('/integrations/')) return void request.respond({ status: 404, body: '' })
      if (url.pathname.startsWith('/api/'))
        return void request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(apiAnswer(url.pathname, packages)),
        })
      void request.continue()
    })
    /* a request held unanswered keeps the page's load event from ever firing */
    await page.goto(`${origin}/integrations`, { waitUntil: 'domcontentloaded' })
  }

  /** The Integrations page has mounted and drawn its connection cards. */
  async function mounted() {
    await page.waitForFunction(() => document.querySelector('[data-slot="dash-title"]')?.textContent === 'Integrations')
    await page.waitForFunction(() => document.body.textContent?.includes('Meta Ads'))
  }

  it('imports a package’s client before the app mounts and renders its card on the app’s React and modules', async () => {
    await openIntegrations([fixture])
    await mounted()
    const card = await page.waitForSelector('[data-fixture-card]')
    expect(await card!.evaluate((el) => el.querySelector('[data-fixture-clicks]')?.textContent)).toBe('Clicked 0 times')

    /* its own state, from `react` through the import map */
    await clickButton('Count')
    await clickButton('Count')
    await page.waitForFunction(() => document.querySelector('[data-fixture-clicks]')?.textContent === 'Clicked 2 times')

    /* the app's own theme, from `@doop-design/integration-api`, following the system's */
    for (const scheme of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }])
      await page.waitForFunction(
        (scheme) => document.querySelector('[data-fixture-theme]')?.textContent === scheme,
        {},
        scheme,
      )
    }

    /* its stylesheet, which reads the app's design tokens (the brand colour of the theme in use) */
    const style = await card!.evaluate((el) => {
      const brand = document.createElement('span')
      brand.style.color = 'var(--brand)'
      document.body.append(brand)
      const computed = getComputedStyle(el)
      const seen = { color: computed.color, outline: computed.outlineColor, brand: getComputedStyle(brand).color }
      brand.remove()
      return seen
    })
    expect(style.outline).toBe('rgb(1, 2, 3)')
    expect(style.brand).toMatch(/^rgb\(/)
    expect(style.color).toBe(style.brand)

    /* the built-ins are still listed beside it */
    expect(await page.evaluate(() => document.body.textContent?.includes('Linear'))).toBe(true)
    expect(pageErrors).toEqual([])
    expect(logged.filter((line) => line.includes('[integrations]'))).toEqual([])
  })

  it('skips a client that fails to import or exports no integration of its id, and the app still mounts', async () => {
    await openIntegrations([...broken, fixture])
    await mounted()
    await page.waitForSelector('[data-fixture-card]')
    const said = logged.filter((line) => line.includes('[integrations]'))
    expect(said).toEqual([
      expect.stringContaining('throws did not load in this browser: the throws package fails as it loads'),
      expect.stringContaining('missing did not load in this browser'),
      expect.stringContaining('shapeless did not load in this browser'),
      expect.stringContaining('linear did not load in this browser: an integration with this id is already registered'),
    ])
    /* and the page lists which did not load here, with why */
    const rows = await page.$$eval('[data-slot="card-row"]', (els) => els.map((el) => el.textContent))
    expect(rows).toEqual([
      'throws0.1.0the throws package fails as it loadsNot loaded in this browser',
      expect.stringMatching(/^missing0\.1\.0.+Not loaded in this browser$/),
      'shapeless0.1.0client.js\'s default export is not an integration with the id "shapeless"Not loaded in this browser',
      'linear0.1.0an integration with this id is already registeredNot loaded in this browser',
      'fixture1.0.0',
    ])
    expect(pageErrors).toEqual([])
  })

  it('mounts without a client that does not load in time, says it timed out, and never registers it later', async () => {
    let lateAnswered!: () => void
    const answeredLate = new Promise<void>((resolve) => (lateAnswered = resolve))
    const opened = Date.now()
    await openIntegrations([...slow, fixture], {
      '/integrations/hangs/client.js': () => {},
      '/integrations/late/client.js': (request) => {
        setTimeout(() => {
          void request
            .respond({ status: 200, contentType: 'text/javascript', body: LATE_CLIENT })
            .then(() => lateAnswered())
        }, INTEGRATION_CLIENT_LOAD_MS + 1_000)
      },
    })
    await mounted()
    expect(Date.now() - opened).toBeLessThan(INTEGRATION_CLIENT_LOAD_MS + 5_000)
    await page.waitForSelector('[data-fixture-card]')
    const timedOut = `client.js timed out after ${INTEGRATION_CLIENT_LOAD_MS / 1000} s`
    expect(logged.filter((line) => line.includes('[integrations]'))).toEqual(
      slow.map(({ id }) => expect.stringContaining(`${id} did not load in this browser: ${timedOut}`)),
    )
    const rows = [...slow.map(({ id }) => `${id}0.1.0${timedOut}Not loaded in this browser`), 'fixture1.0.0']
    expect(await packageRows()).toEqual(rows)

    /* the late client arrives and runs, and the page, drawn again, still goes without it */
    await answeredLate
    await page.waitForFunction(() => (window as { lateEvaluated?: boolean }).lateEvaluated)
    await goTo('/automations')
    await page.waitForFunction(() => document.querySelector('[data-slot="dash-title"]')?.textContent !== 'Integrations')
    await goTo('/integrations')
    await mounted()
    await page.waitForSelector('[data-fixture-card]')
    expect(await page.$('[data-late-card]')).toBeNull()
    expect(await packageRows()).toEqual(rows)
    expect(pageErrors).toEqual([])
  })

  /** Go to `path` in the app, as its own links do. */
  async function goTo(path: string) {
    await page.evaluate((path) => {
      history.pushState(null, '', path)
      dispatchEvent(new PopStateEvent('popstate'))
    }, path)
  }

  const packageRows = () => page.$$eval('[data-slot="card-row"]', (els) => els.map((el) => el.textContent))

  async function clickButton(label: string) {
    await page.evaluate((label) => {
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent === label)
      if (!button) throw new Error(`no button "${label}"`)
      button.click()
    }, label)
  }
})
