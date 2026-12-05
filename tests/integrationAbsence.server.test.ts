import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mountPackage } from './integrationFixtures.ts'
import { Client, startServer, type Server } from './harness.ts'
import { sql } from './stoppedDatabase.ts'

/*
 * A package that is missing for a boot or more (spec: .context/specs/integration-packages.md): its
 * folder removed, or refused as it loads, then back. What Doop did meanwhile that the package would
 * have heard of, or that needed it, reaches it once it is back. Each case boots the server with the
 * fixture, without it, then with it again, on one database.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')

let server: Server | undefined
let packagesDir: string
/* signed up on the first boot; sessions outlive the restarts, which keep the database */
let owner: Client

async function boot(withFixture: boolean, dataDir?: string, env: Record<string, string> = {}): Promise<Server> {
  if (withFixture) mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  else rmSync(path.join(packagesDir, 'fixture'), { recursive: true, force: true })
  return startServer({ DOOP_INTEGRATIONS_DIR: packagesDir, ...env }, dataDir)
}

async function reboot(withFixture: boolean, env: Record<string, string> = {}): Promise<Server> {
  await server!.stop({ keepData: true })
  server = await boot(withFixture, server!.dataDir, env)
  return server
}

const idOf = async (client: Client) => ((await (await client.get('/api/me')).json()) as { id: string }).id
const newCanvas = async (client: Client, name: string) =>
  ((await (await client.post('/api/canvases', { name })).json()) as { id: string }).id

async function keepNote(client: Client, canvasId: string) {
  expect((await client.put(`/api/canvases/${canvasId}/fixture/note`, {})).status).toBe(204)
}

/** Statements on the database, run with the server stopped; it boots again (with the fixture) after. */
async function whileStopped<T>(read: (dataDir: string) => T): Promise<T> {
  await server!.settleWrites()
  await server!.stop({ keepData: true })
  const result = read(server!.dataDir)
  server = await boot(true, server!.dataDir)
  return result
}

/** The scheduler's tick, as of `now`. */
async function tick(now: number): Promise<void> {
  const res = await fetch(`${server!.base}/test/automations/tick`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ now }),
  })
  expect(res.status).toBe(200)
}

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-absence-'))
  server = await boot(true)
  owner = await new Client(server).signUp('absence-owner@test.dev', 'Owner')
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe('the automations of a package that is not loaded for a boot', () => {
  it('keep their schedule: an occurrence is skipped with why, the next one is due as ever', async () => {
    const canvas = await (await owner.post('/api/canvases', { name: 'Absent steps' })).json()
    const step = { id: 'mark', type: 'fixture', canvasId: canvas.id, label: 'Hand off' }
    const created = await (await owner.post('/api/automations', { name: 'Weekly', steps: [step] })).json()
    expect(created.nextRunAt).toEqual(expect.any(Number))

    await reboot(false)
    await tick(created.nextRunAt)
    await expect
      .poll(async () => await (await owner.get(`/api/automations/${created.id}/runs`)).json())
      .toEqual([expect.objectContaining({ status: 'failed', error: 'The fixture integration is not installed' })])
    const skipped = await (await owner.get(`/api/automations/${created.id}`)).json()
    expect(skipped.nextRunAt).toBeGreaterThan(created.nextRunAt)

    /* renamed meanwhile, it stays on the schedule too */
    const renamed = await (await owner.patch(`/api/automations/${created.id}`, { name: 'Renamed' })).json()
    expect(renamed.nextRunAt).toEqual(expect.any(Number))

    await reboot(true)
    await tick(Math.max(skipped.nextRunAt, renamed.nextRunAt))
    await expect
      .poll(async () => await (await owner.get(`/api/automations/${created.id}/runs`)).json())
      .toEqual([
        expect.objectContaining({ status: 'ok', summary: 'Fixture ran “Hand off”' }),
        expect.objectContaining({ status: 'failed' }),
      ])
  })

  it('that lost their schedule while it was missing are scheduled again once it is back', async () => {
    const canvas = await (await owner.post('/api/canvases', { name: 'Unscheduled' })).json()
    const step = { id: 'mark', type: 'fixture', canvasId: canvas.id, label: 'Hand off' }
    const created = await (await owner.post('/api/automations', { name: 'Lost', steps: [step] })).json()
    expect(created.nextRunAt).toEqual(expect.any(Number))
    /* off the schedule, as a tick while its package was missing once left it */
    await server!.stop({ keepData: true })
    sql(server!.dataDir, [['update automations set next_run_at = null where id = $1', [created.id]]])
    server = await boot(true, server!.dataDir)
    await expect
      .poll(async () => (await (await owner.get(`/api/automations/${created.id}`)).json()).nextRunAt)
      .toBe(created.nextRunAt)
  })
})

describe('deletions while a package is missing', () => {
  it('reach it once it is back, in the order they happened, before it serves anything', async () => {
    const gone = await new Client(server!).signUp('absence-gone@test.dev', 'Gone')
    const goneId = await idOf(gone)
    const goneCanvas = await newCanvas(gone, 'Goes with its owner')
    const deleted = await newCanvas(owner, 'Deleted while missing')
    await keepNote(owner, deleted)
    await keepNote(gone, goneCanvas)

    await reboot(false)
    expect((await owner.delete(`/api/canvases/${deleted}`)).status).toBe(200)
    await server!.settleWrites()
    expect((await gone.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
    await server!.settleWrites()
    await reboot(true)
    expect(server!.output()).toContain('[integrations] fixture told of 4 deletion(s) made while it was not loaded')

    const [calls, notes, missed] = await whileStopped((dataDir) =>
      sql(dataDir, [
        ['select hook, subject, canvases from fixture__hook_calls order by seq'],
        ['select canvas_id from fixture__notes where canvas_id = any($1)', [[deleted, goneCanvas]]],
        ['select count(*)::int as left from integration_missed_deletions'],
      ]),
    )
    const known = new Set([deleted, goneId, goneCanvas])
    expect(calls?.filter((call) => known.has(call.subject as string))).toEqual([
      { hook: 'onCanvasDeleted', subject: deleted, canvases: null },
      { hook: 'onUserDeleted', subject: goneId, canvases: [] },
      { hook: 'onCanvasDeleted', subject: goneCanvas, canvases: null },
    ])
    expect(notes).toEqual([])
    expect(missed).toEqual([{ left: 0 }])
  })

  it('one the package fails to take is kept, and told again on the next boot', async () => {
    const refused = await newCanvas(owner, 'Refused once')
    const taken = await newCanvas(owner, 'Taken at once')
    await reboot(false)
    for (const canvasId of [refused, taken]) expect((await owner.delete(`/api/canvases/${canvasId}`)).status).toBe(200)
    await reboot(true, { DOOP_INTEGRATION_FIXTURE__REFUSE_CANVAS: refused })
    const [first] = await whileStopped((dataDir) =>
      sql(dataDir, [['select kind, subject_id from integration_missed_deletions order by seq']]),
    )
    expect(first).toEqual([{ kind: 'canvas', subject_id: refused }])
    const [calls] = await whileStopped((dataDir) =>
      sql(dataDir, [
        ['select subject from fixture__hook_calls where subject = any($1) order by seq', [[refused, taken]]],
      ]),
    )
    expect(calls).toEqual([{ subject: taken }, { subject: refused }])
  })
})

describe('sealed columns while a package is missing', () => {
  it('are noted as not resealed, and resealed once it is back', async () => {
    const holder = await new Client(server!).signUp('absence-sealed@test.dev', 'Sealed')
    const holderId = await idOf(holder)
    expect((await holder.put('/api/integrations/fixture/secret', { token: 'sealed-token' })).status).toBe(204)
    await reboot(false)
    const [pending] = await whileStopped((dataDir) =>
      sql(dataDir, [
        ['select reseal_pending from integration_packages where id = $1', ['fixture']],
        ['update fixture__secrets set token = $1 where user_id = $2', ['plain-token', holderId]],
      ]),
    )
    expect(pending).toEqual([{ reseal_pending: true }])
    await expect
      .poll(async () => (await holder.get('/api/integrations/fixture/secret')).json())
      .toEqual({ stored: expect.stringMatching(/^enc:v1:/), token: 'plain-token' })
    const [cleared] = await whileStopped((dataDir) =>
      sql(dataDir, [['select reseal_pending from integration_packages where id = $1', ['fixture']]]),
    )
    expect(cleared).toEqual([{ reseal_pending: false }])
  })
})
