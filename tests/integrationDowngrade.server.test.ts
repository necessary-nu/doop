import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mountPackage } from './integrationFixtures.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * A package put back to an older version than the one that ran on this database (spec:
 * .context/specs/integration-packages.md, Server loading): its folder lacks a migration the
 * database's journal for it has, so the tables are newer than its code. It is refused with why,
 * and its tables are left as they are; the newer version loads again.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')

let packagesDir: string
let server: Server | undefined
/* signed in on the first boot; its session outlives the restarts, which keep the database */
let admin: Client

beforeAll(() => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-downgrade-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
})

afterAll(async () => {
  await server?.stop()
  rmSync(packagesDir, { recursive: true, force: true })
})

/** The fixture's folder without its newest migration, as its previous version shipped it. */
function dropNewestMigration(): void {
  const journalFile = path.join(packagesDir, 'fixture', 'migrations', 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: { tag: string }[] }
  const newest = journal.entries.pop()!
  writeFileSync(journalFile, JSON.stringify(journal, null, 2))
  rmSync(path.join(packagesDir, 'fixture', 'migrations', `${newest.tag}.sql`))
}

describe('a package older than the one that ran here', () => {
  it('is refused, its tables kept, and loads again once the newer version is back', async () => {
    server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir, ADMIN_EMAILS: 'downgrade-admin@test.dev' })
    admin = await new Client(server).signUp('downgrade-admin@test.dev', 'Admin')
    expect((await admin.post('/api/integrations/fixture/items', { id: 'kept', name: 'Kept' })).status).toBe(201)
    await server.stop({ keepData: true })

    dropNewestMigration()
    server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir }, server.dataDir)
    const status = await (await admin.get('/api/integrations')).json()
    expect(status.packages).toEqual([
      {
        id: 'fixture',
        folder: 'fixture',
        name: 'Fixture',
        version: '1.0.0',
        loaded: false,
        reason:
          'the database ran 1 migration of it that its folder does not have (the newest stamped 2026-12-07T00:00:00.000Z): a version older than the one that ran here. Put that version, or a newer one, back',
      },
    ])
    expect((await admin.get('/api/integrations/fixture/items')).status).toBe(404)
    await server.stop({ keepData: true })

    mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
    server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir }, server.dataDir)
    expect(await (await admin.get('/api/integrations/fixture/items')).json()).toEqual([{ id: 'kept', name: 'Kept' }])
  })

  it('is refused when it has no migrations at all and the database ran some', async () => {
    await server!.stop({ keepData: true })
    const manifestFile = path.join(packagesDir, 'fixture', 'manifest.json')
    const { migrations: _migrations, ...manifest } = JSON.parse(readFileSync(manifestFile, 'utf8'))
    writeFileSync(manifestFile, JSON.stringify(manifest))
    server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir }, server!.dataDir)
    const [listed] = (await (await admin.get('/api/integrations')).json()).packages
    expect(listed).toMatchObject({
      id: 'fixture',
      loaded: false,
      reason: expect.stringMatching(/^the database ran 5 migrations of it that its folder does not have/),
    })
  })
})
