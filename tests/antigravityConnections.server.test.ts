import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import express from 'express'
import type { Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client, startServer, type Server } from './harness.ts'

let server: Server
let agyWorker: HttpServer
let claudeWorker: HttpServer
let admin: Client
let member: Client
let canvasId: string
const agySecret = 'agy-worker-secret-'.repeat(3)
const claudeSecret = 'claude-worker-secret-'.repeat(3)
const catalog = {
  model: 'opaque/model',
  models: [
    { id: 'opaque/model', name: 'Account model' },
    { id: 'opaque/fast', name: 'Fast model' },
  ],
  effort: 'high',
  efforts: [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
  ],
}

interface FakeWorkerControls {
  catalog: typeof catalog
  failDeleteOnce: boolean
  deletedProfiles: string[]
  events: string[]
  holdCatalog?: Promise<void>
  onCatalogEntered?: () => void
  holdDelete?: Promise<void>
  onDeleteEntered?: () => void
  holdCompleteForLoginId?: string
  holdComplete?: Promise<void>
  onCompleteEntered?: () => void
}

let agyControls: FakeWorkerControls
let claudeControls: FakeWorkerControls

function makeFakeWorker(secret: string, authUrl: string) {
  const pending = new Map<string, string>()
  const controls: FakeWorkerControls = {
    catalog,
    failDeleteOnce: false,
    deletedProfiles: [],
    events: [],
  }
  const app = express()
  app.use(express.json())
  app.get('/healthz', (_req, res) =>
    res.json({ ok: true, activeRuns: 0, maxConcurrent: 4, loginPending: pending.size > 0 }),
  )
  app.use((req, res, next) => {
    if (req.headers.authorization !== `Bearer ${secret}`) {
      res.status(401).end()
      return
    }
    next()
  })
  app.get('/profiles/:profileKey/catalog', async (_req, res) => {
    controls.onCatalogEntered?.()
    if (controls.holdCatalog) await controls.holdCatalog
    res.json({ catalog: controls.catalog })
  })
  app.post('/profiles/:profileKey/login/start', (req, res) => {
    controls.events.push(`login-start:${req.params.profileKey}`)
    const id = randomUUID()
    pending.set(req.params.profileKey, id)
    res.json({ loginId: id, authUrl })
  })
  app.post('/profiles/:profileKey/login/complete', async (req, res) => {
    const loginId = String(req.body?.loginId ?? '')
    const heldForThis = controls.holdCompleteForLoginId && controls.holdCompleteForLoginId === loginId
    if (!heldForThis && (loginId !== pending.get(req.params.profileKey) || req.body?.code !== 'valid-auth-code')) {
      res.status(400).json({ error: 'Invalid code' })
      return
    }
    if (heldForThis) {
      controls.onCompleteEntered?.()
      if (controls.holdComplete) await controls.holdComplete
      res.json({ ok: true, catalog: controls.catalog })
      return
    }
    pending.delete(req.params.profileKey)
    res.json({ ok: true, catalog: controls.catalog })
  })
  app.delete('/profiles/:profileKey/login', (req, res) => {
    pending.delete(req.params.profileKey)
    res.json({ ok: true })
  })
  app.delete('/profiles/:profileKey', async (req, res) => {
    if (controls.failDeleteOnce) {
      controls.failDeleteOnce = false
      res.status(503).json({ error: 'temporarily offline' })
      return
    }
    controls.onDeleteEntered?.()
    if (controls.holdDelete) await controls.holdDelete
    pending.delete(req.params.profileKey)
    controls.deletedProfiles.push(req.params.profileKey)
    controls.events.push(`delete:${req.params.profileKey}`)
    res.json({ ok: true })
  })
  return { app, controls }
}

beforeAll(async () => {
  const agy = makeFakeWorker(agySecret, 'https://accounts.google.com/o/oauth2/auth?state=test')
  const claude = makeFakeWorker(claudeSecret, 'https://claude.ai/oauth/authorize?state=test')
  agyControls = agy.controls
  claudeControls = claude.controls
  agyWorker = agy.app.listen(0, '127.0.0.1')
  claudeWorker = claude.app.listen(0, '127.0.0.1')
  await Promise.all([
    new Promise<void>((resolve) => agyWorker.once('listening', resolve)),
    new Promise<void>((resolve) => claudeWorker.once('listening', resolve)),
  ])
  const agyUrl = `http://127.0.0.1:${(agyWorker.address() as AddressInfo).port}`
  const claudeUrl = `http://127.0.0.1:${(claudeWorker.address() as AddressInfo).port}`

  server = await startServer({
    ADMIN_EMAILS: 'acp-admin@example.test',
    ANTHROPIC_API_KEY: '',
    OPENAI_API_KEY: '',
    DATABASE_URL: '',
    SMTP_HOST: '',
    RESIDENT_TASK_LIMIT: '5',
    DOOP_GEMINI_CLOUD_WORKERS: '',
    DOOP_ANTIGRAVITY_WORKER_URL: agyUrl,
    DOOP_ANTIGRAVITY_WORKER_TOKEN: agySecret,
    DOOP_CLAUDE_ACP_WORKER_URL: claudeUrl,
    DOOP_CLAUDE_ACP_WORKER_TOKEN: claudeSecret,
  })
  admin = await new Client(server).signUp('acp-admin@example.test', 'Admin')
  member = await new Client(server).signUp('acp-member@example.test', 'Member')
  canvasId = (await (await member.post('/api/canvases', { name: 'ACP test' })).json()).id
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await Promise.all(
    [agyWorker, claudeWorker].map(
      (worker) =>
        new Promise<void>((resolve) => {
          worker?.closeAllConnections()
          worker?.close(() => resolve())
        }),
    ),
  )
})

it('hides admin ACP routes from non-admins (404) and exposes both runtimes without leaking secrets', async () => {
  expect((await member.get('/api/admin/acp')).status).toBe(404)
  expect((await member.post('/api/admin/acp/antigravity/login/start')).status).toBe(404)
  expect((await member.put('/api/admin/acp/claude-acp', { enabled: true })).status).toBe(404)

  const initial = await admin.get('/api/admin/acp')
  expect(initial.status).toBe(200)
  const views = await initial.json()
  expect(views.antigravity).toMatchObject({ configured: true, online: true, enabled: false, state: 'disconnected' })
  expect(views['claude-acp']).toMatchObject({ configured: true, online: true, enabled: false, state: 'disconnected' })
  expect(JSON.stringify(views)).not.toContain(agySecret)
  expect(JSON.stringify(views)).not.toContain(claudeSecret)
})

it('manages instance-wide Antigravity via /api/admin/acp/antigravity and blocks unsupported imports', async () => {
  const started = await admin.post('/api/admin/acp/antigravity/login/start')
  expect(started.status).toBe(200)
  const { loginId, authUrl } = (await started.json()) as { loginId: string; authUrl: string }
  expect(authUrl).toContain('accounts.google.com')

  expect((await admin.post('/api/admin/acp/antigravity/login/complete', { loginId, code: 'wrong' })).status).toBe(400)

  const restart = await (await admin.post('/api/admin/acp/antigravity/login/start')).json()
  const completed = await admin.post('/api/admin/acp/antigravity/login/complete', {
    loginId: restart.loginId,
    code: 'valid-auth-code',
  })
  expect(completed.status).toBe(200)
  const ready = await completed.json()
  expect(ready).toMatchObject({ configured: true, online: true, enabled: true, state: 'ready', catalog })
  expect(JSON.stringify(ready)).not.toContain(agySecret)

  expect((await admin.put('/api/admin/acp/antigravity', { model: 'unknown' })).status).toBe(409)
  expect((await admin.put('/api/admin/acp/antigravity', { url: 'https://attacker.example' })).status).toBe(400)
  const updated = await admin.put('/api/admin/acp/antigravity', { model: 'opaque/fast', effort: catalog.effort })
  expect(updated.status).toBe(200)
  expect(await updated.json()).toMatchObject({ model: 'opaque/fast', effort: catalog.effort })

  const imported = await member.post(`/api/canvases/${canvasId}/github/missing/import`, { design_system: true })
  expect(imported.status).toBe(409)
  expect((await imported.json()).error).toContain('canvas tasks only')

  const disconnected = await admin.delete('/api/admin/acp/antigravity')
  expect(disconnected.status).toBe(200)
  const after = await disconnected.json()
  expect(after).toMatchObject({ configured: true, online: true, enabled: false, state: 'disconnected' })
  expect(after.catalog).toBeUndefined()
})

it('enforces admin allowedModels, maxEffort, instance default, composer visibility, and server-tier metering', async () => {
  // Connect both Antigravity and Claude Code as instance-wide workers.
  const agyStart = await (await admin.post('/api/admin/acp/antigravity/login/start')).json()
  expect(
    (
      await admin.post('/api/admin/acp/antigravity/login/complete', {
        loginId: agyStart.loginId,
        code: 'valid-auth-code',
      })
    ).status,
  ).toBe(200)
  const claudeStart = await (await admin.post('/api/admin/acp/claude-acp/login/start')).json()
  expect(
    (
      await admin.post('/api/admin/acp/claude-acp/login/complete', {
        loginId: claudeStart.loginId,
        code: 'valid-auth-code',
      })
    ).status,
  ).toBe(200)

  // Restrict Antigravity to only opaque/fast and maxEffort medium; default model & effort clamp automatically.
  // Fire concurrent sparse saves + catalog refresh in parallel to verify serialization never undoes restrictions.
  const [r1, r2, r3] = await Promise.all([
    admin.put('/api/admin/acp/antigravity', { allowedModels: ['opaque/fast'] }),
    admin.put('/api/admin/acp/antigravity', { maxEffort: 'medium' }),
    admin.post('/api/admin/acp/antigravity/refresh'),
  ])
  expect(r1.status).toBe(200)
  expect(r2.status).toBe(200)
  expect(r3.status).toBe(200)
  // A concurrent or subsequent save targeting a blocked model must be rejected and leave allowedModels intact.
  expect((await admin.put('/api/admin/acp/antigravity', { model: 'opaque/model' })).status).toBe(409)
  const restrictedView = await (await admin.get('/api/admin/acp/antigravity')).json()
  expect(restrictedView).toMatchObject({
    allowedModels: ['opaque/fast'],
    maxEffort: 'medium',
    model: 'opaque/fast',
    effort: 'medium',
  })

  // Switch the instance default to Claude Code.
  const switched = await admin.put('/api/admin/acp/default', { runtime: 'claude-acp' })
  expect(switched.status).toBe(200)
  const allViews = await switched.json()
  expect(allViews['claude-acp'].isDefault).toBe(true)
  expect(allViews.antigravity.isDefault).toBe(false)

  // Member sees both enabled instance workers in /api/agent-runners, with Antigravity filtered strictly to admin policy.
  const runners = await (await member.get('/api/agent-runners')).json()
  expect(runners.default).toBe('claude-acp')
  const agyRunner = runners.runners.find((r: { provider: string }) => r.provider === 'antigravity')
  expect(agyRunner).toMatchObject({
    provider: 'antigravity',
    serverTier: true,
    model: 'opaque/fast',
    effort: 'medium',
    models: [{ id: 'opaque/fast', name: 'Fast model' }],
    efforts: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
    ],
  })

  // Even when member connects their own Claude Code (BYO), explicitly picking instance Antigravity still meters under RESIDENT_TASK_LIMIT.
  const memberClaude = await (await member.post('/api/acp/claude-acp/login/start')).json()
  expect(
    (
      await member.post('/api/acp/claude-acp/login/complete', {
        loginId: memberClaude.loginId,
        code: 'valid-auth-code',
      })
    ).status,
  ).toBe(200)
  const before = await (await member.get('/api/agent-allowance')).json()
  expect(before.byoModel).toBe(true)
  const cardRes = await member.post(`/api/canvases/${canvasId}/cards`, {
    title: 'Use instance antigravity',
    agents: ['doop'],
    runner: { provider: 'antigravity', model: 'opaque/fast', effort: 'medium' },
  })
  expect(cardRes.status).toBe(200)
  const card = (await cardRes.json()) as { id: string }
  const afterCard = await (await member.get('/api/agent-allowance')).json()
  expect(afterCard.used).toBe(before.used + 1)

  // Follow-up feedback on an instance-ACP task also inherits the instance runner and meters under RESIDENT_TASK_LIMIT.
  const fbRes = await member.post(`/api/tasks/${card.id}/feedback`, { text: 'Make it warmer' })
  expect(fbRes.status).toBe(200)
  const afterFb = await (await member.get('/api/agent-allowance')).json()
  expect(afterFb.used).toBe(before.used + 2)

  // Refreshing a catalog that drops the allowed model/effort preserves restrictions and stops offering the runtime.
  agyControls.catalog = {
    model: 'opaque/new',
    models: [{ id: 'opaque/new', name: 'New model' }],
    effort: 'high',
    efforts: [{ id: 'high', name: 'High' }],
  }
  const refreshed = await admin.post('/api/admin/acp/antigravity/refresh')
  expect(refreshed.status).toBe(200)
  expect(await refreshed.json()).toMatchObject({
    allowedModels: ['opaque/fast'],
    maxEffort: 'medium',
    state: 'unavailable',
  })
  const runnersAfterDrift = await (await member.get('/api/agent-runners')).json()
  expect(runnersAfterDrift.runners.some((r: { provider: string }) => r.provider === 'antigravity')).toBe(false)
  agyControls.catalog = catalog

  // Clean up both instance and member connections so the following test starts fresh.
  expect((await member.delete('/api/acp/claude-acp')).status).toBe(200)
  expect((await admin.delete('/api/admin/acp/antigravity')).status).toBe(200)
  expect((await admin.delete('/api/admin/acp/claude-acp')).status).toBe(200)
})

it('prevents in-flight refresh from undoing disconnect and retries deferred worker profile deletion', async () => {
  // Connect member's personal claude-acp.
  const start = await (await member.post('/api/acp/claude-acp/login/start')).json()
  expect(
    (await member.post('/api/acp/claude-acp/login/complete', { loginId: start.loginId, code: 'valid-auth-code' }))
      .status,
  ).toBe(200)

  // Start a slow catalog refresh, then disconnect while it is still in flight.
  let entered!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: () => void
  claudeControls.holdCatalog = new Promise<void>((resolve) => {
    release = resolve
  })
  claudeControls.onCatalogEntered = entered
  const refreshPromise = member.post('/api/acp/claude-acp/refresh')
  await enteredPromise

  // Fail the first DELETE on the worker to exercise tombstone persistence + serialized retry.
  let deleteEntered!: () => void
  const deleteEnteredPromise = new Promise<void>((resolve) => {
    deleteEntered = resolve
  })
  let releaseDelete!: () => void
  claudeControls.holdDelete = new Promise<void>((resolve) => {
    releaseDelete = resolve
  })
  claudeControls.onDeleteEntered = deleteEntered
  claudeControls.failDeleteOnce = true
  claudeControls.deletedProfiles.length = 0
  claudeControls.events.length = 0
  expect((await member.delete('/api/acp/claude-acp')).status).toBe(200)
  expect(claudeControls.deletedProfiles).toHaveLength(0)

  // Release the in-flight refresh; it must reject and NOT resurrect the disconnected connection.
  release()
  claudeControls.holdCatalog = undefined
  claudeControls.onCatalogEntered = undefined
  const refreshRes = await refreshPromise
  expect(refreshRes.ok).toBe(false)

  // The pending-delete drain is now paused inside worker DELETE; start a fresh login concurrently
  // and verify per-profile serialization ensures DELETE completes BEFORE login-start runs.
  await deleteEnteredPromise
  const reloginPromise = member.post('/api/acp/claude-acp/login/start')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(claudeControls.events.some((e) => e.startsWith('login-start:'))).toBe(false)
  releaseDelete()
  claudeControls.holdDelete = undefined
  claudeControls.onDeleteEntered = undefined
  const reloginRes = await reloginPromise
  expect(reloginRes.status).toBe(200)
  expect(claudeControls.deletedProfiles.length).toBeGreaterThanOrEqual(1)
  const deleteIdx = claudeControls.events.findIndex((e) => e.startsWith('delete:'))
  const loginIdx = claudeControls.events.findIndex((e) => e.startsWith('login-start:'))
  expect(deleteIdx).toBeGreaterThanOrEqual(0)
  expect(loginIdx).toBeGreaterThan(deleteIdx)
  // Clean up the pending login on the worker.
  expect((await member.delete('/api/acp/claude-acp/login')).status).toBe(200)
  const afterDisconnect = await (await member.get('/api/acp')).json()
  expect(afterDisconnect['claude-acp']).toMatchObject({ enabled: false, state: 'disconnected' })
})

it('rejects a stale login completion without deleting a newer login that replaced it', async () => {
  // Start login #1 and hold its worker /login/complete response on the wire.
  const login1 = await (await member.post('/api/acp/claude-acp/login/start')).json()
  let completeEntered!: () => void
  const completeEnteredPromise = new Promise<void>((resolve) => {
    completeEntered = resolve
  })
  let releaseComplete1!: () => void
  claudeControls.holdCompleteForLoginId = login1.loginId
  claudeControls.holdComplete = new Promise<void>((resolve) => {
    releaseComplete1 = resolve
  })
  claudeControls.onCompleteEntered = completeEntered

  const staleCompletePromise = member.post('/api/acp/claude-acp/login/complete', {
    loginId: login1.loginId,
    code: 'valid-auth-code',
  })
  await completeEnteredPromise

  // Disconnect, then start and complete a brand-new login #2 while login #1 is still in flight.
  expect((await member.delete('/api/acp/claude-acp')).status).toBe(200)
  claudeControls.events.length = 0
  const login2 = await (await member.post('/api/acp/claude-acp/login/start')).json()
  expect(
    (await member.post('/api/acp/claude-acp/login/complete', { loginId: login2.loginId, code: 'valid-auth-code' }))
      .status,
  ).toBe(200)

  // Now release stale login #1's late 200 response: Doop must reject it WITHOUT deleting login #2's profile.
  releaseComplete1()
  claudeControls.holdCompleteForLoginId = undefined
  claudeControls.holdComplete = undefined
  claudeControls.onCompleteEntered = undefined
  const staleRes = await staleCompletePromise
  expect(staleRes.ok).toBe(false)
  expect(claudeControls.events.filter((e) => e.startsWith('delete:'))).toEqual([])
  const views = await (await member.get('/api/acp')).json()
  expect(views['claude-acp']).toMatchObject({ enabled: true, state: 'ready' })

  // Clean up login #2.
  expect((await member.delete('/api/acp/claude-acp')).status).toBe(200)
})

it('lets a regular user connect Claude Code (ACP) in Settings, exposes it in agent-runners and lifts free-task metering', async () => {
  const accounts = await (await member.get('/api/model-account')).json()
  expect(accounts.antigravityEnabled).toBe(true)
  expect(accounts.claudeAcpEnabled).toBe(true)

  const beforeAllowance = await (await member.get('/api/agent-allowance')).json()
  expect(beforeAllowance.byoModel).toBe(false)

  const started = await member.post('/api/acp/claude-acp/login/start')
  expect(started.status).toBe(200)
  const { loginId, authUrl } = (await started.json()) as { loginId: string; authUrl: string }
  expect(authUrl).toContain('claude.ai')

  const completed = await member.post('/api/acp/claude-acp/login/complete', { loginId, code: 'valid-auth-code' })
  expect(completed.status).toBe(200)
  expect(await completed.json()).toMatchObject({ runtime: 'claude-acp', enabled: true, state: 'ready', catalog })

  // Appears in composer runners and lifts the free-task limit like Le Chat.
  const runners = await (await member.get('/api/agent-runners')).json()
  expect(runners.default).toBe('claude-acp')
  expect(runners.runners).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        provider: 'claude-acp',
        name: 'Claude Code',
        online: true,
        model: catalog.model,
      }),
    ]),
  )
  const allowance = await (await member.get('/api/agent-allowance')).json()
  expect(allowance).toMatchObject({ byoModel: true, byoKind: 'claude-acp' })

  // Can be selected as default and disconnected cleanly.
  expect((await member.put('/api/agent-runners/default', { provider: 'claude-acp' })).status).toBe(200)
  expect((await member.delete('/api/acp/claude-acp')).status).toBe(200)
  expect((await (await member.get('/api/agent-allowance')).json()).byoModel).toBe(false)
})
