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

/** The markup that goes first in the page's head: `imports` gives the URL each name loads. */
export function integrationHead(imports: Record<IntegrationImport, string>, packages: PagePackage[]): string {
  const clients: PageClient[] = packages.flatMap(({ id, version, client }) => (client ? [{ id, version, client }] : []))
  return [
    `<script type="importmap">${scriptJson({ imports })}</script>`,
    ...packages.flatMap(({ css }) => (css ? [`<link rel="stylesheet" href="${attribute(css)}">`] : [])),
    `<script>window.__DOOP_INTEGRATIONS__=${scriptJson(clients)}</script>`,
  ].join('')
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
