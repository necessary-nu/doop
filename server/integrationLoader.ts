import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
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
  type ManifestResult,
} from '../shared/integrationManifest.ts'
import type { PagePackage } from '../shared/integrationPage.ts'
import { migrateFolder } from './db/index.ts'
import { env } from './env.ts'
import { extensionProblems, extensions, type ServerExtension } from './extensions.ts'
import { integrationApi, type IntegrationServerApi } from './integrationApi.ts'
import { HookTimeoutError, withinHookBound } from './integrationHooks.ts'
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
}

/** A folder of the integrations directory, read as far as its manifest. */
interface Found {
  folder: string
  dir: string
  manifest: ManifestResult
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
 *  cannot be read goes by its name). Each one: its manifest checked, its migrations run under
 *  `__integration_<id>`, its `server.js` imported and its default export called with the
 *  package's IntegrationServerApi (each within DOOP_INTEGRATIONS_HOOK_MS), and its MCP tools
 *  checked against `doopToolNames` (Doop's own, over MCP and in a Doop Agent run) and every
 *  extension's before it. Never rejects. */
export async function loadIntegrationPackages(doopToolNames: readonly string[]): Promise<void> {
  for (const found of readPackages(env.DOOP_INTEGRATIONS_DIR)) {
    const { manifest } = found.manifest
    const id = manifest?.id ?? found.folder
    try {
      const pkg = await loadPackage(found, doopToolNames)
      loaded.set(id, pkg)
      statuses.push({ id, name: pkg.manifest.name, version: pkg.manifest.version, loaded: true })
      console.log(`[integrations] ${id} ${pkg.manifest.version} loaded`)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      statuses.push({
        id,
        ...(manifest ? { name: manifest.name, version: manifest.version } : {}),
        loaded: false,
        reason,
        shown: error instanceof Refusal ? error.shown : 'failed to load',
      })
      console.error(`[integrations] ${id} not loaded: ${reason}`)
    }
  }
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
 *  cached for good; any other is checked again on every use. */
export function servePackageFile(req: express.Request<{ path?: string[] }>, res: express.Response): void {
  const [id = '', ...file] = req.params.path ?? []
  const served = loaded.get(id)?.files.get(file.join('/'))
  if (!served) {
    res.sendStatus(404)
    return
  }
  res.set('Cache-Control', req.query.v === served.hash ? IMMUTABLE : 'no-cache')
  res.type(served.type).send(served.body)
}

function fileUrl(manifest: IntegrationManifest, file: string | undefined, files: Map<string, PageFile>) {
  const served = file === undefined ? undefined : files.get(file)
  if (!file || !served) return undefined
  const encoded = file.split('/').map(encodeURIComponent).join('/')
  return `/integrations/${manifest.id}/${encoded}?v=${served.hash}`
}

/** The package folders under `root` (symlinks followed, dot folders left out), sorted by id. A
 *  missing directory is no packages. */
function readPackages(root: string): Found[] {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.error(`[integrations] cannot read ${root}: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
  const found = names
    .filter((name) => !name.startsWith('.') && isDirectory(path.join(root, name)))
    .map((folder) => {
      const dir = path.join(root, folder)
      return { folder, dir, manifest: readManifest(dir) }
    })
  const idOf = (entry: Found) => entry.manifest.manifest?.id ?? entry.folder
  return found.sort((a, b) => byCodePoint(idOf(a), idOf(b)) || byCodePoint(a.folder, b.folder))
}

function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function readManifest(dir: string): ManifestResult {
  let text: string
  try {
    text = readFileSync(path.join(dir, 'manifest.json'), 'utf8')
  } catch {
    return { ok: false, reason: 'the folder has no manifest.json' }
  }
  try {
    return parseManifest(JSON.parse(text))
  } catch (error) {
    return { ok: false, reason: `manifest.json is not JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** One package through every step, or the reason it stopped as the rejection. Its extension
 *  joins `extensions` last, once nothing else can fail, and only then does what its factory
 *  subscribed to start; a refused package's is dropped. */
async function loadPackage({ dir, manifest: read }: Found, doopToolNames: readonly string[]): Promise<LoadedPackage> {
  if (!read.ok) throw new Refusal(read.reason)
  const { manifest } = read
  const takenIds = new Set([...RESERVED_INTEGRATION_IDS, ...extensions.map((e) => e.id), ...loaded.keys()])
  const refusal = checkManifest(manifest, { takenIds, hasFile: (file) => inFolder(dir, file) })
  if (refusal) throw new Refusal(refusal)
  if (manifest.migrations) await migrate(manifest.id, path.join(dir, manifest.migrations))
  const files = pageFiles(dir, manifest)
  if (manifest.server) {
    const packageApi = integrationApi(manifest.id)
    try {
      const extension = await serverExtension(dir, manifest, manifest.server, packageApi.api)
      const problems = extensionProblems(extension)
      if (problems.length) throw new Refusal(`its extension is refused: ${problems.join('; ')}`)
      const refusal = packageToolRefusal(extension, toolOwners(doopToolNames))
      if (refusal) throw new Refusal(refusal)
      extensions.push(extension)
      packageApi.accept()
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

async function migrate(id: string, migrationsFolder: string): Promise<void> {
  try {
    await migrateFolder({ migrationsFolder, migrationsTable: `__integration_${id}` })
  } catch (error) {
    /* a failed statement's own words, not drizzle's wrapper that quotes the whole migration */
    const cause = error instanceof DrizzleQueryError && error.cause instanceof Error ? error.cause : error
    throw failedStep('migrations failed', cause)
  }
}

function pageFiles(dir: string, manifest: IntegrationManifest): Map<string, PageFile> {
  const files = new Map<string, PageFile>()
  for (const [file, type] of [
    [manifest.client, 'js'],
    [manifest.css, 'css'],
  ] as const) {
    if (!file) continue
    const body = readFileSync(path.join(dir, file))
    files.set(file, { body, hash: createHash('sha256').update(body).digest('hex').slice(0, 12), type })
  }
  return files
}

async function serverExtension(
  dir: string,
  manifest: IntegrationManifest,
  file: string,
  api: IntegrationServerApi,
): Promise<ServerExtension> {
  let module: { default?: unknown }
  try {
    const imported = import(pathToFileURL(path.join(dir, file)).href) as Promise<{ default?: unknown }>
    module = await withinHookBound(imported, `importing ${file}`)
  } catch (error) {
    if (error instanceof HookTimeoutError) throw new Refusal(error.message)
    throw failedStep(`${file} could not be imported`, error)
  }
  if (typeof module.default !== 'function') throw new Refusal(`${file} has no default export function`)
  const factory = module.default as (doop: IntegrationServerApi) => unknown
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
