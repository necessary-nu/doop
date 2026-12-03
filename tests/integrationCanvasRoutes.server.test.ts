import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Canvas } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * A package's canvas routes that read no frame HTML (spec: .context/specs/integration-packages.md,
 * `htmlFreeCanvasRoutes`): Doop reads a canvas's frames into memory before any other canvas route
 * runs, but not before one the package declared, as for its own such routes. After a restart no
 * frame HTML is in memory, so what a route finds there says whether it was read for it.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')
const OWNER = 'integration-canvas-routes@test.dev'

let server: Server
let packagesDir: string
let owner: Client
let canvas: Canvas

const inMemory = async (route: string): Promise<{ frames: number; inMemory: number }> => {
  const res = await owner.get(`/api/canvases/${canvas.id}/fixture${route}`)
  expect(res.status).toBe(200)
  return res.json()
}
const loadedCanvases = async (): Promise<number> =>
  ((await (await fetch(`${server.base}/healthz/store`)).json()) as { loaded: number }).loaded

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  cpSync(FIXTURE, path.join(packagesDir, 'fixture'), { recursive: true })
  const env = { DOOP_INTEGRATIONS_DIR: packagesDir }
  const first = await startServer(env)
  owner = await new Client(first).signUp(OWNER, 'Owner')
  canvas = await (await owner.post('/api/canvases', { name: 'Routes' })).json()
  for (const name of ['One', 'Two'])
    await owner.post(`/api/canvases/${canvas.id}/frames`, { name, html: `<p>${name}</p>` })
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
  expect(await loadedCanvases()).toBe(0)
  expect(await inMemory('/in-memory')).toEqual({ frames: 2, inMemory: 0 })
  expect(await loadedCanvases()).toBe(0)
})

it('reads the whole canvas before a route it did not declare', async () => {
  expect(await inMemory('/in-memory-loaded')).toEqual({ frames: 2, inMemory: 2 })
  expect(await loadedCanvases()).toBe(1)
})
