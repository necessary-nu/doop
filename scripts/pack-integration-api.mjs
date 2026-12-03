import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { manifestSchema, SUPPORTED_API_VERSIONS } from '../shared/integrationManifest.ts'

/* The types integration packages are written against, as the npm package
   `@doop-design/integration-api`: declarations only, since at run time the page's import map
   hands a package's client.js Doop's own client API and the loader hands its server.js factory
   the server API. Written to integration-api/dist, or to the directory given as the first
   argument; published by .github/workflows/publish-integration-api.yml.

   The declarations are generated from Doop's sources every time, so they are the API as it is:
   TypeScript writes the declarations of every source file the entries reach, and only the
   statements the entries need are kept, so a module that is reached for one type brings
   neither its other exports nor what they import. The kept files keep Doop's layout under
   `types/`. Every package those declarations name is listed in the published manifest at the
   version Doop's package.json asks for, and the result is type-checked before anything is
   written.

   The manifest's `repository.url` is the repository the package is published from: npm's
   trusted publishing refuses a package whose `repository.url` is not the repository of the
   workflow that publishes it. */

const root = fileURLToPath(new URL('../', import.meta.url))
const out = path.resolve(process.argv[2] ?? path.join(root, 'integration-api/dist'))

/** Where the package's files live while they are worked out: inside the repository, so that
 *  `node_modules` resolves as it does for Doop, and never written to. */
const pkg = path.join(root, 'integration-api', '.declarations')
const typesDir = path.join(pkg, 'types')

/** The package's entry points, each a module re-exporting Doop's declarations from `types/`. */
const ENTRIES = {
  /* `@doop-design/integration-api`: what a client.js imports at run time */
  'index.d.ts': `export * from './types/src/integrationApi/index.js'\n`,
  /* `@doop-design/integration-api/server`: what server.js is handed, and what it answers */
  'server.d.ts': `import type { IntegrationServerApi } from './types/server/integrationApi.js'
import type { ServerExtension } from './types/server/extensions.js'

export type { IntegrationServerApi }
export type * from './types/server/extensions.js'
export type { Actor, Canvas, Frame } from './types/shared/types.js'
export type { CanvasRole } from './types/shared/canvasRole.js'
export type { IntegrationStep, PullStep } from './types/shared/automations.js'

/** What a package's server.js default-exports: called once at boot, after the package's migrations ran, with the
 *  API this server gives the package. */
export type IntegrationFactory = (doop: IntegrationServerApi) => ServerExtension | Promise<ServerExtension>
`,
  /* `@doop-design/integration-api/manifest`: manifest.json, as the loader reads it */
  'manifest.d.ts': `export type { IntegrationManifest } from './types/shared/integrationManifest.js'\n`,
}

/** Packages whose types must be the consumer's own copy, which its JSX and components share
 *  with ours: peers in the manifest, never dependencies. */
const PEERS_WITH_TYPES = ['react', 'react-dom']

const manifest = JSON.parse(await readFile(path.join(root, 'integration-api/package.json'), 'utf8'))
const doopPackage = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const apiVersion = Math.max(...SUPPORTED_API_VERSIONS)
if (Number.parseInt(manifest.version, 10) !== apiVersion)
  throw new Error(
    `integration-api/package.json is version ${manifest.version}, but its major version must be the newest apiVersion this server supports (${apiVersion})`,
  )

const { files, externals } = shake(emitDeclarations())
const dependencies = dependenciesOf(externals, check(files))

await rm(out, { recursive: true, force: true })
for (const [file, text] of files) {
  const target = path.join(out, path.relative(pkg, file))
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, text)
}
await writeFile(path.join(out, 'manifest.schema.json'), `${JSON.stringify(manifestJsonSchema(), null, 2)}\n`)
await writeFile(path.join(out, 'package.json'), `${JSON.stringify({ ...manifest, dependencies }, null, 2)}\n`)
await copyFile(path.join(root, 'integration-api/README.md'), path.join(out, 'README.md'))
/* the licence text ships with the package wherever the repository carries it */
if (existsSync(path.join(root, 'LICENSE'))) await copyFile(path.join(root, 'LICENSE'), path.join(out, 'LICENSE'))
const shown = path.relative(process.cwd(), out)
console.log(`Packed ${manifest.name}@${manifest.version} in ${shown.startsWith('..') ? out : shown || '.'}`)

/** The Doop source a declaration path of the package stands for, or undefined: `types/<path>.d.ts`
 *  is `<path>.ts` or `.tsx` in the repository, or a declaration file of its own. */
function sourceOf(file) {
  if (
    !file.startsWith(typesDir + path.sep) ||
    !file.endsWith('.d.ts') ||
    file.includes(`${path.sep}node_modules${path.sep}`)
  )
    return undefined
  const stem = path.join(root, path.relative(typesDir, file).slice(0, -'.d.ts'.length))
  return [`${stem}.d.ts`, `${stem}.ts`, `${stem}.tsx`].find(isFile)
}

function isFile(file) {
  return existsSync(file) && statSync(file).isFile()
}

/** The program over the package: its entries, and the declarations of Doop's sources, each
 *  written by TypeScript as the program first reads it. */
function emitDeclarations() {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.json'), undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(format([diagnostic]))
    },
  })
  const sources = ts.createProgram(
    Object.values(ENTRIES)
      .flatMap((text) => [...text.matchAll(/'\.\/types\/([^']+)\.js'/g)].map(([, file]) => file))
      .map((file) => sourceOf(path.join(typesDir, `${file}.d.ts`)))
      .filter((file) => file !== undefined),
    {
      ...config.options,
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      declarationMap: false,
      sourceMap: false,
      incremental: false,
      rootDir: root,
      outDir: typesDir,
    },
  )
  const emitted = new Map()
  const declarationOf = (file) => {
    if (emitted.has(file)) return emitted.get(file)
    const source = sourceOf(file)
    let text
    if (source?.endsWith('.d.ts')) text = ts.sys.readFile(source)
    else if (source) {
      const sourceFile = sources.getSourceFile(source)
      if (!sourceFile)
        throw new Error(`${path.relative(root, source)} is not reached from the integration API's entries`)
      const result = sources.emit(
        sourceFile,
        (name, data) => {
          if (name.endsWith('.d.ts')) text = data
        },
        undefined,
        true,
      )
      if (text === undefined)
        throw new Error(
          `TypeScript could not write the declarations of ${path.relative(root, source)}:\n${format(result.diagnostics)}`,
        )
    }
    emitted.set(file, text)
    return text
  }

  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: [],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    esModuleInterop: true,
    paths: { '@/*': [path.join(typesDir, 'src', '*')] },
  }
  const entryText = (file) => (path.dirname(file) === pkg ? ENTRIES[path.basename(file)] : undefined)
  const host = packageHost(options, {
    read: (file) => entryText(file) ?? declarationOf(file),
    isDirectory: (dir) =>
      !dir.includes(`${path.sep}node_modules`) &&
      (dir === pkg ||
        dir === typesDir ||
        (dir.startsWith(typesDir) && isDirectory(path.join(root, path.relative(typesDir, dir))))),
  })
  const program = ts.createProgram(
    Object.keys(ENTRIES).map((file) => path.join(pkg, file)),
    options,
    host,
  )
  return { program, host, options }
}

function isDirectory(dir) {
  return existsSync(dir) && statSync(dir).isDirectory()
}

/** A compiler host that reads the package's files through `read` and everything else, the
 *  libraries and node_modules, from disk. */
function packageHost(options, { read, isDirectory: isPackageDirectory }) {
  const host = ts.createCompilerHost(options, true)
  const fromDisk = host.getSourceFile
  const inPackage = (file) => file === pkg || file.startsWith(pkg + path.sep)
  return Object.assign(host, {
    fileExists: (file) => (inPackage(file) ? read(file) !== undefined : ts.sys.fileExists(file)),
    readFile: (file) => (inPackage(file) ? read(file) : ts.sys.readFile(file)),
    directoryExists: (dir) => (inPackage(dir) ? isPackageDirectory(dir) : ts.sys.directoryExists(dir)),
    realpath: (file) => (inPackage(file) ? file : ts.sys.realpath(file)),
    getSourceFile: (file, languageVersion, ...rest) => {
      if (!inPackage(file)) return fromDisk.call(host, file, languageVersion, ...rest)
      const text = read(file)
      return text === undefined ? undefined : ts.createSourceFile(file, text, languageVersion, true)
    },
  })
}

/**
 * The package's files, each holding only the statements its entries need, and the packages
 * those statements name. From the entries' exports, every name a kept statement uses is
 * followed to its declaration, through each import and re-export on the way, which is kept
 * too; a namespace used whole (`typeof schema`, `export *`) keeps every export of its module.
 */
function shake({ program, host, options }) {
  const checker = program.getTypeChecker()
  const ours = (sourceFile) => sourceFile.fileName.startsWith(pkg + path.sep)
  const kept = new Set()
  const wholeModules = new Set()
  const queue = []

  const keep = (node) => {
    if (kept.has(node)) return
    kept.add(node)
    queue.push(node)
  }

  const keepModule = (sourceFile) => {
    if (!ours(sourceFile) || wholeModules.has(sourceFile)) return
    wholeModules.add(sourceFile)
    for (const statement of sourceFile.statements) if (isExported(statement)) keepStatement(statement)
  }

  const keepStatement = (statement) => {
    if (ts.isImportDeclaration(statement)) return
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause
      if (clause && ts.isNamedExports(clause)) for (const element of clause.elements) keep(element)
      else if (clause) keep(clause)
      else keep(statement)
      return
    }
    keep(statement)
  }

  const moduleOf = (specifier) => checker.getSymbolAtLocation(specifier)?.declarations?.find(ts.isSourceFile)

  const keepSymbol = (start, { member } = { member: false }) => {
    let symbol = start
    while (symbol.flags & ts.SymbolFlags.Alias) {
      for (const declaration of symbol.declarations ?? []) if (ours(declaration.getSourceFile())) kept.add(declaration)
      const next = checker.getImmediateAliasedSymbol(symbol)
      if (!next || next === symbol) return
      symbol = next
    }
    for (const declaration of symbol.declarations ?? []) {
      if (ts.isSourceFile(declaration)) {
        /* `ns.Name` needs only `Name`, which is followed on its own */
        if (!member) keepModule(declaration)
      } else if (ours(declaration.getSourceFile())) keepStatement(topLevel(declaration))
    }
  }

  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node)
      const qualifies =
        (ts.isQualifiedName(node.parent) && node.parent.left === node) ||
        (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)
      if (symbol) keepSymbol(symbol, { member: qualifies })
    } else if (ts.isImportTypeNode(node) && !node.qualifier) {
      const target = moduleOf(node.argument.literal)
      if (target) keepModule(target)
    }
    ts.forEachChild(node, visit)
  }

  for (const file of Object.keys(ENTRIES)) keepModule(program.getSourceFile(path.join(pkg, file)))
  while (queue.length > 0) {
    const node = queue.pop()
    if (ts.isExportSpecifier(node)) {
      const symbol = checker.getSymbolAtLocation(node.name) ?? checker.getExportSpecifierLocalTargetSymbol(node)
      if (symbol) keepSymbol(symbol)
    } else if (ts.isNamespaceExport(node) || (ts.isExportDeclaration(node) && !node.exportClause)) {
      const declaration = ts.isNamespaceExport(node) ? node.parent : node
      const target = declaration.moduleSpecifier && moduleOf(declaration.moduleSpecifier)
      if (target) keepModule(target)
    } else visit(node)
  }

  const externals = new Set()
  const files = new Map()
  for (const sourceFile of program.getSourceFiles()) {
    if (!ours(sourceFile)) continue
    const specifier = (literal) => rewrite(literal.text, sourceFile, { host, options, externals })
    const printed = sourceFile.statements
      .map((statement) => ({ statement, text: print(statement, kept, specifier) }))
      .filter(({ text }) => text !== null)
    if (printed.length === 0) continue
    const references = sourceFile.typeReferenceDirectives.map(({ fileName }) => {
      externals.add(`@types/${fileName}`)
      return `/// <reference types="${fileName}" />`
    })
    /* a declaration file with no import or export is a script, its declarations global */
    const isModule = printed.some(
      ({ statement }) =>
        ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) || isExported(statement),
    )
    const lines = [...references, ...printed.map(({ text }) => text), ...(isModule ? [] : ['export {}'])]
    files.set(sourceFile.fileName, `${lines.join('\n')}\n`)
  }
  return { files, externals }
}

/** The statement of its source file a declaration is in. */
function topLevel(node) {
  let statement = node
  while (statement.parent && !ts.isSourceFile(statement.parent)) statement = statement.parent
  return statement
}

function isExported(statement) {
  return (
    ts.isExportDeclaration(statement) ||
    ts.isExportAssignment(statement) ||
    (ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement) ?? []).some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword))
  )
}

/** One statement of a kept file as the package writes it, or null when nothing of it is kept: an
 *  import or re-export with only its kept names, anything else whole with its doc comment. Module
 *  specifiers go through `specifier`. */
function print(statement, kept, specifier) {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause
    if (!clause) return null
    const names = []
    if (clause.name && kept.has(clause)) names.push(clause.name.text)
    const bindings = clause.namedBindings
    if (bindings && ts.isNamespaceImport(bindings) && kept.has(bindings)) names.push(`* as ${bindings.name.text}`)
    if (bindings && ts.isNamedImports(bindings)) {
      const elements = bindings.elements.filter((element) => kept.has(element))
      if (elements.length > 0) names.push(`{ ${elements.map((element) => element.getText()).join(', ')} }`)
    }
    if (names.length === 0) return null
    return `import ${clause.isTypeOnly ? 'type ' : ''}${names.join(', ')} from '${specifier(statement.moduleSpecifier)}';`
  }
  if (ts.isExportDeclaration(statement)) {
    const from = statement.moduleSpecifier ? ` from '${specifier(statement.moduleSpecifier)}'` : ''
    const type = statement.isTypeOnly ? 'type ' : ''
    const clause = statement.exportClause
    if (!clause) return kept.has(statement) ? `export ${type}*${from};` : null
    if (ts.isNamespaceExport(clause)) return kept.has(clause) ? `export ${type}* as ${clause.name.text}${from};` : null
    const elements = clause.elements.filter((element) => kept.has(element))
    if (elements.length === 0) return null
    return `export ${type}{ ${elements.map((element) => element.getText()).join(', ')} }${from};`
  }
  if (!kept.has(statement)) return null
  const sourceFile = statement.getSourceFile()
  const start = statement.getStart(sourceFile, true)
  const literals = []
  const collect = (node) => {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
      literals.push(node.argument.literal)
    ts.forEachChild(node, collect)
  }
  collect(statement)
  let text = sourceFile.text.slice(start, statement.end)
  for (const literal of literals.reverse())
    text =
      text.slice(0, literal.getStart(sourceFile) - start) + `'${specifier(literal)}'` + text.slice(literal.end - start)
  return text
}

/** A module specifier as the package writes it: another of its files by its path relative to
 *  this one, ending `.js` as Node's resolution asks; a package as it is, noted in `externals`. */
function rewrite(specifier, sourceFile, { host, options, externals }) {
  if (!specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('@/')) {
    const parts = specifier.split('/')
    externals.add(specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0])
    return specifier
  }
  const resolved = ts.resolveModuleName(specifier, sourceFile.fileName, options, host).resolvedModule?.resolvedFileName
  if (!resolved?.startsWith(pkg + path.sep) || !resolved.endsWith('.d.ts'))
    throw new Error(
      `${path.relative(pkg, sourceFile.fileName)}: "${specifier}" does not resolve to a declaration of the package`,
    )
  const relative = path.relative(path.dirname(sourceFile.fileName), resolved).split(path.sep).join('/')
  return `${relative.startsWith('.') ? '' : './'}${relative.slice(0, -'.d.ts'.length)}.js`
}

/** The package's files type-checked as a consumer reads them, with nothing of Doop's sources
 *  around, so a statement the shaking left out, or a module that does not resolve, stops the
 *  pack before anything is written. Only the package's own files are checked: the libraries'
 *  declarations are theirs. */
function check(files) {
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: [],
    strict: true,
    noEmit: true,
  }
  const directories = new Set([...files.keys()].flatMap((file) => ancestors(path.dirname(file))))
  const host = packageHost(options, { read: (file) => files.get(file), isDirectory: (dir) => directories.has(dir) })
  const program = ts.createProgram(
    Object.keys(ENTRIES).map((file) => path.join(pkg, file)),
    options,
    host,
  )
  const diagnostics = [
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program
      .getSourceFiles()
      .filter((sourceFile) => files.has(sourceFile.fileName))
      .flatMap((sourceFile) => [
        ...program.getSyntacticDiagnostics(sourceFile),
        ...program.getSemanticDiagnostics(sourceFile),
      ]),
  ]
  if (diagnostics.length > 0) throw new Error(`The packed declarations do not type-check:\n${format(diagnostics)}`)
  return program
}

/** `dir` and each directory above it, up to the package's. */
function ancestors(dir) {
  return dir === pkg || !dir.startsWith(pkg) ? [pkg] : [dir, ...ancestors(path.dirname(dir))]
}

/**
 * `dependencies` for every package the declarations name, at the version Doop's package.json
 * asks for (its `@types/` package where Doop takes the types from one), a peer left to the
 * manifest's `peerDependencies`. Then every other package the type-check read declarations from
 * must come with those: one that installing them does not bring (a library's optional peer,
 * such as `pg`'s types for drizzle's `node-postgres`) is a dependency too.
 */
function dependenciesOf(externals, program) {
  const wanted = { ...doopPackage.dependencies, ...doopPackage.devDependencies }
  const peers = manifest.peerDependencies ?? {}
  const dependencies = {}
  for (const name of externals) {
    const typesName = name.startsWith('@types/') ? name : `@types/${name.replace(/^@(.+)\/(.+)$/, '$1__$2')}`
    if (name in peers || typesName in peers) continue
    if (PEERS_WITH_TYPES.includes(name))
      throw new Error(`the declarations name ${name}, which integration-api/package.json must list as a peer`)
    const listed = typesName in wanted ? typesName : name
    if (!(listed in wanted)) throw new Error(`the declarations name ${name}, which Doop's package.json does not list`)
    dependencies[listed] = wanted[listed]
  }

  const read = packagesRead(program)
  const missing = () => {
    const installed = installedWith([...Object.keys(peers), ...Object.keys(dependencies)])
    return [...read].filter(([dir]) => !installed.has(dir)).map(([, name]) => name)
  }
  let added
  do {
    added = missing().filter((name) => name in wanted && !(name in dependencies))
    for (const name of added) dependencies[name] = wanted[name]
  } while (added.length > 0)
  const unlisted = missing()
  if (unlisted.length > 0)
    throw new Error(
      `the declarations read ${unlisted.join(', ')}, which neither the dependencies bring nor Doop's package.json lists`,
    )
  return Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)))
}

/** The packages a program read declarations from, by the directory each is installed in. */
function packagesRead(program) {
  const marker = `${path.sep}node_modules${path.sep}`
  const read = new Map()
  for (const sourceFile of program.getSourceFiles()) {
    const at = sourceFile.fileName.lastIndexOf(marker)
    if (at < 0 || program.isSourceFileDefaultLibrary(sourceFile)) continue
    const segments = sourceFile.fileName.slice(at + marker.length).split(path.sep)
    const name = segments.slice(0, segments[0].startsWith('@') ? 2 : 1).join('/')
    read.set(sourceFile.fileName.slice(0, at + marker.length) + name.split('/').join(path.sep), name)
  }
  return read
}

/** The directories of the packages installing `names` puts in node_modules, as Doop's own
 *  node_modules has them: each with its dependencies and its peers that are not optional. */
function installedWith(names) {
  const installed = new Set()
  const install = (name, from) => {
    const dir = locate(name, from)
    if (!dir || installed.has(dir)) return
    installed.add(dir)
    const {
      dependencies = {},
      optionalDependencies = {},
      peerDependencies = {},
      peerDependenciesMeta = {},
    } = JSON.parse(ts.sys.readFile(path.join(dir, 'package.json')))
    const peers = Object.keys(peerDependencies).filter((peer) => !peerDependenciesMeta[peer]?.optional)
    for (const next of [...Object.keys(dependencies), ...Object.keys(optionalDependencies), ...peers])
      install(next, dir)
  }
  for (const name of names) install(name, root)
  return installed
}

/** Where Node finds the package `name` from `dir`. */
function locate(name, dir) {
  const candidate = path.join(dir, 'node_modules', ...name.split('/'))
  if (isFile(path.join(candidate, 'package.json'))) return candidate
  const parent = path.dirname(dir)
  return parent === dir ? undefined : locate(name, parent)
}

/** manifest.json's JSON Schema, for editors: what the loader's zod schema accepts, the
 *  `apiVersion` these types describe, and the `$schema` key that points an editor at it. */
function manifestJsonSchema() {
  const schema = zodToJsonSchema(manifestSchema, { $refStrategy: 'none' })
  return {
    $schema: schema.$schema,
    title: 'Doop integration package manifest',
    description: `manifest.json of a Doop integration package built against apiVersion ${apiVersion}.`,
    ...schema,
    properties: {
      $schema: { type: 'string' },
      ...schema.properties,
      apiVersion: { ...schema.properties.apiVersion, const: apiVersion },
    },
  }
}

function format(diagnostics) {
  return ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: (file) => file,
    getCurrentDirectory: () => root,
    getNewLine: () => '\n',
  })
}
