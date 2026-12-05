import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { mountPackage } from './integrationFixtures.ts'
import { COMPOSES_HEADER, COMPOSES_INTEGRATIONS_HEADER } from '../shared/frameCompose.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * A package hears of a frame write only once the frame's row is in the database (spec:
 * .context/specs/integration-packages.md, Notices). The room hears of a write at its commit, and the
 * row is written on a 400 ms debounce; `onFrameWritten` waits for the row, so a crash in between
 * leaves the package no row naming a version of the frame the database does not have. The fixture
 * package keeps a row per frame version it hears of on a canvas named "Durable…".
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')

let server: Server
let packagesDir: string
let owner: Client

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir })
  owner = await new Client(server).signUp('integration-durable-notices@test.dev', 'Owner')
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

it('tells a package of a frame write once its row is stored, so a crash in between leaves no row ahead of it', async () => {
  const canvas = (await (await owner.post('/api/canvases', { name: 'Durable notices' })).json()) as Canvas
  const frame = (await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Home', html: '<p>home</p>' })
  ).json()) as Frame
  /** the frame versions the package kept rows about */
  const kept = async (): Promise<number[]> =>
    (await owner.get(`/api/canvases/${canvas.id}/fixture/frame-writes?frameId=${frame.id}`)).json()
  /** the frame as its row has it, read after a reboot */
  const stored = async (): Promise<Frame> => {
    const res = await owner.req(`/api/canvases/${canvas.id}`, {
      headers: { [COMPOSES_HEADER]: '1', [COMPOSES_INTEGRATIONS_HEADER]: 'fixture' },
    })
    return ((await res.json()) as Canvas).frames.find((f) => f.id === frame.id)!
  }
  await vi.waitFor(async () => expect(await kept()).toEqual([frame.updatedAt]))

  /* the room hears of the rename now; its row is written once the debounce runs out */
  const renamed = (await (await owner.patch(`/api/frames/${frame.id}`, { name: 'Renamed' })).json()) as Frame
  expect(renamed.updatedAt).toBeGreaterThan(frame.updatedAt)
  /* long enough for a notice told at the commit to have written its row, short of the debounce */
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(await kept()).toEqual([frame.updatedAt])

  await server.crash()
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir }, server.dataDir)
  /* the rename was lost with the crash, and the package holds nothing of it */
  expect((await stored()).updatedAt).toBe(frame.updatedAt)
  expect(await kept()).toEqual([frame.updatedAt])

  /* a write the server lives through reaches the package once its row is stored */
  const again = (await (await owner.patch(`/api/frames/${frame.id}`, { name: 'Again' })).json()) as Frame
  await vi.waitFor(async () => expect(await kept()).toEqual([frame.updatedAt, again.updatedAt]))
  expect((await stored()).updatedAt).toBe(again.updatedAt)
}, 90_000)
