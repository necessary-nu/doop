import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mountPackage } from './integrationFixtures.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Two processes booting on one Postgres at once (spec: .context/specs/integration-packages.md,
 * One process): Doop runs one, but a deploy that overlaps the old process with the new one boots a
 * second against the same database. Each takes a Postgres advisory lock around a package's
 * migrations, so the second waits for the first, then finds them run, and both load the package.
 *
 * Opt-in: PGlite is one connection in one process, so this needs a Postgres server.
 * DOOP_TEST_POSTGRES_URL names one (`postgres://postgres@127.0.0.1:5432`), where the test makes a
 * database of its own and drops it after.
 */

const url = process.env.DOOP_TEST_POSTGRES_URL
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'slow-migration')

describe.skipIf(!url)("a package's migrations on one Postgres, from two processes", () => {
  const database = `doop_lock_${process.pid}_${Date.now()}`
  let admin: pg.Client
  let databaseUrl: string
  let packagesDir: string
  const servers: Server[] = []

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: `${url}/postgres` })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${database}`)
    databaseUrl = `${url}/${database}`
    packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-lock-'))
    /* Doop's own migrations first, on their own: they are not what is under test */
    const first = await startServer({ DATABASE_URL: databaseUrl, DOOP_INTEGRATIONS_DIR: packagesDir })
    await first.stop()
    mountPackage(FIXTURE, path.join(packagesDir, 'slow-migration'))
  }, 60_000)

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.stop()))
    await admin?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
    await admin?.end()
    if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
  })

  it('runs them once, and both processes load the package', async () => {
    const env = { DATABASE_URL: databaseUrl, DOOP_INTEGRATIONS_DIR: packagesDir }
    servers.push(...(await Promise.all([startServer(env), startServer(env)])))
    for (const [index, server] of servers.entries()) {
      const person = await new Client(server).signUp(`lock-${index}@test.dev`, `Person ${index}`)
      const { packages } = await (await person.get('/api/integrations')).json()
      expect(packages, `server ${index}`).toEqual([
        { id: 'slow-migration', folder: 'slow-migration', name: 'Slow migration', version: '1.0.0', loaded: true },
      ])
    }
    const journal = new pg.Client({ connectionString: databaseUrl })
    await journal.connect()
    try {
      const { rows } = await journal.query('SELECT hash FROM drizzle."__integration_slow-migration"')
      expect(rows).toHaveLength(1)
    } finally {
      await journal.end()
    }
  }, 60_000)
})
