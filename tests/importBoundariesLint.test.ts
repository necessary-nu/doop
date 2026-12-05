import { rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Diagnostic, lint, scratchRepo } from './lintHarness.ts'

/**
 * The layer-boundary rule (scripts/lint-import-boundaries.mjs), run the way `bun run lint` runs
 * it: this repo's .oxlintrc.json and oxlint, over probe files laid out like the repo in a scratch
 * directory (tests/lintHarness.ts says why). The probes import files that need not exist; the rule
 * only resolves paths.
 */

/** probe file -> its source -> how many imports the rule reports in it */
const PROBES: [string, string, number][] = [
  /* shared/ imports only shared/ and packages */
  ['shared/server.ts', "import { store } from '../server/store.ts'", 1],
  ['shared/srcTypes.ts', "import type { Frame } from '../src/lib/frames.ts'", 1],
  ['shared/typeImport.ts', "export type Frame = import('../src/lib/frames.ts').Frame", 1],
  ['shared/alias.ts', "import { cn } from '@/lib/utils'", 1],
  ['shared/ok.ts', "import { createHash } from 'node:crypto'\nimport type { Frame } from './types.ts'", 0],
  /* src/ imports no server code */
  ['src/lib/server.ts', "import { env } from '../../server/env.ts'", 1],
  ['src/lib/typeImport.ts', "export type Env = import('../../server/env.ts').Env", 1],
  ['src/lib/serverTypes.ts', "import type { Env } from '../../server/env.ts'", 1],
  ['src/pages/dynamic.tsx', "export const load = () => import('../../server/mcp.ts')", 1],
  ['src/lib/ok.ts', "import { cn } from './utils.ts'\nimport { x } from '../../shared/types.ts'", 0],
  /* server/ imports nothing from src/ */
  ['server/src.ts', "import { cn } from '../src/lib/utils.ts'", 1],
  ['server/srcTypes.ts', "import type { Theme } from '../src/lib/theme.ts'", 1],
  ['server/reexport.ts', "export * from '../src/lib/utils.ts'", 1],
  ['server/worker.cjs', "require('../src/lib/utils.js')", 1],
  /* every module extension TypeScript and Node take is checked */
  ['shared/leak.mts', "import { store } from '../server/store.ts'", 1],
  ['shared/leak.cts', "import { store } from '../server/store.ts'", 1],
  ['src/lib/leak.jsx', "import { env } from '../../server/env.ts'", 1],
  ['server/view.tsx', "import { cn } from '../src/lib/utils.ts'", 1],
  ['server/ok.ts', "import { store } from './store.ts'\nimport { x } from '../shared/types.ts'", 0],
  /* the core reaches a built-in integration only through the registry, server/extensions.ts */
  ['server/core.ts', "import { disconnectAgent } from './slack/jobs.ts'", 1],
  ['server/db/lazy.ts', "export const load = () => import('../linear/jobs.ts')", 1],
  ['server/coreTypes.ts', "import type { StorybookSource } from './storybook/sources.ts'", 1],
  ['shared/builtin.ts', "import { sourcesOf } from '../server/storybook/sources.ts'", 1],
  ['src/lib/builtin.ts', "import { LinearError } from '../../server/linear/client.ts'", 1],
  ['server/extensions.ts', "import { linearExtension } from './linear/extension.ts'", 0],
  [
    'server/linear/ok.ts',
    "import { store } from '../store.ts'\nimport { SlackError } from '../slack/client.ts'\nimport { x } from '../../shared/types.ts'",
    0,
  ],
  ['server/slack/src.ts', "import { cn } from '../../src/lib/utils.ts'", 1],
  /* nor names their tables, which their own schema files define */
  ['server/slack/schema.ts', "export const slackSessions = pgTable(\n  'slack_sessions',\n  {},\n)", 0],
  ['server/storybook/schema.ts', "export const storybookSources = pgTable('storybook_sources', {})", 0],
  ['server/rawSql.ts', 'export const drop = (id: string) => sql`DELETE FROM slack_sessions WHERE id = ${id}`', 1],
  ['shared/tableName.ts', "export const table = 'storybook_sources'", 1],
  ['server/slack/jobs.ts', 'export const due = sql`SELECT * FROM slack_sessions`', 0],
  ['server/otherTable.ts', "export const table = 'slack_sessions_archive'", 0],
  /* the rule leaves every other folder alone */
  ['scripts/tool.ts', "import { db } from '../server/db/index.ts'", 0],
]

/** The rule's reports for the probes, oxlint run from `cwd`. */
const boundaries = (cwd: string) => lint(cwd).filter((d) => d.code === 'boundaries(layers)')

let scratch = ''
let diagnostics: Diagnostic[] = []
let linkedDiagnostics: Diagnostic[] = []

beforeAll(async () => {
  scratch = await scratchRepo(PROBES)
  const dir = path.join(scratch, 'repo')
  diagnostics = boundaries(dir)
  /* the same checkout opened through a link (a junction on Windows, which needs no rights) */
  const linked = path.join(scratch, 'linked')
  await symlink(dir, linked, 'junction')
  linkedDiagnostics = boundaries(linked)
}, 60_000)

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

describe('layer-boundary lint rule', () => {
  it.each(PROBES)('%s: %s', (file, _source, reports) => {
    expect(diagnostics.filter((d) => d.filename === file).map((d) => d.message)).toHaveLength(reports)
  })

  it('says which boundary was crossed and what to do instead', () => {
    expect(diagnostics.find((d) => d.filename === 'server/src.ts')?.message).toBe(
      "'../src/lib/utils.ts' crosses from server/ into src/ (the browser app). server/ does not import the browser app. Move what both sides need into shared/.",
    )
  })

  it('says how the core reaches a built-in integration instead', () => {
    expect(diagnostics.find((d) => d.filename === 'server/core.ts')?.message).toBe(
      "'./slack/jobs.ts' crosses from server/ into server/slack/, a built-in integration's own folder. The core reaches a built-in integration only through the registry in server/extensions.ts, as it reaches a package: give ServerExtension a hook.",
    )
    expect(diagnostics.find((d) => d.filename === 'shared/tableName.ts')?.message).toBe(
      "This names storybook_sources, a table of the built-in integration in server/storybook/. The core reaches an integration's data only through the hooks in server/extensions.ts.",
    )
  })

  it('reports the same through a symlinked checkout', () => {
    /* oxlint lints files in parallel, so the order of its reports varies from run to run */
    const reports = (all: Diagnostic[]) => all.map((d) => `${d.filename}: ${d.message}`).sort()
    expect(reports(linkedDiagnostics)).toEqual(reports(diagnostics))
  })
})
