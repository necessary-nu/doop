import { z } from 'zod'

/**
 * An integration package's `manifest.json` (spec: .context/specs/integration-packages.md,
 * Package): who it is, which version of Doop's integration APIs it was built against, and which
 * of its files it has. Read by server/integrationLoader.ts at boot; a package whose manifest is
 * refused is not loaded, and the reason is what the Integrations page shows.
 */

export const SUPPORTED_API_VERSIONS: readonly number[] = [1]

/** The first segments of Doop's own routes below /api/canvases/:id/, where a package's canvas
 *  routes are mounted under its id (`actor` and `thumbnail` are named by the REST middleware's
 *  rules in server/index.ts). tests/integrationManifest.test.ts fails when a core route takes one
 *  not listed here. */
const CORE_CANVAS_ROUTE_SEGMENTS = [
  'actor',
  'agents',
  'assets',
  'cards',
  'claim',
  'comments',
  'component-libraries',
  'components',
  'duplicate',
  'fonts',
  'frames',
  'github',
  'guidelines',
  'guides',
  'import',
  'library',
  'members',
  'pages',
  'people',
  'proposals',
  'publish',
  'references',
  'skills',
  'stack',
  'sync-flow',
  'sync-keys',
  'thumbnail',
  'token-themes',
  'tokens',
  'workspace',
]

/** Ids a package may not take: the built-in integrations' URL segments and status keys;
 *  `packages`, the status object's list of packages (server/integrations.ts); the core's own
 *  automation step types (`agent`, `pull`), since a package's step's `type` is its id; and the
 *  segments of the core's canvas routes. */
export const RESERVED_INTEGRATION_IDS: readonly string[] = [
  'linear',
  'slack',
  'storybook',
  'meta',
  'packages',
  'agent',
  'pull',
  ...CORE_CANVAS_ROUTE_SEGMENTS,
]

/** `__integration_<id>` and the package's `<id>_…` tables stay inside Postgres's 63-byte names. */
const MAX_ID_LENGTH = 40

/** The segments of a path inside the package folder, or null when it is absolute, climbs out
 *  with `..`, names no file, or is written for another platform (a backslash, a drive letter). */
function insideSegments(file: string): string[] | null {
  if (file.startsWith('/') || file.includes('\\') || file.includes(':')) return null
  const segments = file.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) return null
  return segments
}

const packagePath = z
  .string()
  .refine((file) => insideSegments(file) !== null, 'must be a path inside the package folder')
  .transform((file) => insideSegments(file)!.join('/'))

/** What `manifest.json` holds; the types package publishes it as a JSON Schema for authors' editors
 *  (scripts/pack-integration-api.mjs). */
export const manifestSchema = z.object({
  id: z
    .string()
    .max(MAX_ID_LENGTH, `must be at most ${MAX_ID_LENGTH} characters`)
    .regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes, starting with a letter'),
  name: z.string().trim().min(1).max(80),
  version: z.string().trim().min(1).max(40),
  apiVersion: z.number().int(),
  /** an ES module for Node whose default export is `(doop) => ServerExtension` */
  server: packagePath.optional(),
  /** an ES module for the browser whose default export is the `ClientIntegration` */
  client: packagePath.optional(),
  /** a stylesheet loaded with the page */
  css: packagePath.optional(),
  /** a drizzle-kit output folder */
  migrations: packagePath.optional(),
})

export type IntegrationManifest = z.infer<typeof manifestSchema>

const PACKAGE_FILES = ['server', 'client', 'css', 'migrations'] as const

export type ManifestResult =
  | { ok: true; manifest: IntegrationManifest }
  /** `manifest`: what it says, when it is well formed and refused for what it says */
  | { ok: false; reason: string; manifest?: IntegrationManifest }

/** A manifest as read from `manifest.json`: well formed, an id a package may take, an
 *  `apiVersion` this server supports. Paths come back relative to the package folder, without
 *  `./`. */
export function parseManifest(raw: unknown): ManifestResult {
  const parsed = manifestSchema.safeParse(raw)
  if (!parsed.success) {
    const reason = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`)
      .join('; ')
    return { ok: false, reason }
  }
  const manifest = parsed.data
  if (RESERVED_INTEGRATION_IDS.includes(manifest.id))
    return { ok: false, reason: `id "${manifest.id}" is reserved`, manifest }
  if (!SUPPORTED_API_VERSIONS.includes(manifest.apiVersion))
    return {
      ok: false,
      reason: `apiVersion ${manifest.apiVersion} is not supported (this server supports ${SUPPORTED_API_VERSIONS.join(', ')})`,
      manifest,
    }
  return { ok: true, manifest }
}

/** Why a well-formed manifest cannot load on this instance, or null when it can: its id is
 *  taken (a built-in, or a package loaded before it), or it names a file its folder does not
 *  have. `hasFile` is asked for each named path, relative to the package folder. */
export function checkManifest(
  manifest: IntegrationManifest,
  instance: { takenIds: ReadonlySet<string>; hasFile(file: string): boolean },
): string | null {
  if (instance.takenIds.has(manifest.id)) return `id "${manifest.id}" is already in use`
  for (const field of PACKAGE_FILES) {
    const file = manifest[field]
    if (file !== undefined && !instance.hasFile(file)) return `${field} "${file}" is not in the package folder`
  }
  return null
}

/** One folder of the integrations directory, as GET /api/integrations lists it under
 *  `packages`: its manifest's id (the folder's name when the manifest could not be read), name
 *  and version, and why it did not load. */
export interface IntegrationPackageStatus {
  id: string
  name?: string
  version?: string
  loaded: boolean
  /** in full for an instance admin; for anyone else without what an error said (`server.js failed`,
   *  `migrations failed`), which can name the server's paths or a statement */
  reason?: string
}
