import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

const emptyMcp = z.object({ mcpServers: z.object({}).strict() }).strict()
const jsonObject = z.record(z.string(), z.unknown())
const swarmOnlyPlugins = z.object({ swarm: z.object({ enabled: z.boolean() }).strict() }).strict()
const DISALLOWED_CONFIG_KEYS = new Set([
  'mcpServers',
  'hooks',
  'skills',
  'agents',
  'extensions',
  'permissions',
  'tools',
])
const DISALLOWED_GEMINI_KEYS = new Set([
  'mcpServers',
  'mcp',
  'hooks',
  'hooksConfig',
  'skills',
  'agents',
  'extensions',
  'permissions',
  'tools',
  'security',
])
const DISALLOWED_PROJECT_ENTRIES = new Set(['mcp_config.json', 'settings.json', 'agents', 'skills', 'plugins', 'hooks'])

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('Invalid Antigravity worker configuration.')
  }
}

async function readOptionalFile(path: string, maxBytes: number): Promise<string | undefined> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw new Error('Could not inspect the Antigravity worker profile.')
  })
  if (!info) return undefined
  if (!info.isFile() || info.size > maxBytes)
    throw new Error('Antigravity worker profile contains unsupported configuration.')
  return readFile(path, 'utf8')
}

async function assertEmptyMcpFile(path: string) {
  const raw = await readOptionalFile(path, 64_000)
  if (raw === undefined || !raw.trim()) return
  if (!emptyMcp.safeParse(parseJson(raw)).success)
    throw new Error(
      'Antigravity worker profile contains global MCP configuration or customizations. Use a dedicated login profile.',
    )
}

function isNonEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

function assertCleanConfigJson(raw: string) {
  const parsed = jsonObject.safeParse(parseJson(raw))
  if (!parsed.success) throw new Error('Invalid Antigravity worker configuration.')
  for (const [key, value] of Object.entries(parsed.data)) {
    if (key === 'plugins') {
      if (value !== undefined && !swarmOnlyPlugins.safeParse(value).success)
        throw new Error('Antigravity worker profile contains global customizations.')
      continue
    }
    if (DISALLOWED_CONFIG_KEYS.has(key) && isNonEmptyValue(value))
      throw new Error(
        'Antigravity worker profile contains global MCP configuration or customizations. Use a dedicated login profile.',
      )
  }
}

async function assertCleanProjectsDir(directory: string, depth = 0) {
  if (depth > 4) throw new Error('Antigravity worker profile contains unexpected nested project configuration.')
  const entries = await readdir(directory)
  for (const entry of entries) {
    if (DISALLOWED_PROJECT_ENTRIES.has(entry))
      throw new Error('Antigravity worker profile contains global customizations.')
    const entryPath = join(directory, entry)
    const info = await lstat(entryPath)
    if (info.isSymbolicLink()) throw new Error('Antigravity worker profile contains global customizations.')
    if (info.isDirectory()) await assertCleanProjectsDir(entryPath, depth + 1)
  }
}

/** Global MCP configuration survives --include-default-customizations=false on CLI 1.5.24.
 * Hosted workers therefore require a dedicated CLI login with no global customizations. */
export async function assertAntigravityProfile(home: string) {
  if (!home) throw new Error('Antigravity requires a dedicated home directory.')

  const configDir = join(home, '.gemini/config')
  const configEntries = await readdir(configDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw new Error('Could not inspect the Antigravity worker profile.')
  })
  for (const entry of configEntries) {
    const entryPath = join(configDir, entry)
    const info = await lstat(entryPath)
    if (info.isSymbolicLink()) throw new Error('Antigravity worker profile contains global customizations.')
    // CLI 1.5.24 creates these defaults and project state during normal sessions.
    if (entry === 'projects' && info.isDirectory()) {
      await assertCleanProjectsDir(entryPath)
      continue
    }
    if (!info.isFile() || info.size > 64_000)
      throw new Error('Antigravity worker profile contains global customizations.')
    const raw = await readFile(entryPath, 'utf8')
    if (entry === '.migrated' && raw.length <= 100) continue
    if (entry === 'mcp_config.json') {
      if (!raw.trim() || emptyMcp.safeParse(parseJson(raw)).success) continue
      throw new Error(
        'Antigravity worker profile contains global MCP configuration or customizations. Use a dedicated login profile.',
      )
    }
    if (entry === 'config.json') {
      assertCleanConfigJson(raw)
      continue
    }
    throw new Error(
      'Antigravity worker profile contains global MCP configuration or customizations. Use a dedicated login profile.',
    )
  }

  // User-level customizations under ~/.agents/ must be absent/empty.
  const agentsDir = join(home, '.agents')
  const agentsEntries = await readdir(agentsDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw new Error('Could not inspect the Antigravity worker profile.')
  })
  if (agentsEntries.length > 0)
    throw new Error('Antigravity worker profile contains global customizations under ~/.agents.')

  await assertEmptyMcpFile(join(home, '.gemini/antigravity-cli/mcp_config.json'))

  const geminiSettings = await readOptionalFile(join(home, '.gemini/settings.json'), 64_000)
  if (geminiSettings !== undefined && geminiSettings.trim()) {
    const parsed = jsonObject.safeParse(parseJson(geminiSettings))
    if (!parsed.success) throw new Error('Invalid Antigravity worker configuration.')
    for (const [key, value] of Object.entries(parsed.data)) {
      if (DISALLOWED_GEMINI_KEYS.has(key) && isNonEmptyValue(value))
        throw new Error(
          'Antigravity worker profile contains global MCP configuration or customizations. Use a dedicated login profile.',
        )
    }
  }

  const cliSettings = await readOptionalFile(join(home, '.gemini/antigravity-cli/settings.json'), 2000)
  if (cliSettings === undefined) return
  if (!z.object({}).strict().safeParse(parseJson(cliSettings)).success)
    throw new Error('Antigravity worker requires empty CLI settings. Existing settings were not changed.')
}
