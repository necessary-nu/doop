import { sql, type SQL } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { db } from './db/index.ts'

/**
 * An integration package's migrations (spec: .context/specs/integration-packages.md, Server
 * loading): its drizzle-kit folder applied under a journal of its own, `drizzle.__integration_<id>`,
 * in the format drizzle's migrator keeps. Doop runs them itself rather than through drizzle's
 * `migrate`, so that the whole run is one transaction it holds: the package's tables are checked
 * before it commits, and a package whose migrations made or dropped a table outside its prefix is
 * refused with nothing of them left behind (Postgres's DDL is transactional, PGlite's too).
 */

/** The Postgres advisory lock taken around each package's migrations (`'doopmigr'` as a bigint):
 *  Doop runs one process, but a deploy that overlaps the old process with the new one boots a second
 *  on the same database, and two running the same migrations at once would fail one of them. One
 *  key for every package rather than one each, so that while a package's migrations run no other
 *  package's tables appear in the comparison its check makes (`outsideThePrefix`). Taken for the
 *  transaction (`pg_advisory_xact_lock`), so it goes with its commit or undo. */
const MIGRATIONS_LOCK = '7237125654870321010'

/** Why a package's migrations were not applied, in Doop's words: the same for everyone who reads it. */
export class MigrationRefusal extends Error {}

/** The start of every table name a package may make: its id with dashes as underscores, then two
 *  underscores. An id has no two dashes in a row (shared/integrationManifest.ts), so no package's
 *  prefix begins another's, and no table of Doop's has two underscores in a row. */
function tablePrefix(id: string): string {
  return `${id.replaceAll('-', '_')}__`
}

/* a type, not an interface: `execute`'s row type wants an index signature */
type Journaled = { created_at: string | number | null }

type Executor = Pick<typeof db, 'execute'>

/** Apply the pending migrations of package `id` from `migrationsFolder` (undefined for a package with
 *  none), in one transaction under MIGRATIONS_LOCK: each migration after the last one its journal has, by the time
 *  drizzle-kit stamped it (`when`), as drizzle's migrator would. A journal holding a migration the
 *  folder does not have is a version older than one that ran here, and refuses the package with a
 *  MigrationRefusal before anything runs. Before it commits, the tables of the database are compared
 *  with what they were before the first statement: a table made, or dropped, outside the package's
 *  prefix (in the current schema under another name, or in any other schema) refuses the package
 *  too, and the transaction is undone. A failing statement rejects with the database's error, undone
 *  the same way. */
export async function migratePackage(id: string, migrationsFolder: string | undefined): Promise<void> {
  const migrations = migrationsFolder ? readMigrationFiles({ migrationsFolder }) : []
  const name = `__integration_${id}`
  const journal = sql`drizzle.${sql.identifier(name)}`
  await db.transaction(async (tx) => {
    /* the first statement, read committed: what the journal says is read once the lock is held,
       so a second process waiting here finds the first one's migrations run */
    await tx.execute(sql`select pg_advisory_xact_lock(${MIGRATIONS_LOCK}::bigint)`)
    if (!migrationsFolder) {
      const { rows } = await tx.execute<{ journal: string | null }>(
        sql`select to_regclass(${`drizzle."${name}"`})::text as journal`,
      )
      if (rows[0]?.journal) {
        const unknown = ranElsewhere(await journaled(tx, journal), migrations)
        if (unknown) throw unknown
      }
      return
    }
    await tx.execute(sql`create schema if not exists drizzle`)
    await tx.execute(
      sql`create table if not exists ${journal} (id serial primary key, hash text not null, created_at bigint)`,
    )
    const ran = await journaled(tx, journal)
    const unknown = ranElsewhere(ran, migrations)
    if (unknown) throw unknown
    const last = Math.max(Number.NEGATIVE_INFINITY, ...ran)
    const pending = migrations.filter((migration) => migration.folderMillis > last)
    if (!pending.length) return
    const before = await tablesOf(tx)
    for (const migration of pending) {
      for (const statement of migration.sql) await tx.execute(sql.raw(statement))
      await tx.execute(
        sql`insert into ${journal} ("hash", "created_at") values (${migration.hash}, ${migration.folderMillis})`,
      )
    }
    const refusal = outsideThePrefix(before, await tablesOf(tx), tablePrefix(id))
    if (refusal) throw new MigrationRefusal(refusal)
  })
}

/** When each migration the journal has was stamped. */
async function journaled(tx: Executor, journal: SQL): Promise<number[]> {
  const { rows } = await tx.execute<Journaled>(sql`select created_at from ${journal}`)
  return rows.map((row) => Number(row.created_at))
}

/** The refusal for a journal that ran migrations the folder does not have, or undefined. */
function ranElsewhere(ran: number[], migrations: { folderMillis: number }[]): MigrationRefusal | undefined {
  const known = new Set(migrations.map((migration) => migration.folderMillis))
  const unknown = ran.filter((stamped) => !known.has(stamped))
  if (!unknown.length) return undefined
  const count = unknown.length === 1 ? '1 migration' : `${unknown.length} migrations`
  const newest = new Date(Math.max(...unknown)).toISOString()
  return new MigrationRefusal(
    `the database ran ${count} of it that its folder does not have (the newest stamped ${newest}): a version older than the one that ran here. Put that version, or a newer one, back`,
  )
}

interface Tables {
  /** the schema unqualified names are made in */
  current: string
  /** `schema.table`, every table and view the database has outside the system schemas */
  names: Set<string>
}

async function tablesOf(tx: Executor): Promise<Tables> {
  const { rows } = await tx.execute<{ schema: string; name: string; current: string }>(sql`
    select table_schema as schema, table_name as name, current_schema() as current
    from information_schema.tables
    where table_schema not in ('pg_catalog', 'information_schema') and table_schema not like 'pg\\_%'
  `)
  const current = rows[0]?.current ?? 'public'
  return { current, names: new Set(rows.map((row) => `${row.schema}.${row.name}`)) }
}

/** Why the tables `after` a package's migrations are not what it may make of `before`, or undefined:
 *  every table made or dropped is in the current schema and named with the package's prefix. */
function outsideThePrefix(before: Tables, after: Tables, prefix: string): string | undefined {
  const own = (qualified: string) => qualified.startsWith(`${before.current}.${prefix}`)
  const shown = (qualified: string) =>
    qualified.startsWith(`${before.current}.`) ? `"${qualified.slice(before.current.length + 1)}"` : `"${qualified}"`
  const made = [...after.names].filter((name) => !before.names.has(name) && !own(name))
  const dropped = [...before.names].filter((name) => !after.names.has(name) && !own(name))
  const problems = [
    ...(made.length ? [`made ${made.map(shown).join(', ')}`] : []),
    ...(dropped.length ? [`dropped ${dropped.map(shown).join(', ')}`] : []),
  ]
  if (!problems.length) return undefined
  return `its migrations ${problems.join(' and ')}, outside its tables (named "${prefix}…")`
}
