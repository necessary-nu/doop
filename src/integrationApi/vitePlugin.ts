import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizePath, type Logger, type Plugin } from 'vite'
import { placeInHead } from '../../shared/htmlSlots.ts'
import {
  INTEGRATION_IMPORTS,
  integrationHead,
  type IntegrationImport,
  type PagePackage,
} from '../../shared/integrationPage.ts'

/**
 * An integration package's `client.js` leaves `react`, `react/jsx-runtime`, `react-dom` and
 * `@doop-design/integration-api` out of its bundle, and the page's import map resolves those names
 * to entries of the app's own build, which the build manifest names by the files below. Being
 * chunks of the one build, they share the app's React and its store: a package's hooks run on the
 * app's renderer, and its `useStore` is the editor's.
 *
 * React is CommonJS. A bundler cannot read a CommonJS module's names, so `export * from 'react'`
 * would build to an entry with nothing but a default. This plugin writes each React entry
 * instead: every name the module has, read from the module itself as the build loads the entry
 * (after Vite has settled NODE_ENV, which picks React's production or development build the same
 * way in the bundle and here), and its default, as Node's `import` of a CommonJS module sees it.
 * A React upgrade that adds a name needs no change here.
 */

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url))

interface ReactEntry {
  name: string
  file: string
  module: string
  pkg: string
  base: string
}

const REACT_ENTRIES: readonly ReactEntry[] = [
  { name: 'integration-react', file: here('./react.ts'), module: 'react', pkg: 'react', base: 'react' },
  {
    name: 'integration-react-jsx-runtime',
    file: here('./react-jsx-runtime.ts'),
    module: 'react/jsx-runtime',
    pkg: 'react',
    base: 'react-jsx-runtime',
  },
  {
    name: 'integration-react-dom',
    file: here('./react-dom.ts'),
    module: 'react-dom',
    pkg: 'react-dom',
    base: 'react-dom',
  },
]

/** The build's entries for packages, by chunk name: `build.rolldownOptions.input` beside the app's
 *  index.html. Their exports are kept only under `preserveEntrySignatures: 'exports-only'`. */
export const INTEGRATION_ENTRIES: Record<string, string> = {
  ...Object.fromEntries(REACT_ENTRIES.map(({ name, file }) => [name, file])),
  'integration-api': here('./index.ts'),
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

const require = createRequire(import.meta.url)

/** Load the React CJS build matching Vite's `config.isProduction`, rather than whatever
 *  `process.env.NODE_ENV` happened to be when React was first required in this process. */
function loadReactCjs(entry: ReactEntry, isProduction: boolean): object {
  const variant = isProduction ? 'production' : 'development'
  const cjsPath = join(dirname(require.resolve(`${entry.pkg}/package.json`)), 'cjs', `${entry.base}.${variant}.js`)
  if (!existsSync(cjsPath)) return require(entry.module) as object
  if (!isProduction && process.env.NODE_ENV === 'production') {
    const previous = process.env.NODE_ENV
    process.env.NODE_ENV = 'development'
    delete require.cache[cjsPath]
    try {
      return require(cjsPath) as object
    } finally {
      process.env.NODE_ENV = previous
    }
  }
  let loaded = require(cjsPath) as object
  if (!isProduction && Object.keys(loaded).length === 0) {
    delete require.cache[cjsPath]
    loaded = require(cjsPath) as object
  }
  return loaded
}

/** The module's names as an ES module re-exporting them: the CommonJS `module.exports` keys,
 *  less `default` and `__esModule`, which the default export stands for. */
function reexportCommonJs(entry: ReactEntry, isProduction: boolean): string {
  const names = Object.keys(loadReactCjs(entry, isProduction)).filter(
    (name) => name !== 'default' && name !== '__esModule' && IDENTIFIER.test(name),
  )
  return `export { ${names.join(', ')} } from '${entry.module}'\nexport { default } from '${entry.module}'\n`
}

/**
 * For `bun run dev`, where Vite writes the app's page: what the server writes into the built one
 * (server/pageHtml.ts), first in its head. The import map points at the entries' sources, which the
 * dev server serves on the app's own React and modules. The packages are the ones the API server
 * loaded, asked for on every load of the page; while it does not answer (still starting, or
 * restarting) the page lists none.
 */
export function integrationPage(apiOrigin: string): Plugin {
  const appPage = normalizePath(here('../../index.html'))
  const imports = Object.fromEntries(
    Object.entries(INTEGRATION_IMPORTS).map(([name, source]) => [name, `/${source}`]),
  ) as Record<IntegrationImport, string>
  return {
    name: 'doop:integration-page',
    apply: 'serve',
    transformIndexHtml: {
      /* last, so nothing another plugin puts first in the head (a module script) lands ahead of the map */
      order: 'post',
      async handler(html, { filename, server }) {
        if (normalizePath(filename) !== appPage) return html
        const packages = await loadedPackages(apiOrigin, server?.config.logger)
        return placeInHead(html, integrationHead(imports, packages), 'start')
      },
    },
  }
}

async function loadedPackages(apiOrigin: string, logger: Logger | undefined): Promise<PagePackage[]> {
  try {
    const answer = await fetch(`${apiOrigin}/api/integration-clients`, { signal: AbortSignal.timeout(2_000) })
    if (!answer.ok) throw new Error(`it answered ${answer.status}`)
    return (await answer.json()) as PagePackage[]
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger?.warn(`[integrations] the page lists no packages: the API server did not list them (${reason})`)
    return []
  }
}

export function integrationEntries(): Plugin {
  const entryOf = new Map(REACT_ENTRIES.map((entry) => [normalizePath(entry.file), entry]))
  let isProduction = false
  return {
    name: 'doop:integration-entries',
    configResolved(config) {
      isProduction = config.isProduction
    },
    load(id) {
      /* the dev server asks for a changed file with a `?t=` stamp */
      const entry = entryOf.get(normalizePath(id.replace(/\?.*$/, '')))
      return entry ? reexportCommonJs(entry, isProduction) : null
    },
  }
}
