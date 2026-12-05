import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DrizzleQueryError } from 'drizzle-orm'
import type express from 'express'
import {
  checkManifest,
  parseManifest,
  RESERVED_INTEGRATION_IDS,
  type IntegrationManifest,
  type IntegrationPackageStatus,
} from '../shared/integrationManifest.ts'
import type { PagePackage } from '../shared/integrationPage.ts'
import { env } from './env.ts'
import { extensionProblems, extensions, type ServerExtension } from './extensions.ts'
import { integrationApi, type IntegrationServerApi } from './integrationApi.ts'
import { rememberPackages } from './integrationAbsence.ts'
import { HookTimeoutError, withinHookBound } from './integrationHooks.ts'
import { MigrationRefusal, migratePackage } from './integrationMigrations.ts'
import { packageToolRefusal, toolOwners } from './integrationTools.ts'

/**
 * Integration packages (spec: .context/specs/integration-packages.md, Server loading): the
 * folders of DOOP_INTEGRATIONS_DIR, loaded once at boot. server/index.ts runs
 * `loadIntegrationPackages` right after `initDb`, since a package's migrations need the database,
 * and before anything reads `extensions`, which each loaded package's `ServerExtension` joins
 * after the built-ins. A package that fails a step is skipped and logged; the server starts
 * without it. Its MCP tools are checked before it joins (server/integrationTools.ts): every one
 * an MCP agent and a Doop Agent run is offered, so a mistake in one would reach every request.
 */

const IMMUTABLE = 'public, max-age=31536000, immutable'

/** A file the page loads, held in memory so what is served is what its hash was taken of. */
interface PageFile {
  body: Buffer
  /** the start of the file's sha256, the `v` of its URL */
  hash: string
  /** what it is served as, whatever its name */
  type: 'js' | 'css'
}

interface LoadedPackage {
  manifest: IntegrationManifest
  /** its client and stylesheet, by the path the manifest names them by */
  files: Map<string, PageFile>
  /** what its server.js answered, when it has one */
  extension?: ServerExtension
}

/** A folder of the integrations directory, read as far as its manifest: what it says, or why it
 *  could not be read (with what it says, when it is well formed and refused for that). */
interface Found {
  folder: string
  dir: string
  read: { ok: true; manifest: IntegrationManifest } | { ok: false; refusal: Refusal; manifest?: IntegrationManifest }
}

/** Why a package did not load: the message in full, for the log and the instance's admins, and
 *  `shown` for everyone else, which leaves out what an error of the package's, Node's or the
 *  database's own said (a path on the server, a statement). */
class Refusal extends Error {
  readonly shown: string
  constructor(reason: string, shown = reason, options?: ErrorOptions) {
    super(reason, options)
    this.shown = shown
  }
}

/** A refusal whose words are an error's own: `shown` says which step failed, and nothing more. */
function failedStep(step: string, error: unknown): Refusal {
  return new Refusal(`${step}: ${error instanceof Error ? error.message : String(error)}`, step, { cause: error })
}

const statuses: (IntegrationPackageStatus & { shown?: string })[] = []
const loaded = new Map<string, LoadedPackage>()

/** Load every package in the integrations directory, in id order (a folder whose manifest
 *  cannot be read goes by its name; two folders giving one id, by folder name). Each one: its
 *  manifest checked, its client files read and its `server.js` imported (within
 *  DOOP_INTEGRATIONS_HOOK_MS), its migrations run under `__integration_<id>` and held to its tables
 *  (server/integrationMigrations.ts), its default export called with the package's
 *  IntegrationServerApi (within the bound too), and its MCP tools checked against `doopToolNames`
 *  (Doop's own, over MCP and in a Doop Agent run) and every extension's before it. What can be
 *  refused without the database is refused before the migrations run, so a package that cannot
 *  load does not migrate. Individual package failures are skipped and logged; updating and reading
 *  the `integration_packages` ledger (`rememberPackages`) is a required boot step and rejects if
 *  the database cannot be reached. */
export async function loadIntegrationPackages(doopToolNames: readonly string[]): Promise<void> {
  /* each id to the first folder that gave it, loaded or not: a second folder giving it is refused */
  const claimed = new Map<string, string>()
  for (const found of readPackages(env.DOOP_INTEGRATIONS_DIR)) {
    const { manifest } = found.read
    const id = manifest?.id ?? found.folder
    const { folder } = found
    try {
      const pkg = await loadPackage(found, doopToolNames, claimed)
      loaded.set(id, pkg)
      statuses.push({ id, folder, name: pkg.manifest.name, version: pkg.manifest.version, loaded: true })
      console.log(`[integrations] ${id} ${pkg.manifest.version} loaded`)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      statuses.push({
        id,
        folder,
        ...(manifest ? { name: manifest.name, version: manifest.version } : {}),
        loaded: false,
        reason,
        shown: error instanceof Refusal ? error.shown : 'failed to load',
      })
      console.error(`[integrations] ${id} not loaded: ${reason}`)
    }
  }
  await rememberPackages([...loaded.values()].map((pkg) => pkg.extension ?? { id: pkg.manifest.id }))
}

/** Every folder the integrations directory had at boot, loaded or not, in the order they were
 *  loaded: what GET /api/integrations lists as `packages`. Why one did not load is given in full
 *  to an instance admin (`full`), and in short to everyone else. */
export function packageStatuses({ full }: { full: boolean }): IntegrationPackageStatus[] {
  return statuses.map(({ shown, ...status }) => (full || shown === undefined ? status : { ...status, reason: shown }))
}

/** The loaded packages that give the page a client or a stylesheet, with the URLs it loads them
 *  from, each carrying its file's hash: what the page lists (server/pageHtml.ts). */
export function clientPackages(): PagePackage[] {
  return [...loaded.values()].flatMap(({ manifest, files }) => {
    const client = fileUrl(manifest, manifest.client, files)
    const css = fileUrl(manifest, manifest.css, files)
    if (!client && !css) return []
    return [{ id: manifest.id, version: manifest.version, ...(client ? { client } : {}), ...(css ? { css } : {}) }]
  })
}

/** GET /integrations/<id>/<file>: a loaded package's client and stylesheet, under the paths its
 *  manifest names them by, and nothing else. A URL with the file's hash (`clientPackages`) is
 *  cached for good; any other is checked again on every use. `/integrations/`, which names no
 *  package, is the Integrations page with its trailing slash, left to the routes after this one. */
export function servePackageFile(
  req: express.Request<{ path?: string[] }>,
  res: express.Response,
  next: express.NextFunction,
): void {
  const [id = '', ...file] = req.params.path ?? []
  if (!id) return next()
  const served = loaded.get(id)?.files.get(file.join('/'))
  if (!served) {
    res.sendStatus(404)
    return
  }
  res.set('Cache-Control', req.query.v === served.hash ? IMMUTABLE : 'no-cache')
  res.set('X-Content-Type-Options', 'nosniff')
  res.type(served.type).send(served.body)
}

function fileUrl(manifest: IntegrationManifest, file: string | undefined, files: Map<string, PageFile>) {
  const served = file === undefined ? undefined : files.get(file)
  if (!file || !served) return undefined
  const encoded = file.split('/').map(encodeURIComponent).join('/')
  return `/integrations/${manifest.id}/${encoded}?v=${served.hash}`
}

/** The package folders under `root` (symlinks followed, dot entries and plain files left out),
 *  sorted by id. A link to nothing, or a folder that cannot be read, is listed with why. A
 *  missing directory is no packages, which is said. */
function readPackages(root: string): Found[] {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      console.log(`[integrations] no integration packages: ${root} (DOOP_INTEGRATIONS_DIR) does not exist`)
    else console.error(`[integrations] cannot read ${root}: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
  const found = names
    .filter((name) => !name.startsWith('.'))
    .flatMap((folder): Found[] => {
      const dir = path.join(root, folder)
      const entry = folderEntry(dir)
      if (entry === 'not a folder') return []
      return [{ folder, dir, read: entry instanceof Refusal ? { ok: false, refusal: entry } : readManifest(dir) }]
    })
  const idOf = (entry: Found) => entry.read.manifest?.id ?? entry.folder
  return found.sort((a, b) => byCodePoint(idOf(a), idOf(b)) || byCodePoint(a.folder, b.folder))
}

/** An entry of the integrations directory: a folder, a file beside the packages, or why it cannot
 *  be read as a folder (above all a link whose target is not there, which an operator meant as a
 *  package). */
function folderEntry(dir: string): 'folder' | 'not a folder' | Refusal {
  try {
    return statSync(dir).isDirectory() ? 'folder' : 'not a folder'
  } catch (error) {
    const target = linkTarget(dir)
    if (target !== undefined && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return new Refusal(`the folder is a link to ${target}, which is not there`, 'the folder is a link to nothing')
    return failedStep('the folder could not be read', error)
  }
}

function linkTarget(file: string): string | undefined {
  try {
    return readlinkSync(file)
  } catch {
    return undefined
  }
}

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function readManifest(dir: string): Found['read'] {
  let text: string
  try {
    text = readFileSync(path.join(dir, 'manifest.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { ok: false, refusal: new Refusal('the folder has no manifest.json') }
    return { ok: false, refusal: failedStep('manifest.json could not be read', error) }
  }
  let parsed: ReturnType<typeof parseManifest>
  try {
    parsed = parseManifest(JSON.parse(text))
  } catch (error) {
    const reason = `manifest.json is not JSON: ${error instanceof Error ? error.message : String(error)}`
    return { ok: false, refusal: new Refusal(reason) }
  }
  if (parsed.ok) return parsed
  return { ok: false, refusal: new Refusal(parsed.reason), ...(parsed.manifest ? { manifest: parsed.manifest } : {}) }
}

/** One package through every step, or the reason it stopped as the rejection. Its extension
 *  joins `extensions` last, once nothing else can fail, and only then does what its factory
 *  subscribed to start; a refused package's is dropped. `claimed` holds each id an earlier folder
 *  gave, with that folder. */
async function loadPackage(
  { folder, dir, read }: Found,
  doopToolNames: readonly string[],
  claimed: Map<string, string>,
): Promise<LoadedPackage> {
  const named = read.manifest?.id
  if (named !== undefined) {
    const first = claimed.get(named)
    if (first !== undefined) throw new Refusal(`id "${named}" is already the package's in the folder "${first}"`)
    claimed.set(named, folder)
  }
  if (!read.ok) throw read.refusal
  const { manifest } = read
  const takenIds = new Set([...RESERVED_INTEGRATION_IDS, ...extensions.map((e) => e.id)])
  const refusal = checkManifest(manifest, { takenIds, hasFile: (file) => inFolder(dir, file) })
  if (refusal) throw new Refusal(refusal)
  const files = pageFiles(dir, manifest)
  const factory = manifest.server ? await importFactory(dir, manifest.server) : undefined
  await migrate(manifest.id, manifest.migrations && path.join(dir, manifest.migrations))
  if (factory && manifest.server) {
    const packageApi = integrationApi(manifest.id)
    try {
      const extension = await serverExtension(manifest, manifest.server, factory, packageApi.api)
      const problems = extensionProblems(extension)
      if (problems.length) throw new Refusal(`its extension is refused: ${problems.join('; ')}`)
      const refusal = packageToolRefusal(extension, toolOwners(doopToolNames))
      if (refusal) throw new Refusal(refusal.reason, refusal.shown)
      extensions.push(extension)
      packageApi.accept()
      return { manifest, files, extension }
    } catch (error) {
      packageApi.refuse()
      throw error
    }
  }
  return { manifest, files }
}

/** Whether `file` is in the package folder, a symlink's target included. */
function inFolder(dir: string, file: string): boolean {
  try {
    return realpathSync(path.join(dir, file)).startsWith(realpathSync(dir) + path.sep)
  } catch {
    return false
  }
}

async function migrate(id: string, migrationsFolder: string | undefined): Promise<void> {
  try {
    await migratePackage(id, migrationsFolder)
  } catch (error) {
    if (error instanceof MigrationRefusal) throw new Refusal(error.message, 'migrations refused')
    /* a failed statement's own words, not drizzle's wrapper that quotes the whole migration */
    const cause = error instanceof DrizzleQueryError && error.cause instanceof Error ? error.cause : error
    throw failedStep('migrations failed', cause)
  }
}

/** The client and stylesheet the page loads, read before anything of the package runs. */
function pageFiles(dir: string, manifest: IntegrationManifest): Map<string, PageFile> {
  const files = new Map<string, PageFile>()
  for (const [file, type] of [
    [manifest.client, 'js'],
    [manifest.css, 'css'],
  ] as const) {
    if (!file) continue
    let body: Buffer
    try {
      body = readFileSync(path.join(dir, file))
    } catch (error) {
      throw failedStep(`${file} could not be read`, error)
    }
    files.set(file, { body, hash: createHash('sha256').update(body).digest('hex').slice(0, 12), type })
  }
  return files
}

type Factory = (doop: IntegrationServerApi) => unknown

/** `file`'s default export, imported within DOOP_INTEGRATIONS_HOOK_MS. Its top level is handed
 *  nothing of Doop's, so it can run before the package's migrations; the factory runs after. */
async function importFactory(dir: string, file: string): Promise<Factory> {
  let module: { default?: unknown }
  try {
    const imported = import(pathToFileURL(path.join(dir, file)).href) as Promise<{ default?: unknown }>
    module = await withinHookBound(imported, `importing ${file}`)
  } catch (error) {
    if (error instanceof HookTimeoutError) throw new Refusal(error.message)
    throw failedStep(`${file} could not be imported`, error)
  }
  if (typeof module.default !== 'function') throw new Refusal(`${file} has no default export function`)
  return module.default as Factory
}

/** The package's extension: what its factory answers, within DOOP_INTEGRATIONS_HOOK_MS. */
async function serverExtension(
  manifest: IntegrationManifest,
  file: string,
  factory: Factory,
  api: IntegrationServerApi,
): Promise<ServerExtension> {
  let extension: unknown
  try {
    extension = await withinHookBound(factory(api), `${file}'s default export`)
  } catch (error) {
    if (error instanceof HookTimeoutError) throw new Refusal(error.message)
    throw failedStep(`${file} failed`, error)
  }
  if (typeof extension !== 'object' || extension === null) throw new Refusal(`${file} answered no ServerExtension`)
  const answered = (extension as { id?: unknown }).id
  if (answered !== manifest.id)
    throw new Refusal(`${file} answered the id ${JSON.stringify(answered)}, not the manifest's "${manifest.id}"`)
  return extension as ServerExtension
}
