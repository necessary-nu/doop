import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/* The layer boundaries between shared/, src/ and server/, as an oxlint JS plugin (`jsPlugins` in
   .oxlintrc.json; .context/CODESTYLE.md#layer-boundaries). Each import is resolved to the file it
   names, both ends are put in a layer, and an edge FORBIDDEN lists is reported with what to do
   instead. It resolves paths, so `../../server/env.ts` and `@/…` are caught at any depth, which
   oxlint's own no-restricted-imports, matching only the import string, cannot do.

   It checks `import` and `export … from` (type-only when written `import type` / `export type`:
   `import { type X }` stays a runtime import under verbatimModuleSyntax), `import()`, the type
   `import('…').T` and `require()`, through relative paths and the `@/` alias. Packages are not
   its concern, nor `import.meta.glob`; `import x = require()` cannot occur (erasableSyntaxOnly).

   The built-in integrations' folders inside server/ (BUILTINS) are layers of their own: the rest of
   server/ and shared/ (the core) neither import from them nor name the tables their schema files
   define, so a built-in is reached the way an integration package is, through the hooks of the
   registry in server/extensions.ts, the one core file that imports them
   (.context/specs/integration-packages.md, "Built-ins on the same hooks").

   tests/importBoundariesLint.test.ts runs it through oxlint. */

/** The real path, so a checkout opened through a symlink or junction is still inside ROOT. */
function real(file) {
  try {
    return realpathSync.native(file)
  } catch {
    return file
  }
}

const ROOT = real(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))

const LAYERS = ['shared', 'src', 'server']
const NAMES = {
  shared: 'shared/',
  src: 'src/ (the browser app)',
  server: 'server/',
}

const BUILTINS = ['server/linear/', 'server/slack/', 'server/storybook/']
const REGISTRY = 'server/extensions.ts'

/** The layer of a repo-relative path: a built-in's folder, else one of the three, else undefined. */
function layerOf(file) {
  const builtin = BUILTINS.find((folder) => file.startsWith(folder))
  if (builtin) return builtin
  const [top] = file.split('/')
  return file.includes('/') && LAYERS.includes(top) ? top : undefined
}

/** What FORBIDDEN keys a layer by: every built-in's folder alike. */
const kindOf = (layer) => (BUILTINS.includes(layer) ? 'builtin' : layer)
const nameOf = (layer) => (BUILTINS.includes(layer) ? `${layer}, a built-in integration's own folder` : NAMES[layer])

/** Each table a built-in defines in its schema file (server/<name>/schema.ts): SQL name -> folder. */
function builtinTables() {
  const tables = new Map()
  for (const folder of BUILTINS) {
    let source = ''
    try {
      source = readFileSync(path.join(ROOT, folder, 'schema.ts'), 'utf8')
    } catch {
      continue
    }
    for (const [, , name] of source.matchAll(/pgTable\(\s*(['"`])([a-z0-9_]+)\1/g)) tables.set(name, folder)
  }
  return tables
}

const TABLES = builtinTables()
const TABLE_NAME = TABLES.size > 0 ? new RegExp(`\\b(${[...TABLES.keys()].join('|')})\\b`) : undefined

const FROM_SHARED =
  'shared/ runs in the browser and on the server, so it imports only shared/ and packages. Move the piece you need into shared/, or have the caller pass it in.'
const BROWSER_TO_SERVER =
  'The browser app reaches the server over HTTP and the canvas room socket, never by import. Move what both sides need into shared/.'

const SERVER_TO_SRC = 'server/ does not import the browser app. Move what both sides need into shared/.'
const CORE_TO_BUILTIN =
  'The core reaches a built-in integration only through the registry in server/extensions.ts, as it reaches a package: give ServerExtension a hook.'
const NAMES_A_TABLE = "The core reaches an integration's data only through the hooks in server/extensions.ts."

/* importer layer -> imported layer -> what to do instead. An edge not listed is allowed: each
   layer imports itself and shared/, and a built-in the rest of server/. `types: true` would let
   `import type` through and stop everything else. */
const FORBIDDEN = {
  shared: { src: FROM_SHARED, server: FROM_SHARED, builtin: FROM_SHARED },
  src: { server: BROWSER_TO_SERVER, builtin: BROWSER_TO_SERVER },
  server: { src: SERVER_TO_SRC, builtin: CORE_TO_BUILTIN },
  registry: { src: SERVER_TO_SRC },
  builtin: { src: SERVER_TO_SRC },
}

/** The repo-relative path an import names, or undefined for a package or a path out of the repo. */
function resolveImport(filename, specifier) {
  const bare = specifier.replace(/[?#].*$/, '')
  let absolute
  if (bare.startsWith('.')) absolute = path.resolve(path.dirname(filename), bare)
  else if (bare.startsWith('@/')) absolute = path.join(ROOT, 'src', bare.slice(2))
  else return undefined
  const relative = path.relative(ROOT, absolute).split(path.sep).join('/')
  return relative.startsWith('..') ? undefined : relative
}

const layers = {
  meta: {
    type: 'problem',
    docs: { description: "Keep the shared/, src/ and server/ layers, and the built-in integrations' folders, apart." },
    schema: [],
  },
  create(context) {
    const filename = real(context.filename)
    const file = path.relative(ROOT, filename).split(path.sep).join('/')
    const from = layerOf(file)
    const kind = file === REGISTRY ? 'registry' : from && kindOf(from)
    const forbidden = kind && FORBIDDEN[kind]
    if (!forbidden) return {}

    function check(source, typeOnly) {
      if (source?.type !== 'Literal' || typeof source.value !== 'string') return
      const target = resolveImport(filename, source.value)
      const to = target && layerOf(target)
      const edge = to && forbidden[kindOf(to)]
      if (!edge) return
      const { types = false, message } = typeof edge === 'string' ? { message: edge } : edge
      if (types && typeOnly) return
      context.report({
        node: source,
        message: `'${source.value}' crosses from ${nameOf(from)} into ${nameOf(to)}. ${message}`,
      })
    }

    /** A string of the core's naming a built-in's table: raw SQL, or a table looked up by name. */
    function checkText(node, text) {
      const match = typeof text === 'string' && TABLE_NAME?.exec(text)
      if (!match) return
      const table = match[1]
      context.report({
        node,
        message: `This names ${table}, a table of the built-in integration in ${TABLES.get(table)}. ${NAMES_A_TABLE}`,
      })
    }

    return {
      ...((kind === 'server' || kind === 'shared') && {
        Literal: (node) => checkText(node, node.value),
        TemplateElement: (node) => checkText(node, node.value?.cooked ?? node.value?.raw),
      }),
      ImportDeclaration: (node) => check(node.source, node.importKind === 'type'),
      ExportNamedDeclaration: (node) => check(node.source, node.exportKind === 'type'),
      ExportAllDeclaration: (node) => check(node.source, node.exportKind === 'type'),
      ImportExpression: (node) => check(node.source, false),
      /* `import('../x').T` in a type position: its string sits in a literal type */
      TSImportType: (node) => check(node.source ?? node.argument?.literal, true),
      'CallExpression[callee.name="require"]': (node) => check(node.arguments[0], false),
    }
  },
}

export default { meta: { name: 'boundaries' }, rules: { layers } }
