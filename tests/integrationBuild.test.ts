import { createRequire } from 'node:module'
import { beforeAll, describe, expect, it } from 'vitest'
import { build, resolveConfig, type Manifest, type Rolldown } from 'vite'
import { INTEGRATION_ENTRIES, integrationEntries } from '../src/integrationApi/vitePlugin'

/* Integration packages import `react`, `react/jsx-runtime`, `react-dom` and
   `@doop-design/integration-api` through the page's import map, which the
   server writes from the build manifest (src/integrationApi/vitePlugin.ts).
   One build of the app, held in memory rather than written: its manifest
   names the entries, rolldown's own account of each chunk says what it
   exports and which modules it holds, and the chunk graph shows the app and
   the entries reaching the same React and store. That proves the sharing
   without a browser, which would see the same graph. The build runs in this
   process, so under vitest's NODE_ENV: React's development build, a little
   larger and unminified, chunked the same way. */

const REACT = 'src/integrationApi/react.ts'
const JSX_RUNTIME = 'src/integrationApi/react-jsx-runtime.ts'
const REACT_DOM = 'src/integrationApi/react-dom.ts'
const API = 'src/integrationApi/index.ts'

const require = createRequire(import.meta.url)

let manifest: Manifest
let chunks: Rolldown.OutputChunk[]

beforeAll(async () => {
  const result = await build({
    configFile: 'vite.config.ts',
    logLevel: 'silent',
    build: { write: false, minify: false, sourcemap: false, reportCompressedSize: false },
  })
  const output = (Array.isArray(result) ? result[0] : result) as Rolldown.RolldownOutput
  chunks = output.output.filter((file): file is Rolldown.OutputChunk => file.type === 'chunk')
  const written = output.output.find((file) => file.fileName === '.vite/manifest.json')
  if (written?.type !== 'asset') throw new Error('the build wrote no manifest')
  manifest = JSON.parse(
    typeof written.source === 'string' ? written.source : new TextDecoder().decode(written.source),
  ) as Manifest
}, 120_000)

function entryChunk(key: string): Rolldown.OutputChunk {
  const file = manifest[key]?.file
  const chunk = chunks.find((c) => c.fileName === file)
  if (!chunk) throw new Error(`no chunk for ${key}`)
  return chunk
}

/** The one chunk holding the module; a second copy would be a second instance. */
function chunkHolding(module: string): Rolldown.OutputChunk {
  const holders = chunks.filter((c) => c.moduleIds.some((id) => id.endsWith(module)))
  expect(holders.map((c) => c.fileName)).toHaveLength(1)
  return holders[0]!
}

/** Whether loading `from` loads `to`: the same chunk, or one its static imports reach. */
function reaches(from: Rolldown.OutputChunk, to: Rolldown.OutputChunk, seen = new Set<string>()): boolean {
  if (from === to) return true
  seen.add(from.fileName)
  return from.imports.some((file) => {
    const next = chunks.find((c) => c.fileName === file)
    return !!next && !seen.has(file) && reaches(next, to, seen)
  })
}

const sorted = (names: string[]) => [...names].sort()

describe('the integration entries of the app build', () => {
  it('are each an entry chunk the manifest names', () => {
    for (const key of [REACT, JSX_RUNTIME, REACT_DOM, API]) {
      expect(manifest[key], key).toMatchObject({ isEntry: true, src: key })
      expect(entryChunk(key).isEntry).toBe(true)
    }
    expect(manifest['index.html']?.isEntry).toBe(true)
  })

  it('re-export every name of the React modules, and each module as their default', () => {
    for (const [key, module] of [
      [REACT, 'react'],
      [JSX_RUNTIME, 'react/jsx-runtime'],
      [REACT_DOM, 'react-dom'],
    ] as const) {
      const names = Object.keys(require(module) as object)
      expect(sorted(entryChunk(key).exports), key).toEqual(sorted(['default', ...names]))
    }
    expect(entryChunk(REACT).exports).toEqual(expect.arrayContaining(['default', 'useState', 'useEffect']))
    expect(entryChunk(JSX_RUNTIME).exports).toEqual(expect.arrayContaining(['jsx', 'jsxs', 'Fragment']))
    expect(entryChunk(REACT_DOM).exports).toEqual(expect.arrayContaining(['createPortal', 'flushSync']))
  })

  it('give the client API its exports', () => {
    expect(entryChunk(API).exports).toEqual(
      expect.arrayContaining([
        'useOpenCanvas',
        'useFrames',
        'useCanEdit',
        'getFrameHtml',
        'saveFrameHtml',
        'styleElement',
        'inspectElement',
        'updateFrame',
        'recordUpdate',
        'beginIntegrationEdit',
        'ensureElementId',
        'showToast',
        'useLanguage',
        'getLanguage',
        'useTheme',
        'integrationFetch',
        'canvasIntegrationFetch',
        'ApiError',
        'elementLink',
        'Button',
        'DropdownMenuItem',
        'ContextMenuItem',
        'PanelHeader',
        'Tooltip',
        'ErrorBoundary',
      ]),
    )
    /* the editor's store is not handed over: a package reads the canvas through the hooks above */
    expect(entryChunk(API).exports).not.toContain('useStore')
  })

  it('share one React, ReactDOM and store with the app', () => {
    const app = entryChunk('index.html')
    for (const [key, module] of [
      [REACT, '/node_modules/react/index.js'],
      [JSX_RUNTIME, '/node_modules/react/jsx-runtime.js'],
      [REACT_DOM, '/node_modules/react-dom/index.js'],
      [API, '/src/lib/store.ts'],
      [API, '/node_modules/react/index.js'],
    ] as const) {
      const holder = chunkHolding(module)
      expect(reaches(app, holder), `the app loads ${module}`).toBe(true)
      expect(reaches(entryChunk(key), holder), `${key} loads ${module}`).toBe(true)
    }
  })
})

describe('the browser tests’ fixture build', () => {
  it('has the integration entries beside its pages', async () => {
    const config = await resolveConfig({ configFile: 'tests/fixtures.vite.config.ts', logLevel: 'silent' }, 'build')
    const input = config.build.rolldownOptions.input as Record<string, string>
    expect(input).toMatchObject(INTEGRATION_ENTRIES)
    expect(input.index).toMatch(/\/index\.html$/)
    expect(input['fixture-canvasPage']).toBe('tests/fixtures/canvasPage.html')
  })

  it('pre-bundles react and react/jsx-runtime in dev and matches config.isProduction for React CJS exports', async () => {
    const config = await resolveConfig({ configFile: 'vite.config.ts', logLevel: 'silent' }, 'serve')
    expect(config.optimizeDeps.include).toEqual(expect.arrayContaining(['react', 'react-dom', 'react/jsx-runtime']))

    const plugin = integrationEntries()
    const configResolved = plugin.configResolved as (c: { isProduction: boolean }) => void
    const load = plugin.load as (id: string) => string | null
    configResolved({ isProduction: true })
    const prodCode = load(INTEGRATION_ENTRIES['integration-react']!)
    expect(prodCode).toContain('useState')
    expect(prodCode).not.toContain('captureOwnerStack')

    configResolved({ isProduction: false })
    const devCode = load(INTEGRATION_ENTRIES['integration-react']!)
    expect(devCode).toContain('useState')
    expect(devCode).toContain('captureOwnerStack')
  })
})
