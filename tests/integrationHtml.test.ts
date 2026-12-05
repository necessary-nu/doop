import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import { builtPage, pageBuildId, pageHtml, withAppBanner, type BuildManifest } from '../server/pageHtml'
import { canvasAppBanner } from '../shared/iosApp'
import { BUILD_META, type PageClient, type PagePackage } from '../shared/integrationPage'

/* The page every route that answers index.html sends (spec: integration packages, Client
   loading): the build's own index.html with, first in its head, the import map that resolves a
   package's `react`, `react/jsx-runtime`, `react-dom` and `@doop-design/integration-api` to the
   app's own entries, a stylesheet per package, and the packages with a client for src/main.tsx
   to import. All of it ahead of the module script and its preloads: a module resolved before
   the map is resolved without it. */

type Element = DefaultTreeAdapterMap['element']

/* the shape `vite build` writes: its module script, preloads and stylesheet at the end of the head */
const INDEX = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <script>
      document.documentElement.classList.toggle('dark', false)
    </script>
    <title>Doop</title>
    <script type="module" crossorigin src="/assets/index-C5AwgGaX.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/react-Bk7w_AB4.js">
    <link rel="stylesheet" crossorigin href="/assets/index-Db01sxXc.css">
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`

const MANIFEST: BuildManifest = {
  'index.html': { file: 'assets/index-C5AwgGaX.js', isEntry: true },
  '_react-Bk7w_AB4.js': { file: 'assets/react-Bk7w_AB4.js' },
  'src/integrationApi/react.ts': { file: 'assets/integration-react-DtR883Ha.js', isEntry: true },
  'src/integrationApi/react-jsx-runtime.ts': {
    file: 'assets/integration-react-jsx-runtime-13z93ZiS.js',
    isEntry: true,
  },
  'src/integrationApi/react-dom.ts': { file: 'assets/integration-react-dom-WqfWI1Vr.js', isEntry: true },
  'src/integrationApi/index.ts': { file: 'assets/integration-api-OVyCNTrP.js', isEntry: true },
}

const FIXTURE: PagePackage = {
  id: 'fixture',
  version: '1.0.0',
  client: '/integrations/fixture/client.js?v=0123456789ab',
  css: '/integrations/fixture/client.css?v=ba9876543210',
}
const STYLES_ONLY: PagePackage = {
  id: 'styles-only',
  version: '2.1.0',
  css: '/integrations/styles-only/theme.css?v=aaa',
}
const CLIENT_ONLY: PagePackage = { id: 'planner', version: '0.3.0', client: '/integrations/planner/client.js?v=bbb' }

function headOf(html: string): Element[] {
  const root = parse(html).childNodes.find((node): node is Element => node.nodeName === 'html')
  const head = root?.childNodes.find((node): node is Element => node.nodeName === 'head')
  if (!head) throw new Error('no head')
  return head.childNodes.filter((node): node is Element => 'tagName' in node)
}

const attr = (element: Element, name: string) => element.attrs.find((a) => a.name === name)?.value

function textOf(element: Element): string {
  return element.childNodes.map((node) => ('value' in node ? node.value : '')).join('')
}

/** What the page's list script sets `window.__DOOP_INTEGRATIONS__` to. */
function listed(html: string): PageClient[] {
  const script = headOf(html).find((el) => el.tagName === 'script' && textOf(el).includes('__DOOP_INTEGRATIONS__'))
  if (!script) throw new Error('no list script')
  const [, json] = /^window\.__DOOP_INTEGRATIONS__=(.*)$/s.exec(textOf(script)) ?? []
  if (json === undefined) throw new Error(`not an assignment of the list: ${textOf(script)}`)
  return JSON.parse(json) as PageClient[]
}

function importMap(html: string): { imports: Record<string, string> } {
  const map = headOf(html).find((el) => el.tagName === 'script' && attr(el, 'type') === 'importmap')
  if (!map) throw new Error('no import map')
  return JSON.parse(textOf(map)) as { imports: Record<string, string> }
}

describe('the page HTML', () => {
  it('maps the four names a package leaves out to the entries the build manifest names', () => {
    expect(importMap(pageHtml(INDEX, MANIFEST, []))).toEqual({
      imports: {
        react: '/assets/integration-react-DtR883Ha.js',
        'react/jsx-runtime': '/assets/integration-react-jsx-runtime-13z93ZiS.js',
        'react-dom': '/assets/integration-react-dom-WqfWI1Vr.js',
        '@doop-design/integration-api': '/assets/integration-api-OVyCNTrP.js',
      },
    })
  })

  it('puts the map, the stylesheets and the list first in the head, ahead of every module script and preload', () => {
    const head = headOf(pageHtml(INDEX, MANIFEST, [FIXTURE, STYLES_ONLY, CLIENT_ONLY]))
    const firstModule = head.findIndex(
      (el) => (el.tagName === 'script' && attr(el, 'type') === 'module') || attr(el, 'rel') === 'modulepreload',
    )
    const ours = head.slice(0, 4)
    expect(firstModule).toBeGreaterThan(3)
    expect(attr(ours[0]!, 'type')).toBe('importmap')
    expect(ours.slice(1, 3).map((el) => [el.tagName, attr(el, 'rel'), attr(el, 'href')])).toEqual([
      ['link', 'stylesheet', FIXTURE.css],
      ['link', 'stylesheet', STYLES_ONLY.css],
    ])
    expect(textOf(ours[3]!)).toContain('__DOOP_INTEGRATIONS__')
  })

  it('lists the packages that have a client, in order, by id, version and URL', () => {
    expect(listed(pageHtml(INDEX, MANIFEST, [FIXTURE, STYLES_ONLY, CLIENT_ONLY]))).toEqual([
      { id: 'fixture', version: '1.0.0', client: FIXTURE.client },
      { id: 'planner', version: '0.3.0', client: CLIENT_ONLY.client },
    ])
    expect(listed(pageHtml(INDEX, MANIFEST, []))).toEqual([])
  })

  it('leaves the rest of the page as the build wrote it', () => {
    const page = pageHtml(INDEX, MANIFEST, [FIXTURE])
    const start = INDEX.indexOf('<head>') + '<head>'.length
    const added = page.length - INDEX.length
    expect(page.slice(0, start) + page.slice(start + added)).toBe(INDEX)
  })

  it('keeps a script-ending sequence or a line separator in a value inside its script', () => {
    const hostile: PagePackage = {
      id: 'fixture',
      version: '1.0.0</script><script>window.pwned=1</script><!-- \u2028\u2029',
      client: '/integrations/fixture/client.js?v=1&x="2"',
      css: '/integrations/fixture/client.css?v=1&x="><script>window.pwned=1</script>',
    }
    const page = pageHtml(INDEX, MANIFEST, [hostile])
    const added = page.slice(0, page.indexOf('<meta charset'))
    expect(added).not.toContain('window.pwned=1</script>')
    expect(added).not.toMatch(/[\u2028\u2029]/)
    const head = headOf(page)
    expect(head.filter((el) => el.tagName === 'script').map((el) => attr(el, 'type') ?? '')).toEqual([
      'importmap',
      '',
      '',
      'module',
    ])
    expect(listed(page)).toEqual([{ id: 'fixture', version: hostile.version, client: hostile.client }])
    expect(attr(head[1]!, 'href')).toBe(hostile.css)
  })

  it('refuses a build whose manifest lacks one of the entries', () => {
    const { 'src/integrationApi/react-dom.ts': _dropped, ...partial } = MANIFEST
    expect(() => pageHtml(INDEX, partial, [])).toThrow(/src\/integrationApi\/react-dom\.ts/)
  })

  it('carries a canvas link’s Smart App Banner last in the head, where it went before', () => {
    const page = pageHtml(INDEX, MANIFEST, [FIXTURE])
    const content = canvasAppBanner('abc-123', 'https://doop.example')
    const banner = withAppBanner(page, content)
    const head = headOf(banner)
    const last = head[head.length - 1]!
    expect([last.tagName, attr(last, 'name'), attr(last, 'content')]).toEqual(['meta', 'apple-itunes-app', content])
    expect(banner).toMatch(/<meta name="apple-itunes-app" content="[^"]*"><\/head>/)
    expect(banner.replace(/<meta name="apple-itunes-app"[^>]*>/, '')).toBe(page)
  })
})

describe('the built page, read at boot', () => {
  let dist: string
  let logged: MockInstance<typeof console.error>

  beforeEach(() => {
    dist = mkdtempSync(path.join(tmpdir(), 'doop-page-'))
    logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    logged.mockRestore()
    rmSync(dist, { recursive: true, force: true })
  })

  function build(manifest: BuildManifest) {
    writeFileSync(path.join(dist, 'index.html'), INDEX)
    mkdirSync(path.join(dist, '.vite'))
    writeFileSync(path.join(dist, '.vite', 'manifest.json'), JSON.stringify(manifest))
  }

  it('is the page pageHtml writes from the build in the folder, written once', () => {
    build(MANIFEST)
    const page = builtPage(dist, [FIXTURE])
    rmSync(path.join(dist, 'index.html'))
    expect(page()).toBe(pageHtml(INDEX, MANIFEST, [FIXTURE]))
    expect(logged).not.toHaveBeenCalled()
  })

  it('is none without a build, said once, so the server still starts', () => {
    const page = builtPage(dist, [FIXTURE])
    expect(page()).toBeUndefined()
    expect(page()).toBeUndefined()
    expect(logged).toHaveBeenCalledOnce()
    expect(String(logged.mock.calls[0]?.[0])).toMatch(/^\[page\] no client build to serve .*index\.html/)
  })

  it('is none, said once, for a build without the integration entries', () => {
    const { 'src/integrationApi/index.ts': _dropped, ...partial } = MANIFEST
    build(partial)
    expect(builtPage(dist, [FIXTURE])()).toBeUndefined()
    expect(logged).toHaveBeenCalledOnce()
    expect(String(logged.mock.calls[0]?.[0])).toContain('no entry for src/integrationApi/index.ts')
  })

  it('is the build put in place after boot, as the browser tests link theirs into a started server', () => {
    const page = builtPage(dist, [FIXTURE])
    expect(page()).toBeUndefined()
    build(MANIFEST)
    expect(page()).toBe(pageHtml(INDEX, MANIFEST, [FIXTURE]))
    expect(logged).toHaveBeenCalledOnce()
  })
})

describe('the build id', () => {
  it('is the same for the same page and moves when a package or the bundle changes', () => {
    const id = pageBuildId(pageHtml(INDEX, MANIFEST, [FIXTURE]))
    expect(id).toMatch(/^[0-9a-f]{12}$/)
    expect(pageBuildId(pageHtml(INDEX, MANIFEST, [FIXTURE]))).toBe(id)
    const rehashed = { ...FIXTURE, client: '/integrations/fixture/client.js?v=fedcba987654' }
    expect(pageBuildId(pageHtml(INDEX, MANIFEST, [rehashed]))).not.toBe(id)
    expect(pageBuildId(pageHtml(INDEX, MANIFEST, [{ ...FIXTURE, version: '1.0.1' }]))).not.toBe(id)
    expect(pageBuildId(pageHtml(INDEX, MANIFEST, []))).not.toBe(id)
    expect(pageBuildId(pageHtml(INDEX.replace('C5AwgGaX', 'Zz9Yy8Xx'), MANIFEST, [FIXTURE]))).not.toBe(id)
  })

  it('is named in the page it identifies, where a tab reads the build it loaded', () => {
    const page = pageHtml(INDEX, MANIFEST, [FIXTURE])
    const named = headOf(page).find((el) => el.tagName === 'meta' && attr(el, 'name') === BUILD_META)
    expect(named && attr(named, 'content')).toBe(pageBuildId(page))
    expect(pageBuildId(page)).toMatch(/^[0-9a-f]{12}$/)
  })

  it('is `dev` without a built page, which open tabs never compare', () => {
    expect(pageBuildId(undefined)).toBe('dev')
  })
})
