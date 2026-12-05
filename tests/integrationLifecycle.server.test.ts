import { mkdtempSync, rmSync } from 'node:fs'
import { mountPackage } from './integrationFixtures.ts'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'
import { sql } from './stoppedDatabase.ts'

/*
 * An integration package in what Doop deletes and seals (spec: .context/specs/integration-packages.md,
 * `ServerExtension` hooks), on a real server and database with the fixture package mounted. The
 * fixture keeps a note per canvas and a sealed secret per person, and logs each hook call in a table
 * of its own: a deleted canvas takes its note (onCanvasDeleted, from persist.deleteCanvas), a deleted
 * account its secret, asked while the account's canvases are still there (onUserDeleted, from
 * purgeUserData), and a secret stored in plaintext is sealed at boot (sealedColumns, in
 * server/secretBackfill.ts). Rows are read, and the plaintext written, with the server stopped.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')

let server: Server
let packagesDir: string
let leaving: Client
let staying: Client
let leavingId = ''
let stayingId = ''
let deletedCanvas = ''
let keptCanvas = ''
let leavingCanvas = ''

const idOf = async (client: Client) => ((await (await client.get('/api/me')).json()) as { id: string }).id
const newCanvas = async (client: Client, name: string) =>
  ((await (await client.post('/api/canvases', { name })).json()) as { id: string }).id

async function keepNote(client: Client, canvasId: string) {
  expect((await client.put(`/api/canvases/${canvasId}/fixture/note`, {})).status).toBe(204)
}

async function keepSecret(client: Client, token: string) {
  expect((await client.put('/api/integrations/fixture/secret', { token })).status).toBe(204)
}

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integration-lifecycle-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir })
  leaving = await new Client(server).signUp('lifecycle-leaving@test.dev', 'Leaving')
  staying = await new Client(server).signUp('lifecycle-staying@test.dev', 'Staying')
  leavingId = await idOf(leaving)
  stayingId = await idOf(staying)
  deletedCanvas = await newCanvas(staying, 'Deleted')
  keptCanvas = await newCanvas(staying, 'Kept')
  leavingCanvas = await newCanvas(leaving, 'Leaves with its owner')
  await keepNote(staying, deletedCanvas)
  await keepNote(staying, keptCanvas)
  await keepNote(leaving, leavingCanvas)
  await keepSecret(leaving, 'leaving-token')
  await keepSecret(staying, 'staying-token')

  expect((await staying.delete(`/api/canvases/${deletedCanvas}`)).status).toBe(200)
  /* the canvas's hook has landed before the account's starts, so the log reads in order */
  await server.settleWrites()
  expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
  await server.settleWrites()
  await server.stop({ keepData: true })
}, 90_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe('deleting', () => {
  it("takes a canvas's fixture note with it, and no other canvas's", () => {
    const [notes] = sql(server.dataDir, [['select canvas_id from fixture__notes']])
    expect(notes).toEqual([{ canvas_id: keptCanvas }])
  })

  it("asks the fixture to forget an account while the account's canvases are there, then deletes them", () => {
    const [calls, secrets] = sql(server.dataDir, [
      ['select hook, subject, canvases from fixture__hook_calls order by seq'],
      ['select user_id from fixture__secrets'],
    ])
    /* the first canvas every account is given goes with the account too, unknown to the fixture */
    const known = new Set([deletedCanvas, leavingCanvas, leavingId])
    expect(calls?.filter((call) => known.has(call.subject as string))).toEqual([
      { hook: 'onCanvasDeleted', subject: deletedCanvas, canvases: null },
      { hook: 'onUserDeleted', subject: leavingId, canvases: [leavingCanvas] },
      { hook: 'onCanvasDeleted', subject: leavingCanvas, canvases: null },
    ])
    expect(secrets).toEqual([{ user_id: stayingId }])
  })
})

describe('an account the fixture cannot forget', () => {
  it('is not deleted, and the person is told which integration stopped it', async () => {
    server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir }, server.dataDir)
    expect((await staying.put('/api/integrations/fixture/keep-account', {})).status).toBe(204)
    const refused = await staying.post('/api/auth/delete-user', { password: 'password12345' })
    expect(refused.status).toBe(503)
    expect(await refused.json()).toMatchObject({
      code: 'INTEGRATION_DELETION_FAILED',
      message:
        'The account was not deleted: the fixture integration could not delete what it keeps for it. Try again later.',
    })
    expect((await staying.get('/api/me')).status).toBe(200)
    await server.stop({ keepData: true })
  }, 60_000)
})

describe("the fixture's sealed column", () => {
  it('is sealed as it is written, and resealed at boot when it holds plaintext', async () => {
    const [written] = sql(server.dataDir, [['select token from fixture__secrets where user_id = $1', [stayingId]]])
    expect(written).toEqual([{ token: expect.stringMatching(/^enc:v1:/) }])

    sql(server.dataDir, [['update fixture__secrets set token = $1 where user_id = $2', ['plain-token', stayingId]]])
    server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir }, server.dataDir)
    await expect
      .poll(async () => (await staying.get('/api/integrations/fixture/secret')).json())
      .toEqual({ stored: expect.stringMatching(/^enc:v1:/), token: 'plain-token' })
  }, 60_000)
})
