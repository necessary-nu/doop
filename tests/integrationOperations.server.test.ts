import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mountPackage } from './integrationFixtures.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * A package's writes outside any request (spec: .context/specs/integration-packages.md, Server API):
 * a worker, a timer or a notice writes with no write boundary of a request around it. `runCanvasWrite`,
 * `ensureElementId` and `ensureElementIds` open an operation of their own there, and `doop.operation`
 * makes several writes one operation, all of it landing or none. The harness's server refuses a store
 * write outside any boundary (DOOP_WRITE_BOUNDARY=throw), as development warns of one.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')

let server: Server
let packagesDir: string
let owner: Client
let canvas: Canvas
let frames: Frame[]

const route = (name: string) => `/api/canvases/${canvas.id}/fixture/${name}`
const outcome = async (key: string) => {
  let answer: Record<string, unknown> | null = null
  await expect
    .poll(async () => {
      answer = await (await owner.get(`${route('outside')}?key=${key}`)).json()
      return answer !== null && !answer.pending
    })
    .toBe(true)
  return answer
}
const names = async () =>
  ((await (await owner.get(`/api/canvases/${canvas.id}`)).json()) as Canvas).frames.map((frame) => frame.name)

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-operations-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir })
  owner = await new Client(server).signUp('integration-operations@test.dev', 'Owner')
  canvas = await (await owner.post('/api/canvases', { name: 'Outside' })).json()
  frames = []
  for (const name of ['One', 'Two'])
    frames.push(await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name, html: `<p>${name}</p>` })).json())
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe("a package's writes outside any request", () => {
  it('land through runCanvasWrite, in an operation of their own', async () => {
    const sent = await owner.post(route('outside-write'), { key: 'write', frameId: frames[0]!.id, name: 'Renamed' })
    expect(sent.status).toBe(202)
    expect(await outcome('write')).toEqual({ ok: true, value: 'Renamed' })
    expect(await names()).toContain('Renamed')
  })

  it('stamp an element id through ensureElementId', async () => {
    const sent = await owner.post(route('outside-stamp'), {
      key: 'stamp',
      frameId: frames[1]!.id,
      selector: 'body > p',
    })
    expect(sent.status).toBe(202)
    expect(await outcome('stamp')).toEqual({ ok: true, value: expect.stringMatching(/^[a-z0-9]{6}$/) })
  })

  it('are one operation in doop.operation: all of them land, or none when it throws', async () => {
    const frameIds = frames.map((frame) => frame.id)
    await owner.post(route('operation'), { key: 'undone', frameIds, name: 'Never', fail: true })
    expect(await outcome('undone')).toEqual({ error: 'the fixture changed its mind' })
    expect(await names()).not.toContain('Never')

    await owner.post(route('operation'), { key: 'landed', frameIds, name: 'Both' })
    expect(await outcome('landed')).toEqual({ ok: true, value: 2 })
    expect(await names()).toEqual(['Both', 'Both'])
  })
})
