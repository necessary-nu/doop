/**
 * What the app's page carries for integration packages (spec: .context/specs/integration-packages.md,
 * Client loading), first in its head: an import map, a stylesheet per package and the list of
 * clients src/main.tsx imports before the app mounts. The map comes ahead of every module script
 * and preload, since a module resolved before it is resolved without it. The server writes it into
 * the built page (server/pageHtml.ts) and the dev server into its own (src/integrationApi/vitePlugin.ts).
 */

/** The names a package's client.js leaves to the page, each with the app build's entry for it by
 *  source path: the key the build manifest files the entry under, and the path the dev server
 *  serves its source at. */
export const INTEGRATION_IMPORTS = {
  react: 'src/integrationApi/react.ts',
  'react/jsx-runtime': 'src/integrationApi/react-jsx-runtime.ts',
  'react-dom': 'src/integrationApi/react-dom.ts',
  '@doop-design/integration-api': 'src/integrationApi/index.ts',
} as const

export type IntegrationImport = keyof typeof INTEGRATION_IMPORTS

/** A loaded package's files the page loads, by URLs carrying each file's hash
 *  (server/integrationLoader.ts, `clientPackages`). */
export interface PagePackage {
  id: string
  version: string
  client?: string
  css?: string
}

/** A package with a client, as the page lists it in `window.__DOOP_INTEGRATIONS__`. */
export interface PageClient {
  id: string
  version: string
  client: string
}

const CLIENTS_SCRIPT = '<script>window.__DOOP_INTEGRATIONS__='

/** The `<meta name>` the page names its build by (server/pageHtml.ts): what an open tab compares the
 *  room's `serverBuild` with to learn its page is stale (src/lib/ws.ts), from the first join on. */
export const BUILD_META = 'doop-build'

/** The markup that goes first in the page's head: `imports` gives the URL each name loads, and
 *  `build` the page's build id, when it has one (the dev server's page has none). */
export function integrationHead(
  imports: Record<IntegrationImport, string>,
  packages: PagePackage[],
  build?: string,
): string {
  const clients: PageClient[] = packages.flatMap(({ id, version, client }) => (client ? [{ id, version, client }] : []))
  return [
    `<script type="importmap">${scriptJson({ imports })}</script>`,
    ...packages.flatMap(({ css }) => (css ? [`<link rel="stylesheet" href="${attribute(css)}">`] : [])),
    `${CLIENTS_SCRIPT}${scriptJson(clients)}</script>`,
    ...(build ? [`<meta name="${BUILD_META}" content="${attribute(build)}">`] : []),
  ].join('')
}

/** The build id the page names (`integrationHead`'s `build`); undefined when it names none. */
export function pageBuildOf(html: string): string | undefined {
  return new RegExp(`<meta name="${BUILD_META}" content="([^"<]*)">`).exec(html)?.[1]
}

/** Whether `html` is the app's own page, which carries the list of clients whatever packages
 *  there are: what a server whose routes did not match answered (its catch-all), not a package. */
export function isAppPage(html: string): boolean {
  return html.includes(CLIENTS_SCRIPT)
}

/** JSON that stays one script's text: `<` escaped, so no `</script` ends the element and no
 *  `<!--` changes how it is parsed, and U+2028 and U+2029, which a script before ES2019 reads as
 *  line breaks. The escapes are JSON's own, so the value reads back unchanged. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function attribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}
