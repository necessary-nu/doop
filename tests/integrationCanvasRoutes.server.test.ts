import { mkdtempSync, rmSync } from 'node:fs'
import { mountPackage } from './integrationFixtures.ts'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * A package's canvas routes that read no frame HTML (spec: .context/specs/integration-packages.md,
 * `htmlFreeCanvasRoutes`): Doop reads a canvas's frames into memory before any other canvas route
 * runs, but not before one the package declared, as for its own such routes. After a restart no
 * frame HTML is in memory, so what a route finds there says whether it was read for it. A declared
 * write route can load and hold only the frames it targets via `doop.withFrames` without loading
 * other pages of the canvas.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')
const OWNER = 'integration-canvas-routes@test.dev'

let server: Server
let packagesDir: string
let owner: Client
let canvas: Canvas
let frameOne: Frame
let frameTwo: Frame

const inMemory = async (route: string): Promise<{ frames: number; inMemory: number }> => {
  const res = await owner.get(`/api/canvases/${canvas.id}/fixture${route}`)
  expect(res.status).toBe(200)
  return res.json()
}
const storeStats = async (): Promise<{ loaded: number; pages: number; held: number }> =>
  (await fetch(`${server.base}/healthz/store`)).json()

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  const env = { DOOP_INTEGRATIONS_DIR: packagesDir }
  const first = await startServer(env)
  owner = await new Client(first).signUp(OWNER, 'Owner')
  canvas = await (await owner.post('/api/canvases', { name: 'Routes' })).json()
  const pageOne = canvas.pages![0]!
  const pageTwo = { id: `${canvas.id}:page2`, name: 'Page 2' }
  expect(
    (await owner.put(`/api/canvases/${canvas.id}/pages`, { pages: [pageOne, pageTwo], expectedPages: [pageOne] }))
      .status,
  ).toBe(200)
  frameOne = await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'One', pageId: pageOne.id, html: '<p>One</p>' })
  ).json()
  frameTwo = await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Two', pageId: pageTwo.id, html: '<p>Two</p>' })
  ).json()
  await first.stop({ keepData: true })
  server = await startServer(env, first.dataDir)
  owner = new Client(server)
  expect((await owner.post('/api/auth/sign-in/email', { email: OWNER, password: 'password12345' })).status).toBe(200)
}, 120_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

it('runs a declared route without reading the canvas’s frames', async () => {
  expect(await storeStats()).toMatchObject({ loaded: 0, pages: 0 })
  expect(await inMemory('/in-memory')).toEqual({ frames: 2, inMemory: 0 })
  expect(await storeStats()).toMatchObject({ loaded: 0, pages: 0 })
})

it('loads and holds only the target frame’s page via doop.withFrames on a declared write route', async () => {
  const res = await owner.post(`/api/canvases/${canvas.id}/fixture/scoped-write`, {
    frameId: frameOne.id,
    name: 'One scoped',
    html: '<p>One updated</p>',
  })
  expect(res.status).toBe(200)
  const result = (await res.json()) as {
    beforeHtml: string
    inMemory: string[]
    updatedName: string
    updatedHtml: string
  }
  expect(result.beforeHtml).toContain('<p>One</p>')
  expect(result.inMemory).toEqual([frameOne.id])
  expect(result.inMemory).not.toContain(frameTwo.id)
  expect(result.updatedName).toBe('One scoped')
  expect(result.updatedHtml).toContain('<p>One updated</p>')
  /* page 2 stayed unloaded: only page 1 is in memory, and the hold was released when withFrames settled */
  expect(await inMemory('/in-memory')).toEqual({ frames: 2, inMemory: 1 })
  expect(await storeStats()).toMatchObject({ loaded: 1, pages: 1, held: 0 })
})

it('reads the whole canvas before a route it did not declare', async () => {
  expect(await inMemory('/in-memory-loaded')).toEqual({ frames: 2, inMemory: 2 })
  expect(await storeStats()).toMatchObject({ loaded: 1, pages: 2, held: 0 })
})
