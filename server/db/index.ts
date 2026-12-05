import { env } from '../env.ts'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MigrationConfig } from 'drizzle-orm/migrator'
import type { PGlite } from '@electric-sql/pglite'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import * as schema from './schema.ts'

/**
 * DATABASE_URL set   -> real Postgres (production: Railway/Fly managed PG)
 * DATABASE_URL unset -> PGlite, an embedded Postgres persisted to ./data/pg
 *                       (a directory from an older PGlite is upgraded first: pgliteUpgrade.ts)
 * Same dialect, same schema, same queries either way.
 *
 * Schema changes: edit schema.ts / auth-schema.ts, or a built-in
 * integration's own schema.ts (listed in drizzle.config.ts), then `npx
 * drizzle-kit generate` — the SQL lands in ./migrations and is applied here
 * at boot. Integration packages bring their own migrations, run by
 * server/integrationMigrations.ts under their own journal table.
 * Migration 0000 doubles as a baseline: fully idempotent, so databases
 * created by the pre-migration boot DDL adopt the journal cleanly.
 */

export type Db = NodePgDatabase<typeof schema>

export let db: Db
let pgliteClient: PGlite | undefined

/* resolved from this file, not process.cwd() — the server may be launched
   from anywhere (tests spawn it from a temp working directory) */
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations')

/* the migrator of the driver initDb opened, which differs between Postgres and PGlite */
let migrator: ((config: MigrationConfig) => Promise<void>) | undefined

export async function initDb(): Promise<void> {
  const url = env.DATABASE_URL
  if (url) {
    const { drizzle } = await import('drizzle-orm/node-postgres')
    const postgresDb = drizzle(url, { schema })
    const { migrate } = await import('drizzle-orm/node-postgres/migrator')
    db = postgresDb
    migrator = (config) => migrate(postgresDb, config)
  } else {
    const { PGlite } = await import('@electric-sql/pglite')
    const { drizzle } = await import('drizzle-orm/pglite')
    const dir = path.join(process.cwd(), 'data', 'pg')
    /* a directory PGlite 0.5 wrote (PostgreSQL 18) is copied into a current one first, and kept */
    const { upgradePgliteDir } = await import('./pgliteUpgrade.ts')
    await upgradePgliteDir(dir)
    fs.mkdirSync(dir, { recursive: true }) // PGlite's own mkdir isn't recursive
    pgliteClient = new PGlite(dir)
    const pgliteDb = drizzle(pgliteClient, { schema })
    const { migrate } = await import('drizzle-orm/pglite/migrator')
    db = pgliteDb as unknown as Db
    migrator = (config) => migrate(pgliteDb, config)
  }
  await migrateFolder({ migrationsFolder: MIGRATIONS })
}

/** Checkpoint and close the embedded database before the process exits. */
export async function closeDb(): Promise<void> {
  await pgliteClient?.close()
}

/** Apply a drizzle-kit migrations folder to the database initDb opened, on Postgres and PGlite
 *  alike: Doop's own. The pending migrations run in one transaction, so a failing one leaves none
 *  of them applied. An integration package's are run by server/integrationMigrations.ts, which
 *  holds them to the package's tables. */
async function migrateFolder(config: MigrationConfig): Promise<void> {
  if (!migrator) throw new Error('migrateFolder before initDb')
  await migrator(config)
}
