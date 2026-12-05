import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SyntaxKind } from 'typescript/unstable/ast'
import {
  isExportAssignment,
  isExportDeclaration,
  isExportSpecifier,
  isIdentifier,
  isImportDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNamedExports,
  isNamedImports,
  isNamespaceExport,
  isNamespaceImport,
  isPropertyAccessExpression,
  isQualifiedName,
  isSourceFile,
  isStringLiteral,
} from 'typescript/unstable/ast/is'
import { API, SymbolFlags } from 'typescript/unstable/sync'
import { z } from 'zod'
import { INTEGRATION_API_VERSION, manifestSchema } from '../shared/integrationManifest.ts'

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

   TypeScript 7 has no JavaScript compiler API: its `tsc` writes the declarations, and the
   shaking and the check read them through its API (`typescript/unstable/sync`), which runs the
   compiler in a process of its own and hands back its syntax trees and checker.

   The manifest's `repository.url` is the repository the package is published from: npm's
   trusted publishing refuses a package whose `repository.url` is not the repository of the
   workflow that publishes it. */

const root = fileURLToPath(new URL('../', import.meta.url))
const out = path.resolve(process.argv[2] ?? path.join(root, 'integration-api/dist'))
const tsc = path.join(path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc')

/** Where the package's files live while they are worked out: inside the repository, so that
 *  `node_modules` resolves as it does for Doop, and never written to. */
const pkg = path.join(root, 'integration-api', '.declarations')
const typesDir = path.join(pkg, 'types')
/** The config of the programs over the package, read from memory as the package's files are. */
const pkgConfig = path.join(pkg, 'tsconfig.json')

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

const doopPackage = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const template = JSON.parse(await readFile(path.join(root, 'integration-api/package.json'), 'utf8'))
/* the types describe the integration APIs of this Doop, and are published at its version: the one version line */
if ('version' in template)
  throw new Error(
    `integration-api/package.json gives a version (${template.version}): the types are published at Doop's own (package.json, ${doopPackage.version}), so leave it out`,
  )
const manifest = { name: template.name, version: INTEGRATION_API_VERSION, ...template }

const declarations = emitDeclarations()
const { files, externals } = withProgram(packageFiles(declarations), shake)
const dependencies = withProgram(checkedFiles(files), (program) => dependenciesOf(externals, check(program, files)))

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

function isDirectory(dir) {
  return existsSync(dir) && statSync(dir).isDirectory()
}

/** The declarations of every Doop source the entries reach, by the package path each is read at
 *  (`types/<path>.d.ts`), as TypeScript's `tsc` writes them: run over those sources with Doop's
 *  own tsconfig, into a directory of its own. A hand-written declaration file is read as it is. */
function emitDeclarations() {
  const sources = Object.values(ENTRIES)
    .flatMap((text) => [...text.matchAll(/'\.\/types\/([^']+)\.js'/g)].map(([, file]) => file))
    .map((file) => sourceOf(path.join(typesDir, `${file}.d.ts`)))
    .filter((file) => file !== undefined)
  /* in the repository, as the package's files are: the config's `types` (node, vite/client) resolve from where it is */
  const work = mkdtempSync(path.join(root, 'integration-api', '.emit-'))
  const emitted = path.join(work, 'types')
  try {
    const config = path.join(work, 'tsconfig.json')
    writeFileSync(
      config,
      JSON.stringify({
        extends: path.join(root, 'tsconfig.json'),
        compilerOptions: {
          noEmit: false,
          declaration: true,
          emitDeclarationOnly: true,
          declarationMap: false,
          sourceMap: false,
          incremental: false,
          rootDir: root,
          outDir: emitted,
        },
        files: sources,
      }),
    )
    const run = spawnSync(process.execPath, [tsc, '-p', config, '--pretty', 'false'], { cwd: root, encoding: 'utf8' })
    if (run.status !== 0)
      throw new Error(
        `TypeScript could not write the declarations of the integration API's sources:\n${run.stdout}${run.stderr}`,
      )
    /* read now: the directory goes once this returns */
    const texts = new Map()
    const readAll = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) readAll(full)
        else if (full.endsWith('.d.ts'))
          texts.set(path.join(typesDir, path.relative(emitted, full)), readFileSync(full, 'utf8'))
      }
    }
    if (isDirectory(emitted)) readAll(emitted)
    /* undefined for a source the entries do not reach: the check then names the import that needed it */
    return (file) => {
      if (texts.has(file)) return texts.get(file)
      const source = sourceOf(file)
      return source?.endsWith('.d.ts') ? readFileSync(source, 'utf8') : undefined
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** The program over the package: its entries, and the declarations of Doop's sources at the
 *  paths the entries import them by. */
function packageFiles(declarationOf) {
  const config = {
    compilerOptions: {
      target: 'es2022',
      module: 'esnext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      lib: ['es2022', 'dom', 'dom.iterable'],
      types: [],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      esModuleInterop: true,
      paths: { '@/*': [path.join(typesDir, 'src', '*')] },
    },
    files: Object.keys(ENTRIES).map((file) => path.join(pkg, file)),
  }
  const entryText = (file) => (path.dirname(file) === pkg ? ENTRIES[path.basename(file)] : undefined)
  return {
    read: (file) => (file === pkgConfig ? JSON.stringify(config) : (entryText(file) ?? declarationOf(file))),
    isDirectory: (dir) =>
      !dir.includes(`${path.sep}node_modules`) &&
      (dir === pkg ||
        dir === typesDir ||
        (dir.startsWith(typesDir) && isDirectory(path.join(root, path.relative(typesDir, dir))))),
  }
}

/** The package's files as a consumer reads them, with nothing of Doop's sources around. */
function checkedFiles(files) {
  const config = {
    compilerOptions: {
      target: 'es2022',
      module: 'esnext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      lib: ['es2022', 'dom', 'dom.iterable'],
      types: [],
      strict: true,
      noEmit: true,
    },
    files: Object.keys(ENTRIES).map((file) => path.join(pkg, file)),
  }
  const directories = new Set([...files.keys()].flatMap((file) => ancestors(path.dirname(file))))
  return {
    read: (file) => (file === pkgConfig ? JSON.stringify(config) : files.get(file)),
    isDirectory: (dir) => directories.has(dir),
  }
}

/**
 * `run` with the program over the package's files, read through `read` (undefined: not a file
 * of the package) and everything else, the libraries and node_modules, from disk: TypeScript's
 * API (`typescript/unstable/sync`) on a compiler process that is closed once `run` returns.
 */
function withProgram({ read, isDirectory: isPackageDirectory }, run) {
  const inPackage = (file) => file === pkg || file.startsWith(pkg + path.sep)
  const api = new API({
    cwd: root,
    fs: {
      readFile: (file) => (inPackage(file) ? (read(file) ?? null) : undefined),
      fileExists: (file) => (inPackage(file) ? read(file) !== undefined : undefined),
      directoryExists: (dir) => (inPackage(dir) ? isPackageDirectory(dir) : undefined),
      realpath: (file) => (inPackage(file) ? file : undefined),
    },
  })
  try {
    const project = api.updateSnapshot({ openProjects: [pkgConfig] }).getProject(pkgConfig)
    if (!project) throw new Error('TypeScript opened no program over the package')
    const configProblems = project.program.getConfigFileParsingDiagnostics()
    if (configProblems.length > 0)
      throw new Error(`The package's tsconfig is refused:\n${format(configProblems, read)}`)
    return run(project, read)
  } finally {
    api.close()
  }
}

/**
 * The package's files, each holding only the statements its entries need, and the packages
 * those statements name. From the entries' exports, every name a kept statement uses is
 * followed to its declaration, through each import and re-export on the way, which is kept
 * too; a namespace used whole (`typeof schema`, `export *`) keeps every export of its module.
 */
function shake(project) {
  const { program, checker } = project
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
    if (isImportDeclaration(statement)) return
    if (isExportDeclaration(statement)) {
      const clause = statement.exportClause
      if (clause && isNamedExports(clause)) for (const element of clause.elements) keep(element)
      else if (clause) keep(clause)
      else keep(statement)
      return
    }
    keep(statement)
  }

  const declarationsOf = (symbol) =>
    (symbol.declarations ?? []).map((handle) => handle.resolve(project)).filter((node) => node !== undefined)

  const moduleOf = (specifier) => {
    const symbol = checker.getSymbolAtLocation(specifier)
    return symbol ? declarationsOf(symbol).find(isSourceFile) : undefined
  }

  const keepSymbol = (start, { member } = { member: false }) => {
    let symbol = start
    while (symbol.flags & SymbolFlags.Alias) {
      for (const declaration of declarationsOf(symbol)) if (ours(declaration.getSourceFile())) kept.add(declaration)
      const next = checker.getImmediateAliasedSymbol(symbol)
      if (!next || next.id === symbol.id) return
      symbol = next
    }
    for (const declaration of declarationsOf(symbol)) {
      if (isSourceFile(declaration)) {
        /* `ns.Name` needs only `Name`, which is followed on its own */
        if (!member) keepModule(declaration)
      } else if (ours(declaration.getSourceFile())) keepStatement(topLevel(declaration))
    }
  }

  /* every name a statement uses, asked of the checker at once (one request, not one per name) */
  const visit = (statement) => {
    const names = []
    const walk = (node) => {
      if (isIdentifier(node)) names.push(node)
      else if (isImportTypeNode(node) && !node.qualifier && isLiteralTypeNode(node.argument)) {
        const target = moduleOf(node.argument.literal)
        if (target) keepModule(target)
      }
      node.forEachChild(walk)
    }
    walk(statement)
    if (names.length === 0) return
    const symbols = checker.getSymbolAtLocation(names)
    names.forEach((node, at) => {
      const symbol = symbols[at]
      if (!symbol) return
      const qualifies =
        (isQualifiedName(node.parent) && node.parent.left === node) ||
        (isPropertyAccessExpression(node.parent) && node.parent.expression === node)
      keepSymbol(symbol, { member: qualifies })
    })
  }

  const sourceFiles = program.getSourceFileNames().flatMap((fileName) => {
    if (!fileName.startsWith(pkg + path.sep)) return []
    const sourceFile = program.getSourceFile(fileName)
    return sourceFile ? [sourceFile] : []
  })
  for (const file of Object.keys(ENTRIES)) keepModule(program.getSourceFile(path.join(pkg, file)))
  while (queue.length > 0) {
    const node = queue.pop()
    if (isExportSpecifier(node)) {
      const symbol = checker.getSymbolAtLocation(node.name) ?? checker.getExportSpecifierLocalTargetSymbol(node)
      if (symbol) keepSymbol(symbol)
    } else if (isNamespaceExport(node) || (isExportDeclaration(node) && !node.exportClause)) {
      const declaration = isNamespaceExport(node) ? node.parent : node
      const target = declaration.moduleSpecifier && moduleOf(declaration.moduleSpecifier)
      if (target) keepModule(target)
    } else visit(node)
  }

  const externals = new Set()
  const files = new Map()
  for (const sourceFile of sourceFiles) {
    const specifier = (literal) => rewrite(literal, sourceFile, { moduleOf, externals })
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
      ({ statement }) => isImportDeclaration(statement) || isExportDeclaration(statement) || isExported(statement),
    )
    const lines = [...references, ...printed.map(({ text }) => text), ...(isModule ? [] : ['export {}'])]
    files.set(sourceFile.fileName, `${lines.join('\n')}\n`)
  }
  return { files, externals }
}

/** The statement of its source file a declaration is in. */
function topLevel(node) {
  let statement = node
  while (statement.parent && !isSourceFile(statement.parent)) statement = statement.parent
  return statement
}

function isExported(statement) {
  return (
    isExportDeclaration(statement) ||
    isExportAssignment(statement) ||
    (statement.modifiers ?? []).some(({ kind }) => kind === SyntaxKind.ExportKeyword)
  )
}

/** One statement of a kept file as the package writes it, or null when nothing of it is kept: an
 *  import or re-export with only its kept names, anything else whole with its doc comment. Module
 *  specifiers go through `specifier`. */
function print(statement, kept, specifier) {
  if (isImportDeclaration(statement)) {
    const clause = statement.importClause
    if (!clause) return null
    const names = []
    if (clause.name && kept.has(clause)) names.push(clause.name.text)
    const bindings = clause.namedBindings
    if (bindings && isNamespaceImport(bindings) && kept.has(bindings)) names.push(`* as ${bindings.name.text}`)
    if (bindings && isNamedImports(bindings)) {
      const elements = bindings.elements.filter((element) => kept.has(element))
      if (elements.length > 0) names.push(`{ ${elements.map((element) => element.getText()).join(', ')} }`)
    }
    if (names.length === 0) return null
    const type = clause.phaseModifier === SyntaxKind.TypeKeyword ? 'type ' : ''
    return `import ${type}${names.join(', ')} from '${specifier(statement.moduleSpecifier)}';`
  }
  if (isExportDeclaration(statement)) {
    const from = statement.moduleSpecifier ? ` from '${specifier(statement.moduleSpecifier)}'` : ''
    const type = statement.isTypeOnly ? 'type ' : ''
    const clause = statement.exportClause
    if (!clause) return kept.has(statement) ? `export ${type}*${from};` : null
    if (isNamespaceExport(clause)) return kept.has(clause) ? `export ${type}* as ${clause.name.text}${from};` : null
    const elements = clause.elements.filter((element) => kept.has(element))
    if (elements.length === 0) return null
    return `export ${type}{ ${elements.map((element) => element.getText()).join(', ')} }${from};`
  }
  if (!kept.has(statement)) return null
  const sourceFile = statement.getSourceFile()
  const start = statement.getStart(sourceFile, true)
  const literals = []
  const collect = (node) => {
    if (isImportTypeNode(node) && isLiteralTypeNode(node.argument) && isStringLiteral(node.argument.literal))
      literals.push(node.argument.literal)
    node.forEachChild(collect)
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
function rewrite(literal, sourceFile, { moduleOf, externals }) {
  const specifier = literal.text
  if (!specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('@/')) {
    const parts = specifier.split('/')
    externals.add(specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0])
    return specifier
  }
  const resolved = moduleOf(literal)?.fileName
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
function check({ program }, files) {
  const diagnostics = [
    ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...[...files.keys()].flatMap((file) => [
      ...program.getSyntacticDiagnostics(file),
      ...program.getSemanticDiagnostics(file),
    ]),
  ]
  if (diagnostics.length > 0)
    throw new Error(`The packed declarations do not type-check:\n${format(diagnostics, (file) => files.get(file))}`)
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
  for (const fileName of program.getSourceFileNames()) {
    const at = fileName.lastIndexOf(marker)
    if (at < 0 || program.getSourceFileMetadata(fileName)?.isDefaultLibrary) continue
    const segments = fileName.slice(at + marker.length).split(path.sep)
    const name = segments.slice(0, segments[0].startsWith('@') ? 2 : 1).join('/')
    read.set(fileName.slice(0, at + marker.length) + name.split('/').join(path.sep), name)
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
    } = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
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

/** manifest.json's JSON Schema, for editors: what the loader's zod schema accepts (its input side, before
 *  paths are normalised), the version of Doop these types are as the `apiVersion` an editor suggests, and the
 *  `$schema` key that points an editor at it. A key the schema does not name is flagged: the loader would drop it
 *  unread. */
function manifestJsonSchema() {
  const schema = z.toJSONSchema(manifestSchema, { target: 'draft-7', io: 'input' })
  return {
    $schema: schema.$schema,
    title: 'Doop integration package manifest',
    description: `manifest.json of a Doop integration package, from the types of Doop ${INTEGRATION_API_VERSION}.`,
    ...schema,
    properties: {
      $schema: { type: 'string' },
      ...schema.properties,
      apiVersion: { ...schema.properties.apiVersion, examples: [INTEGRATION_API_VERSION] },
    },
    additionalProperties: false,
  }
}

/** Diagnostics as `tsc` prints them, `file(line,column): error TS<code>: message`, each chained
 *  message on a line of its own below; `read` gives a file's text, for the line. */
function format(diagnostics, read) {
  const text = (diagnostic, depth) =>
    [
      `${'  '.repeat(depth)}${diagnostic.text}`,
      ...(diagnostic.messageChain ?? []).map((chained) => text(chained, depth + 1)),
    ].join('\n')
  return diagnostics
    .map((diagnostic) => {
      const source = diagnostic.fileName && (read(diagnostic.fileName) ?? readIfFile(diagnostic.fileName))
      const where = diagnostic.fileName
        ? `${path.relative(root, diagnostic.fileName)}${source === undefined ? '' : `(${lineAndColumn(source, diagnostic.pos)})`}: `
        : ''
      return `${where}error TS${diagnostic.code}: ${text(diagnostic, 0).trimStart()}`
    })
    .join('\n')
}

function readIfFile(file) {
  return isFile(file) ? readFileSync(file, 'utf8') : undefined
}

function lineAndColumn(source, pos) {
  const before = source.slice(0, pos).split('\n')
  return `${before.length},${(before.at(-1)?.length ?? 0) + 1}`
}
