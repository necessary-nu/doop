import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { placeInHead } from '../shared/htmlSlots.ts'
import {
  INTEGRATION_IMPORTS,
  integrationHead,
  pageBuildOf,
  type IntegrationImport,
  type PagePackage,
} from '../shared/integrationPage.ts'

/** What `vite build` writes to dist/.vite/manifest.json: each chunk by its source path. */
export type BuildManifest = Record<string, { file: string; isEntry?: boolean }>

/**
 * The app's page as every route that answers index.html sends it: the build's index.html with the
 * integration packages' import map, stylesheets and clients first in its head (shared/integrationPage.ts),
 * the map resolving each name to the entry of this build the manifest names. Throws for a build
 * without those entries.
 */
export function pageHtml(index: string, manifest: BuildManifest, packages: PagePackage[]): string {
  const imports = Object.fromEntries(
    Object.entries(INTEGRATION_IMPORTS).map(([name, source]) => {
      const entry = manifest[source]
      if (!entry?.isEntry) throw new Error(`the build manifest has no entry for ${source}`)
      return [name, `/${entry.file}`]
    }),
  ) as Record<IntegrationImport, string>
  /* the hash of the page that does not name it, so naming it changes nothing it is the hash of */
  const build = digest(placeInHead(index, integrationHead(imports, packages), 'start'))
  return placeInHead(index, integrationHead(imports, packages, build), 'start')
}

/**
 * The page built into `dist` (its index.html and manifest), as a function answering it: written at
 * once when the build is there, and kept. Without a complete build (a server run from source) it
 * answers undefined, the server starts with its API all the same, and the first failure is logged.
 * Each later call reads the folder again until it finds the build, so one put in place after boot
 * (the browser tests link theirs into a started server) is served.
 */
export function builtPage(dist: string, packages: PagePackage[]): () => string | undefined {
  let page: string | undefined
  let told = false
  const read = () => {
    try {
      const index = readFileSync(path.join(dist, 'index.html'), 'utf8')
      const manifest = JSON.parse(readFileSync(path.join(dist, '.vite', 'manifest.json'), 'utf8')) as BuildManifest
      page = pageHtml(index, manifest, packages)
    } catch (error) {
      if (told) return
      told = true
      const reason = error instanceof Error ? error.message : String(error)
      console.error(`[page] no client build to serve from ${dist}: ${reason}`)
    }
  }
  read()
  return () => {
    if (page === undefined) read()
    return page
  }
}

/** The page with Safari's Smart App Banner, last in its head: Safari reads it from the document
 *  it loads, before the app mounts. */
export function withAppBanner(page: string, content: string): string {
  const escaped = content.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  return placeInHead(page, `<meta name="apple-itunes-app" content="${escaped}">`, 'end')
}

/**
 * Identifies the client this process serves, which open tabs compare with the build their page
 * names (`BUILD_META`, written by `pageHtml`) to learn it is stale, from their first join on. It is
 * the hash of the page, which names Vite's hashed bundles and each package's id, version and file
 * hashes, so a change to the app's client or to a package changes it, while a server-only deploy or a
 * restart does not. `dev` without a built page: the dev server reloads its own modules.
 */
export function pageBuildId(page: string | undefined): string {
  return page === undefined ? 'dev' : (pageBuildOf(page) ?? digest(page))
}

function digest(page: string): string {
  return createHash('sha1').update(page).digest('hex').slice(0, 12)
}
