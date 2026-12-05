import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mountPackage } from './integrationFixtures.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * The Integrations page's status (spec: .context/specs/integration-packages.md, Hooks that fail):
 * each extension's `connectionStatus` is asked at once, each within DOOP_INTEGRATIONS_HOOK_MS, and
 * its answer copied as JSON, so one that never answers or answers what JSON cannot carry costs its
 * own entry and holds up nobody else's.
 */

const STATUS = path.join(import.meta.dirname, 'fixtures', 'integrations', 'status')
const PACKAGES = ['awaits-peer', 'later-peer', 'never-answers', 'unjsonable-status']
const FAILED = { error: 'its connection status could not be read' }

let server: Server
let packagesDir: string
let person: Client

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-status-'))
  for (const name of PACKAGES) mountPackage(path.join(STATUS, name), path.join(packagesDir, name))
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir, DOOP_INTEGRATIONS_HOOK_MS: '1000' })
  person = await new Client(server).signUp('status@test.dev', 'Status')
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe("the extensions' connection statuses", () => {
  it('are asked together, each within the bound, and one that fails is its own error', async () => {
    const res = await person.get('/api/integrations')
    expect(res.status).toBe(200)
    const status = await res.json()
    expect(status['awaits-peer']).toEqual({ connected: true })
    expect(status['later-peer']).toEqual({ connected: false })
    expect(status['never-answers']).toEqual(FAILED)
    expect(status['unjsonable-status']).toEqual(FAILED)
    expect(status.linear).toMatchObject({ connected: false })
  })

  it('says why each failed, once', async () => {
    expect((await person.get('/api/integrations')).status).toBe(200)
    const output = server.output()
    expect(output).toContain(
      '[integrations] never-answers connectionStatus timed out: connectionStatus took longer than 1000 ms',
    )
    expect(output.split('never-answers connectionStatus timed out')).toHaveLength(2)
    expect(output).toContain('[integrations] unjsonable-status connectionStatus failed: TypeError')
  })
})
