import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import express from 'express'
import { z } from 'zod'
import {
  acpEventSchema,
  acpJobSchema,
  acpProfileKeySchema,
  type AcpCatalog,
  type AcpEvent,
  type AcpJob,
  type AcpRuntimeId,
} from '../shared/acp.ts'
import { httpOrigin } from '../shared/httpOrigin.ts'
import { matchesSecret } from './secret.ts'
import { discoverAcp, runAcp, startAcpLogin, type AcpLoginSession, type AcpRuntimeConfig } from './acpAgent.ts'

type Runner = (
  job: AcpJob,
  origin: string,
  signal: AbortSignal,
  emit: (event: AcpEvent) => void,
  runtime: AcpRuntimeConfig,
) => Promise<void>

const completeLoginSchema = z
  .object({
    loginId: z.uuid(),
    code: z.string().min(1).max(4096).optional(),
  })
  .strict()

/** Recursively remove a profile directory, loosening read-only permissions (e.g. Vibe plugin caches) if needed. */
async function removeProfileDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true })
  } catch {
    const makeWritable = async (target: string) => {
      await chmod(target, 0o700).catch(() => {})
      const entries = await readdir(target, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        const child = join(target, entry.name)
        if (entry.isDirectory()) await makeWritable(child)
        else await chmod(child, 0o600).catch(() => {})
      }
    }
    await makeWritable(dir)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Resolve a validated profileKey to its isolated home directory under baseHome/profiles/. */
async function ensureProfileHome(baseHome: string, profileKey: string): Promise<string> {
  const safeKey = acpProfileKeySchema.parse(profileKey)
  if (!baseHome) throw new Error('ACP worker requires a base HOME directory.')
  const home = join(baseHome, 'profiles', safeKey)
  await mkdir(home, { recursive: true, mode: 0o700 })
  return home
}

/** Isolated ACP worker supporting instance-wide and per-user isolated profile directories. */
export function createAcpWorker(options: {
  runtimeId?: AcpRuntimeId
  token: string
  origin: string
  baseHome?: string
  runtime: AcpRuntimeConfig
  maxConcurrent?: number
  maxPendingLogins?: number
  loginTimeoutMs?: number
  verifyProfile?: (profileHome: string) => Promise<void>
  runner?: Runner
  discover?: (profileKey: string, signal: AbortSignal) => Promise<AcpCatalog>
  startLogin?: (profileKey: string) => Promise<AcpLoginSession>
}) {
  if (options.token.length < 32) throw new Error('ACP worker needs a secret of at least 32 characters.')
  const runtimeId = options.runtimeId ?? options.runtime.runtimeId ?? 'antigravity'
  const origin = httpOrigin(options.origin)
  const maxConcurrent = Math.max(1, Math.min(16, Math.trunc(options.maxConcurrent ?? 4)))
  const maxPendingLogins = Math.max(
    1,
    Math.min(32, Math.trunc(options.maxPendingLogins ?? Math.max(4, maxConcurrent * 2))),
  )
  const loginTimeoutMs = Math.max(1000, Math.trunc(options.loginTimeoutMs ?? 6 * 60_000))
  const baseHome = options.baseHome ?? options.runtime.env.HOME ?? ''

  const runtimeFor = async (profileKey: string): Promise<AcpRuntimeConfig> => {
    const profileHome = baseHome ? await ensureProfileHome(baseHome, profileKey) : ''
    if (profileHome && options.verifyProfile) await options.verifyProfile(profileHome)
    return {
      ...options.runtime,
      runtimeId,
      env: { ...options.runtime.env, ...(profileHome ? { HOME: profileHome } : {}) },
    }
  }

  const runner: Runner = options.runner ?? runAcp
  const discover =
    options.discover ??
    (async (profileKey: string, signal: AbortSignal) => {
      const scoped = await runtimeFor(profileKey)
      return discoverAcp(scoped, signal)
    })
  const startLogin =
    options.startLogin ??
    (async (profileKey: string) => {
      const scoped = await runtimeFor(profileKey)
      return startAcpLogin(scoped)
    })

  const app = express()
  const activeRuns = new Map<string, { profileKey: string; controller: AbortController }>()
  const activeDiscovers = new Map<
    string,
    { promise: Promise<AcpCatalog>; controller: AbortController; waiters: number }
  >()
  let activeLoginDiscovers = 0
  const activeSubprocesses = () => activeRuns.size + activeDiscovers.size + activeLoginDiscovers
  const pendingLoginReservations = new Set<string>()
  const pendingLogins = new Map<
    string,
    {
      id: string
      session: AcpLoginSession
      authenticated: boolean
      completingAuth: boolean
      discoverController?: AbortController
      completing?: Promise<AcpCatalog>
      timer: ReturnType<typeof setTimeout>
    }
  >()
  const clearPendingLogin = (
    profileKey: string,
    entry?: {
      discoverController?: AbortController
      session: AcpLoginSession
      timer: ReturnType<typeof setTimeout>
    },
  ) => {
    const target = entry ?? pendingLogins.get(profileKey)
    if (!target) return
    clearTimeout(target.timer)
    if (pendingLogins.get(profileKey) === target) pendingLogins.delete(profileKey)
  }
  const profileLocks = new Map<string, Promise<unknown>>()
  const withWorkerProfileLock = async <T>(profileKey: string, fn: () => Promise<T>): Promise<T> => {
    const previous = profileLocks.get(profileKey) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(fn)
    const tracked = run.then(
      () => undefined,
      () => undefined,
    )
    profileLocks.set(profileKey, tracked)
    try {
      return await run
    } finally {
      if (profileLocks.get(profileKey) === tracked) profileLocks.delete(profileKey)
    }
  }
  let stopping = false

  app.get('/healthz', (_req, res) =>
    res.json({
      ok: !stopping,
      runtime: runtimeId,
      activeRuns: activeRuns.size,
      maxConcurrent,
      pendingLogins: [...pendingLogins.keys()],
    }),
  )

  app.use((req, res, next) => {
    if (!matchesSecret(req.headers.authorization?.replace(/^Bearer /, '') ?? '', options.token)) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    if (stopping) {
      res.status(503).json({ error: 'Worker stopping' })
      return
    }
    next()
  })
  app.use(express.json({ limit: '2mb' }))

  function parseProfileParam(raw: string | undefined): string | undefined {
    const parsed = acpProfileKeySchema.safeParse(raw)
    return parsed.success ? parsed.data : undefined
  }

  app.get('/profiles/:profileKey/catalog', async (req, res) => {
    const profileKey = parseProfileParam(req.params.profileKey)
    if (!profileKey) {
      res.status(400).json({ error: 'Invalid profile' })
      return
    }
    let entry = activeDiscovers.get(profileKey)
    if (entry) {
      entry.waiters += 1
    } else {
      if (activeSubprocesses() >= maxConcurrent) {
        res.status(429).json({ error: 'Worker busy. Try again shortly.' })
        return
      }
      const controller = new AbortController()
      const nextEntry = {
        controller,
        waiters: 1,
        promise: Promise.resolve() as unknown as Promise<AcpCatalog>,
      }
      nextEntry.promise = discover(profileKey, controller.signal).finally(() => {
        if (activeDiscovers.get(profileKey) === nextEntry) activeDiscovers.delete(profileKey)
      })
      activeDiscovers.set(profileKey, nextEntry)
      entry = nextEntry
    }
    let detached = false
    const onClose = () => {
      if (detached || res.writableEnded) return
      detached = true
      entry.waiters -= 1
      if (entry.waiters <= 0) entry.controller.abort()
    }
    res.on('close', onClose)
    try {
      const catalog = await entry.promise
      res.off('close', onClose)
      if (!res.destroyed) res.json({ catalog })
    } catch (error) {
      res.off('close', onClose)
      console.error(
        `[acp-worker] catalog probe failed runtime=${runtimeId} error=${error instanceof Error ? error.name : 'unknown'}`,
      )
      if (!res.destroyed) res.status(503).json({ error: 'Session unavailable. Check sign-in.' })
    }
  })

  app.post('/profiles/:profileKey/login/start', async (req, res) => {
    const profileKey = parseProfileParam(req.params.profileKey)
    if (!profileKey) {
      res.status(400).json({ error: 'Invalid profile' })
      return
    }
    let reservedByMe = false
    if (!pendingLogins.has(profileKey) && !pendingLoginReservations.has(profileKey)) {
      if (pendingLogins.size + pendingLoginReservations.size >= maxPendingLogins) {
        res.status(429).json({ error: 'Too many sign-ins in progress on this worker. Try again shortly.' })
        return
      }
      pendingLoginReservations.add(profileKey)
      reservedByMe = true
    }
    try {
      const started = await withWorkerProfileLock(profileKey, async () => {
        const existing = pendingLogins.get(profileKey)
        if (!existing && !reservedByMe && pendingLogins.size + pendingLoginReservations.size >= maxPendingLogins) {
          return { busy: true as const }
        }
        if (existing) {
          existing.discoverController?.abort()
          existing.session.cancel()
          clearPendingLogin(profileKey, existing)
        }
        const session = await startLogin(profileKey)
        const id = randomUUID()
        const timer = setTimeout(() => {
          const current = pendingLogins.get(profileKey)
          if (current?.id !== id) return
          current.discoverController?.abort()
          current.session.cancel()
          pendingLogins.delete(profileKey)
        }, loginTimeoutMs)
        timer.unref()
        pendingLogins.set(profileKey, { id, session, authenticated: false, completingAuth: false, timer })
        if (reservedByMe) {
          pendingLoginReservations.delete(profileKey)
          reservedByMe = false
        }
        return {
          busy: false as const,
          payload: {
            loginId: id,
            mode: session.mode,
            authUrl: session.authUrl,
            ...(session.userCode ? { userCode: session.userCode } : {}),
          },
        }
      })
      if (started.busy) {
        res.status(429).json({ error: 'Too many sign-ins in progress on this worker. Try again shortly.' })
        return
      }
      res.json(started.payload)
    } catch (error) {
      console.error(
        `[acp-worker] login start failed runtime=${runtimeId} error=${error instanceof Error ? error.name : 'unknown'}`,
      )
      res.status(503).json({ error: 'Could not start sign-in on the worker.' })
    } finally {
      if (reservedByMe) pendingLoginReservations.delete(profileKey)
    }
  })

  app.post('/profiles/:profileKey/login/complete', async (req, res) => {
    const profileKey = parseProfileParam(req.params.profileKey)
    if (!profileKey) {
      res.status(400).json({ error: 'Invalid profile' })
      return
    }
    const parsed = completeLoginSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sign-in confirmation.' })
      return
    }
    const current = pendingLogins.get(profileKey)
    if (!current || current.id !== parsed.data.loginId) {
      res.status(409).json({ error: 'No matching sign-in in progress. Start sign-in again.' })
      return
    }
    if (current.completing || current.completingAuth) {
      res.status(202).json({ ok: false, pending: true })
      return
    }
    try {
      if (!current.authenticated) {
        current.completingAuth = true
        let status: 'done' | 'pending'
        try {
          status = await current.session.complete(parsed.data.code)
        } finally {
          current.completingAuth = false
        }
        if (status === 'pending') {
          if (!res.destroyed) res.status(202).json({ ok: false, pending: true })
          return
        }
        current.authenticated = true
      }
      if (pendingLogins.get(profileKey) !== current) {
        if (!res.destroyed) res.status(409).json({ error: 'Sign-in was superseded or cancelled. Start sign-in again.' })
        return
      }
      if (activeSubprocesses() >= maxConcurrent) {
        if (!res.destroyed) {
          if (current.session.mode === 'browser') res.status(202).json({ ok: false, pending: true })
          else res.status(429).json({ error: 'Worker busy. Try again shortly.' })
        }
        return
      }
      const discoverController = new AbortController()
      current.discoverController = discoverController
      activeLoginDiscovers += 1
      const probe = discover(profileKey, discoverController.signal).finally(() => {
        activeLoginDiscovers -= 1
      })
      current.completing = probe
      const catalog = await probe
      if (pendingLogins.get(profileKey) !== current) {
        if (!res.destroyed) res.status(409).json({ error: 'Sign-in was superseded or cancelled. Start sign-in again.' })
        return
      }
      clearPendingLogin(profileKey, current)
      if (!res.destroyed) res.json({ ok: true, catalog })
    } catch (error) {
      clearPendingLogin(profileKey, current)
      console.error(
        `[acp-worker] login complete failed runtime=${runtimeId} error=${error instanceof Error ? error.name : 'unknown'}`,
      )
      if (!res.destroyed) res.status(400).json({ error: 'Could not complete sign-in. Check the code and try again.' })
    }
  })

  app.delete('/profiles/:profileKey/login', (req, res) => {
    const profileKey = parseProfileParam(req.params.profileKey)
    if (!profileKey) {
      res.status(400).json({ error: 'Invalid profile' })
      return
    }
    const existing = pendingLogins.get(profileKey)
    if (existing) {
      existing.discoverController?.abort()
      existing.session.cancel()
      clearPendingLogin(profileKey, existing)
    }
    res.json({ ok: true })
  })

  app.delete('/profiles/:profileKey', async (req, res) => {
    const profileKey = parseProfileParam(req.params.profileKey)
    if (!profileKey) {
      res.status(400).json({ error: 'Invalid profile' })
      return
    }
    await withWorkerProfileLock(profileKey, async () => {
      const existing = pendingLogins.get(profileKey)
      if (existing) {
        existing.discoverController?.abort()
        existing.session.cancel()
        clearPendingLogin(profileKey, existing)
        if (existing.completing) await existing.completing.catch(() => {})
      }
      const activeDiscover = activeDiscovers.get(profileKey)
      if (activeDiscover) {
        activeDiscover.controller.abort()
        await activeDiscover.promise.catch(() => {})
      }
      for (const active of activeRuns.values()) {
        if (active.profileKey === profileKey) active.controller.abort()
      }
      if (baseHome) {
        await removeProfileDir(join(baseHome, 'profiles', profileKey))
      }
    })
    res.json({ ok: true })
  })

  app.post('/runs', (req, res) => {
    const parsed = acpJobSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid run' })
      return
    }
    const job = parsed.data
    if (activeSubprocesses() >= maxConcurrent || activeRuns.has(job.id)) {
      res.status(409).json({ error: 'Worker busy' })
      return
    }
    const controller = new AbortController()
    activeRuns.set(job.id, { profileKey: job.profileKey, controller })
    let terminal = false
    let sequence = 0
    let bytes = 0
    const cancel = () => controller.abort()
    res.on('close', cancel)
    res
      .status(200)
      .set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
      .flushHeaders()
    const write = (line: string) => {
      if (res.destroyed || res.writableLength + Buffer.byteLength(line) > 1_000_000) {
        controller.abort()
        res.destroy()
        return
      }
      res.write(line)
    }
    const emit = (event: AcpEvent) => {
      acpEventSchema.parse(event)
      if (terminal || event.runId !== job.id || event.sequence !== sequence + 1)
        throw new Error('Invalid worker stream')
      sequence = event.sequence
      terminal = event.payload.kind === 'result'
      const line = JSON.stringify(event) + '\n'
      bytes += Buffer.byteLength(line)
      if (bytes > 4_000_000) {
        controller.abort()
        res.destroy()
      } else write(line)
    }
    const heartbeat = setInterval(() => {
      write('\n')
    }, 10_000)
    void runtimeFor(job.profileKey)
      .then((scoped) => (controller.signal.aborted ? undefined : runner(job, origin, controller.signal, emit, scoped)))
      .catch((error) => {
        console.error(
          `[acp-worker] run failed runtime=${runtimeId} runId=${job.id} error=${error instanceof Error ? error.name : 'unknown'}`,
        )
      })
      .finally(() => {
        clearInterval(heartbeat)
        if (!terminal && !res.destroyed) {
          try {
            emit({
              version: 1,
              runId: job.id,
              sequence: sequence + 1,
              payload: {
                kind: 'result',
                success: false,
                fromDoop: true,
                text: 'ACP worker failed. Check the connection before retrying.',
              },
            })
          } catch (error) {
            console.error(
              `[acp-worker] terminal event failed runtime=${runtimeId} runId=${job.id} error=${error instanceof Error ? error.name : 'unknown'}`,
            )
            res.destroy()
          }
        }
        res.off('close', cancel)
        if (!res.destroyed) res.end()
        activeRuns.delete(job.id)
      })
  })
  return {
    app,
    stop: () => {
      stopping = true
      for (const [profileKey, pending] of pendingLogins) {
        pending.discoverController?.abort()
        pending.session.cancel()
        clearPendingLogin(profileKey, pending)
      }
      for (const active of activeDiscovers.values()) active.controller.abort()
      activeDiscovers.clear()
      for (const active of activeRuns.values()) active.controller.abort()
    },
  }
}
