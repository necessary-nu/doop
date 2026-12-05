import { afterEach, describe, expect, it, vi } from 'vitest'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpWorker } from '../server/acpWorker.ts'
import type { AcpEvent, AcpJob } from '../shared/acp.ts'

const token = 'worker-secret-'.repeat(4)
const userProfile = `user_${'a'.repeat(64)}`
const makeJob = (id = '1b088126-e936-4339-8c2a-e0593b629865', profileKey = 'instance'): AcpJob => ({
  id,
  generation: '1b088126-e936-4339-8c2a-e0593b629866',
  profileKey,
  token: 'a'.repeat(64),
  prompt: 'Make a card',
  system: 'Doop context',
  maxTurns: 4,
  toolNames: ['read_canvas'],
})
const servers: Server[] = []
const tempDirs: string[] = []
async function makeOptions() {
  const baseHome = await mkdtemp(join(tmpdir(), 'doop-acp-worker-test-'))
  tempDirs.push(baseHome)
  return {
    token,
    origin: 'https://doop.example',
    baseHome,
    runtime: { runtimeId: 'antigravity' as const, command: 'unused', env: {} },
  }
}
const event = (runId: string, sequence: number, payload: AcpEvent['payload']): AcpEvent => ({
  version: 1,
  runId,
  sequence,
  payload,
})
async function listen(worker: ReturnType<typeof createAcpWorker>) {
  const server = worker.app.listen(0, '127.0.0.1')
  servers.push(server)
  await new Promise<void>((resolve) => server.once('listening', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    ),
  )
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
function post(origin: string, body: unknown = makeJob(), secret = token, signal?: AbortSignal) {
  return fetch(`${origin}/runs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
}
describe('hosted ACP worker', () => {
  it('delivers a bounded large result even when a write exceeds the socket high-water mark', async () => {
    const text = 'x'.repeat(100_000)
    const job = makeJob()
    const worker = createAcpWorker({
      ...(await makeOptions()),
      runner: async (incoming, _origin, _signal, emit) => {
        emit(event(incoming.id, 1, { kind: 'result', success: true, text }))
      },
    })
    const response = await post(await listen(worker), { ...job, toolNames: ['fixture-note'] })
    expect(JSON.parse(await response.text()).payload.text).toBe(text)
  })

  it('authenticates, isolates profile homes, runs concurrently up to maxConcurrent, and rejects overflow with 409', async () => {
    const resolvers = new Map<string, () => void>()
    const homes = new Map<string, string | undefined>()
    const opts = await makeOptions()
    const worker = createAcpWorker({
      ...opts,
      maxConcurrent: 2,
      runner: async (incoming, _origin, _signal, emit, runtime) => {
        homes.set(incoming.id, runtime.env.HOME)
        emit(event(incoming.id, 1, { kind: 'text', text: 'Working' }))
        await new Promise<void>((resolve) => {
          resolvers.set(incoming.id, resolve)
        })
        emit(event(incoming.id, 2, { kind: 'result', success: true, text: 'Done' }))
      },
    })
    const origin = await listen(worker)
    const job1 = makeJob('1b088126-e936-4339-8c2a-e0593b629861', 'instance')
    const job2 = makeJob('1b088126-e936-4339-8c2a-e0593b629862', userProfile)
    const job3 = makeJob('1b088126-e936-4339-8c2a-e0593b629863', 'instance')
    expect((await post(origin, job1, 'wrong')).status).toBe(401)
    expect((await post(origin, { ...job1, origin: 'https://attacker.example' })).status).toBe(400)
    expect((await post(origin, { ...job1, profileKey: '../escape' })).status).toBe(400)

    const r1 = await post(origin, job1)
    const reader1 = r1.body!.getReader()
    expect(new TextDecoder().decode((await reader1.read()).value)).toContain('Working')

    const r2 = await post(origin, job2)
    const reader2 = r2.body!.getReader()
    expect(new TextDecoder().decode((await reader2.read()).value)).toContain('Working')

    expect(homes.get(job1.id)).toBe(join(opts.baseHome, 'profiles', 'instance'))
    expect(homes.get(job2.id)).toBe(join(opts.baseHome, 'profiles', userProfile))

    expect((await post(origin, job3)).status).toBe(409)

    const health = await (await fetch(`${origin}/healthz`)).json()
    expect(health).toMatchObject({ ok: true, activeRuns: 2, maxConcurrent: 2 })

    resolvers.get(job1.id)!()
    resolvers.get(job2.id)!()
    expect(new TextDecoder().decode((await reader1.read()).value)).toContain('Done')
    expect(new TextDecoder().decode((await reader2.read()).value)).toContain('Done')
    reader1.releaseLock()
    reader2.releaseLock()
  })

  it('supports per-profile interactive login start, completion, cancellation, and profile deletion', async () => {
    const complete = vi.fn(async (code?: string) => {
      if (code !== 'good-code') throw new Error('bad code')
      return 'done' as const
    })
    const cancel = vi.fn()
    const catalog = {
      model: 'opaque/model',
      models: [{ id: 'opaque/model', name: 'Model A' }],
      efforts: [{ id: 'high', name: 'High' }],
    }
    const opts = await makeOptions()
    const worker = createAcpWorker({
      ...opts,
      discover: async () => catalog,
      startLogin: async () => ({
        mode: 'code',
        authUrl: 'https://accounts.google.com/o/oauth2/auth?state=test',
        complete,
        cancel,
      }),
    })
    const origin = await listen(worker)
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

    expect((await fetch(`${origin}/profiles/bad-key/catalog`, { headers })).status).toBe(400)

    const start = await fetch(`${origin}/profiles/${userProfile}/login/start`, { method: 'POST', headers })
    expect(start.status).toBe(200)
    const { loginId, authUrl } = (await start.json()) as { loginId: string; authUrl: string }
    expect(authUrl).toContain('accounts.google.com')

    const del = await fetch(`${origin}/profiles/${userProfile}/login`, { method: 'DELETE', headers })
    expect(del.status).toBe(200)
    expect(cancel).toHaveBeenCalledOnce()

    const restart = await fetch(`${origin}/profiles/${userProfile}/login/start`, { method: 'POST', headers })
    const second = (await restart.json()) as { loginId: string }
    const done = await fetch(`${origin}/profiles/${userProfile}/login/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ loginId: second.loginId, code: 'good-code' }),
    })
    expect(done.status).toBe(200)
    expect(await done.json()).toEqual({ ok: true, catalog })
    expect(complete).toHaveBeenCalledWith('good-code')
    expect(
      (
        await fetch(`${origin}/profiles/${userProfile}/login/complete`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ loginId, code: 'good-code' }),
        })
      ).status,
    ).toBe(409)

    const profileDir = join(opts.baseHome, 'profiles', userProfile)
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'cred.json'), '{}')
    const purge = await fetch(`${origin}/profiles/${userProfile}`, { method: 'DELETE', headers })
    expect(purge.status).toBe(200)
    await expect(access(profileDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('returns 202 pending instead of 409 when a second poll arrives while post-login discovery is in flight', async () => {
    let discoverStarted!: () => void
    const entered = new Promise<void>((resolve) => {
      discoverStarted = resolve
    })
    let releaseDiscover!: () => void
    const held = new Promise<void>((resolve) => {
      releaseDiscover = resolve
    })
    const catalog = { model: 'm-1', models: [{ id: 'm-1', name: 'M1' }], efforts: [] }
    const worker = createAcpWorker({
      ...(await makeOptions()),
      startLogin: async () => ({
        mode: 'browser',
        authUrl: 'https://mistral.example/auth',
        complete: async () => 'done',
        cancel: () => {},
      }),
      discover: async () => {
        discoverStarted()
        await held
        return catalog
      },
    })
    const origin = await listen(worker)
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const started = await (await fetch(`${origin}/profiles/instance/login/start`, { method: 'POST', headers })).json()

    const first = fetch(`${origin}/profiles/instance/login/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ loginId: started.loginId }),
    })
    await entered
    const overlapping = await fetch(`${origin}/profiles/instance/login/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ loginId: started.loginId }),
    })
    expect(overlapping.status).toBe(202)
    expect(await overlapping.json()).toEqual({ ok: false, pending: true })

    releaseDiscover()
    const firstRes = await first
    expect(firstRes.status).toBe(200)
    expect(await firstRes.json()).toEqual({ ok: true, catalog })
  })

  it('rejects login/complete with 409 when superseded by a newer login/start during discovery', async () => {
    let discoverStarted!: () => void
    const entered = new Promise<void>((resolve) => {
      discoverStarted = resolve
    })
    let releaseDiscover!: () => void
    const held = new Promise<void>((resolve) => {
      releaseDiscover = resolve
    })
    const catalog = { model: 'm-1', models: [{ id: 'm-1', name: 'M1' }], efforts: [] }
    const worker = createAcpWorker({
      ...(await makeOptions()),
      startLogin: async () => ({
        mode: 'browser',
        authUrl: 'https://mistral.example/auth',
        complete: async () => 'done',
        cancel: () => {},
      }),
      discover: async () => {
        discoverStarted()
        await held
        return catalog
      },
    })
    const origin = await listen(worker)
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const firstLogin = await (
      await fetch(`${origin}/profiles/instance/login/start`, { method: 'POST', headers })
    ).json()

    const firstComplete = fetch(`${origin}/profiles/instance/login/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ loginId: firstLogin.loginId }),
    })
    await entered

    // Start a brand-new login while the first login's discovery is still running.
    const secondLogin = await (
      await fetch(`${origin}/profiles/instance/login/start`, { method: 'POST', headers })
    ).json()
    expect(secondLogin.loginId).not.toBe(firstLogin.loginId)

    releaseDiscover()
    const staleRes = await firstComplete
    expect(staleRes.status).toBe(409)
  })

  it('deduplicates concurrent catalog probes per profile and enforces shared concurrency + pending login caps', async () => {
    let discoverCalls = 0
    let releaseProfileA!: () => void
    let enteredProfileA!: () => void
    const startedProfileA = new Promise<void>((resolve) => {
      enteredProfileA = resolve
    })
    const heldProfileA = new Promise<void>((resolve) => {
      releaseProfileA = resolve
    })
    const catalog = { model: 'm-1', models: [{ id: 'm-1', name: 'M1' }], efforts: [] }
    const userB = `user_${'b'.repeat(64)}`
    const userC = `user_${'c'.repeat(64)}`
    const worker = createAcpWorker({
      ...(await makeOptions()),
      maxConcurrent: 1,
      maxPendingLogins: 2,
      discover: async (profileKey) => {
        discoverCalls += 1
        if (profileKey === userProfile) {
          enteredProfileA()
          await heldProfileA
        }
        return catalog
      },
      startLogin: async () => ({
        mode: 'code',
        authUrl: 'https://accounts.google.com/o/oauth2/auth?state=cap',
        complete: async () => 'done',
        cancel: () => {},
      }),
    })
    const origin = await listen(worker)
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

    // Two parallel catalog probes for the SAME profile share one discover() invocation.
    const probe1 = fetch(`${origin}/profiles/${userProfile}/catalog`, { headers })
    await startedProfileA
    const probe2 = fetch(`${origin}/profiles/${userProfile}/catalog`, { headers })

    // A distinct profile's catalog probe and a new run are rejected while the 1 slot is held.
    const overflowCatalog = await fetch(`${origin}/profiles/${userB}/catalog`, { headers })
    expect(overflowCatalog.status).toBe(429)
    const overflowRun = await post(origin, makeJob('1b088126-e936-4339-8c2a-e0593b629870', userB))
    expect(overflowRun.status).toBe(409)

    releaseProfileA()
    const [res1, res2] = await Promise.all([probe1, probe2])
    expect(res1.status).toBe(200)
    expect(res2.status).toBe(200)
    expect(await res1.json()).toEqual({ catalog })
    expect(await res2.json()).toEqual({ catalog })
    expect(discoverCalls).toBe(1)

    // Pending logins across distinct profiles cap at maxPendingLogins (2), while restarting
    // an already-pending profile is still allowed.
    expect((await fetch(`${origin}/profiles/${userProfile}/login/start`, { method: 'POST', headers })).status).toBe(200)
    expect((await fetch(`${origin}/profiles/${userB}/login/start`, { method: 'POST', headers })).status).toBe(200)
    expect((await fetch(`${origin}/profiles/${userC}/login/start`, { method: 'POST', headers })).status).toBe(429)
    expect((await fetch(`${origin}/profiles/${userProfile}/login/start`, { method: 'POST', headers })).status).toBe(200)
  })

  it.each(['disconnect', 'shutdown'])('cancels on %s and keeps worker liveness distinct from login', async (mode) => {
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    let cancelled!: () => void
    const stopped = new Promise<void>((resolve) => {
      cancelled = resolve
    })
    const worker = createAcpWorker({
      ...(await makeOptions()),
      discover: async () => {
        throw new Error('private login diagnostic')
      },
      runner: async (_job, _origin, signal) => {
        started()
        if (signal.aborted) {
          cancelled()
          return
        }
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            'abort',
            () => {
              cancelled()
              resolve()
            },
            { once: true },
          ),
        )
      },
    })
    const origin = await listen(worker)
    expect((await fetch(`${origin}/healthz`)).status).toBe(200)
    expect((await fetch(`${origin}/profiles/instance/catalog`)).status).toBe(401)
    const catalog = await fetch(`${origin}/profiles/instance/catalog`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(catalog.status).toBe(503)
    expect(await catalog.text()).not.toContain('private login diagnostic')
    const controller = new AbortController()
    const response = await post(origin, makeJob(), token, controller.signal)
    await entered
    if (mode === 'disconnect') controller.abort()
    else worker.stop()
    await stopped
    await response.body?.cancel().catch(() => {})
  })
})
