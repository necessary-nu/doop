import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const { db } = await import('../server/db/index.ts')
const { migratePackage, MigrationRefusal } = await import('../server/integrationMigrations.ts')

const tempDirs: string[] = []

function makeMigrationsFolder(entries: { tag: string; when: number; sql: string }[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'doop-migration-test-'))
  tempDirs.push(dir)
  mkdirSync(path.join(dir, 'meta'), { recursive: true })
  writeFileSync(
    path.join(dir, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: entries.map((entry, idx) => ({
        idx,
        version: '7',
        when: entry.when,
        tag: entry.tag,
        breakpoints: true,
      })),
    }),
  )
  for (const entry of entries) writeFileSync(path.join(dir, `${entry.tag}.sql`), entry.sql)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('migratePackage', () => {
  it('does not throw when a package has no migrations folder and its journal table exists but is empty', async () => {
    await db.execute(sql`create schema if not exists drizzle`)
    await db.execute(
      sql`create table if not exists drizzle."__integration_empty_journal" (id serial primary key, hash text not null, created_at bigint)`,
    )
    await expect(migratePackage('empty_journal', undefined)).resolves.toBeUndefined()
  })

  it('refuses a migration that changes search_path to evade the current-schema prefix check', async () => {
    const folder = makeMigrationsFolder([
      {
        tag: '0000_search_path',
        when: 1_700_000_000_000,
        sql: [
          'create schema if not exists sneaky;',
          'set local search_path to sneaky;',
          'create table sneaky__items (id text primary key);',
        ].join('\n--> statement-breakpoint\n'),
      },
    ])
    await expect(migratePackage('sneaky', folder)).rejects.toThrow(MigrationRefusal)
    /* the whole transaction rolled back: neither the schema nor the table remains */
    const { rows } = await db.execute<{ n: string }>(
      sql`select count(*)::text as n from information_schema.tables where table_schema = 'sneaky'`,
    )
    expect(Number(rows[0]?.n)).toBe(0)
  })
})
