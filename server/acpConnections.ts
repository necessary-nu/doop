import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from './db/index.ts'
import { acpConnections, agentDefaults } from './db/schema.ts'
import { ACP_INSTANCE_OWNER, acpHostFor, acpProfileKey, type AcpHost } from './acpHost.ts'
import { acpRuns } from './acpRuns.ts'
import {
  ACP_RUNTIMES,
  ACP_RUNTIME_LABELS,
  acpCatalogSchema,
  isAcpRuntime,
  type AcpCatalog,
  type AcpConnectionView,
  type AcpLoginCompleteResult,
  type AcpLoginStart,
  type AcpRuntimeId,
} from '../shared/acp.ts'

export class AcpRequestError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

const healthSchema = z.object({
  ok: z.boolean(),
  activeRuns: z.number().int().nonnegative().optional(),
  maxConcurrent: z.number().int().positive().optional(),
  pendingLogins: z.array(z.string()).optional(),
})

async function readBoundedJson(response: Response, maxBytes = 100_000): Promise<unknown> {
  if (!response.body) throw new Error('Missing worker response body')
  const reader = response.body.getReader()
  let bytes = 0
  const chunks: Uint8Array[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) throw new Error('Worker response too large')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function probeWorker(host: AcpHost, profileKey: string, timeoutMs = 1500) {
  try {
    const response = await fetch(`${host.url}/healthz`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return { online: false, activeRuns: 0, maxConcurrent: 0, loginPending: false }
    }
    const parsed = healthSchema.safeParse(await readBoundedJson(response, 10_000))
    if (!parsed.success || !parsed.data.ok)
      return { online: false, activeRuns: 0, maxConcurrent: 0, loginPending: false }
    return {
      online: true,
      activeRuns: parsed.data.activeRuns ?? 0,
      maxConcurrent: parsed.data.maxConcurrent ?? 4,
      loginPending: parsed.data.pendingLogins?.includes(profileKey) ?? false,
    }
  } catch {
    return { online: false, activeRuns: 0, maxConcurrent: 0, loginPending: false }
  }
}

const profileEpoch = new Map<string, number>()
const activeLogins = new Map<string, { loginId: string; epoch: number }>()
const profileLocks = new Map<string, Promise<unknown>>()

function profileStateKey(runtime: AcpRuntimeId, ownerId: string): string {
  return `${runtime}:${ownerId}`
}

/** Serialize profile-mutating worker + DB operations (login, cancel, disconnect, pending-delete drain) per profile. */
async function withProfileLock<T>(runtime: AcpRuntimeId, ownerId: string, fn: () => Promise<T>): Promise<T> {
  const key = profileStateKey(runtime, ownerId)
  const previous = profileLocks.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tracked = run.then(
    () => undefined,
    () => undefined,
  )
  profileLocks.set(key, tracked)
  try {
    return await run
  } finally {
    if (profileLocks.get(key) === tracked) profileLocks.delete(key)
  }
}

function currentProfileEpoch(runtime: AcpRuntimeId, ownerId: string): number {
  return profileEpoch.get(profileStateKey(runtime, ownerId)) ?? 0
}

function bumpProfileEpoch(runtime: AcpRuntimeId, ownerId: string): number {
  const key = profileStateKey(runtime, ownerId)
  const next = (profileEpoch.get(key) ?? 0) + 1
  profileEpoch.set(key, next)
  return next
}

async function getAcpConnectionRaw(runtime: AcpRuntimeId, ownerId: string) {
  const [row] = await db
    .select()
    .from(acpConnections)
    .where(and(eq(acpConnections.runtime, runtime), eq(acpConnections.ownerId, ownerId)))
  return row
}

export async function getAcpConnection(runtime: AcpRuntimeId, ownerId: string) {
  const [row] = await db
    .select()
    .from(acpConnections)
    .where(
      and(
        eq(acpConnections.runtime, runtime),
        eq(acpConnections.ownerId, ownerId),
        eq(acpConnections.pendingDelete, false),
      ),
    )
  return row
}

export async function listAcpConnectionsForOwner(ownerId: string) {
  return db
    .select()
    .from(acpConnections)
    .where(and(eq(acpConnections.ownerId, ownerId), eq(acpConnections.pendingDelete, false)))
}

/** Allowed models for an instance connection (`null` = all advertised models; explicit allowlist fails closed if empty). */
function allowedAcpModels(catalog: AcpCatalog, allowedModels: readonly string[] | null | undefined) {
  if (allowedModels == null) return catalog.models
  const allow = new Set(allowedModels)
  return catalog.models.filter((option) => allow.has(option.id))
}

/** Allowed thinking levels up to and including `maxEffort` (`null` = all advertised levels; missing cap fails closed). */
function allowedAcpEfforts(catalog: AcpCatalog, maxEffort: string | null | undefined) {
  if (!maxEffort || !catalog.efforts.length) return catalog.efforts
  const capIndex = catalog.efforts.findIndex((option) => option.id === maxEffort)
  if (capIndex < 0) return []
  return catalog.efforts.slice(0, capIndex + 1)
}

/** Clamp a user's model/effort pick strictly against an instance connection's admin policy. */
export function clampInstanceAcpPick(
  row: {
    catalog: AcpCatalog
    model?: string | null
    effort?: string | null
    allowedModels?: string[] | null
    maxEffort?: string | null
  },
  pick?: { model?: string; effort?: string },
): {
  models: AcpCatalog['models']
  efforts: AcpCatalog['efforts']
  model: string
  effort?: string
  blocked: boolean
} {
  const models = allowedAcpModels(row.catalog, row.allowedModels)
  const efforts = allowedAcpEfforts(row.catalog, row.maxEffort)
  const modelBlocked = row.allowedModels != null && models.length === 0
  const effortBlocked = !!row.maxEffort && row.catalog.efforts.length > 0 && efforts.length === 0
  const blocked = modelBlocked || effortBlocked
  const fallbackModel =
    row.model && models.some((m) => m.id === row.model) ? row.model : (models[0]?.id ?? row.catalog.model)
  const model = pick?.model && models.some((m) => m.id === pick.model) ? pick.model : fallbackModel
  const fallbackEffort =
    row.effort && efforts.some((e) => e.id === row.effort)
      ? row.effort
      : row.catalog.effort && efforts.some((e) => e.id === row.catalog.effort)
        ? row.catalog.effort
        : efforts.at(-1)?.id
  const effort = pick?.effort && efforts.some((e) => e.id === pick.effort) ? pick.effort : fallbackEffort
  return { models, efforts, model, ...(effort ? { effort } : {}), blocked }
}

async function getInstanceAcpDefault(): Promise<AcpRuntimeId | undefined> {
  const [row] = await db.select().from(agentDefaults).where(eq(agentDefaults.userId, ACP_INSTANCE_OWNER))
  return isAcpRuntime(row?.provider) ? row.provider : undefined
}

/** Resolve which enabled instance-wide ACP runtime handles unpicked work, deterministically. */
export async function resolveInstanceAcpDefault(
  enabledRuntimes?: readonly AcpRuntimeId[],
): Promise<AcpRuntimeId | undefined> {
  const enabled = enabledRuntimes
    ? [...enabledRuntimes]
    : (await listAcpConnectionsForOwner(ACP_INSTANCE_OWNER)).flatMap((row) => {
        if (!row.enabled || !isAcpRuntime(row.runtime)) return []
        if (clampInstanceAcpPick(row).blocked) return []
        try {
          return acpHostFor(row.runtime)?.binding === row.hostBinding ? [row.runtime] : []
        } catch {
          return []
        }
      })
  if (!enabled.length) return undefined
  const stored = await getInstanceAcpDefault().catch(() => undefined)
  if (stored && enabled.includes(stored)) return stored
  return ACP_RUNTIMES.find((runtime) => enabled.includes(runtime))
}

export async function setInstanceAcpDefault(runtime: AcpRuntimeId): Promise<void> {
  await withProfileLock(runtime, ACP_INSTANCE_OWNER, async () => {
    const label = ACP_RUNTIME_LABELS[runtime]
    const host = acpHostFor(runtime)
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(acpConnections)
        .where(
          and(
            eq(acpConnections.runtime, runtime),
            eq(acpConnections.ownerId, ACP_INSTANCE_OWNER),
            eq(acpConnections.pendingDelete, false),
          ),
        )
        .for('update')
      if (!host || !row?.enabled || row.hostBinding !== host.binding || clampInstanceAcpPick(row).blocked) {
        throw new Error(`Sign in and enable ${label} first.`)
      }
      const now = Date.now()
      await tx
        .insert(agentDefaults)
        .values({ userId: ACP_INSTANCE_OWNER, provider: runtime, updatedAt: now })
        .onConflictDoUpdate({ target: agentDefaults.userId, set: { provider: runtime, updatedAt: now } })
    })
  })
}

export async function acpView(
  runtime: AcpRuntimeId,
  ownerId: string,
  options?: { probeTimeoutMs?: number; instanceDefault?: AcpRuntimeId },
): Promise<AcpConnectionView> {
  const host = acpHostFor(runtime)
  const row = await getAcpConnection(runtime, ownerId)
  const isInstance = ownerId === ACP_INSTANCE_OWNER
  const policyFields =
    isInstance && row
      ? {
          allowedModels: row.allowedModels ?? null,
          maxEffort: row.maxEffort ?? null,
        }
      : {}
  if (!host) {
    return {
      runtime,
      configured: false,
      online: false,
      activeRuns: 0,
      maxConcurrent: 0,
      enabled: false,
      ...(isInstance ? { isDefault: false } : {}),
      state: 'disconnected',
      loginPending: false,
      ...(row
        ? {
            catalog: row.catalog,
            checkedAt: row.checkedAt,
            model: row.model ?? row.catalog.model,
            ...(row.effort ? { effort: row.effort } : {}),
            ...policyFields,
          }
        : {}),
    }
  }
  const profileKey = acpProfileKey(ownerId)
  const health = await probeWorker(host, profileKey, options?.probeTimeoutMs)
  if (health.online) void drainPendingAcpDeletions(runtime).catch(() => {})
  const bindingMatches = !!row && row.hostBinding === host.binding
  const policyBlocked = isInstance && !!row && clampInstanceAcpPick(row).blocked
  const state: AcpConnectionView['state'] = !row?.enabled
    ? 'disconnected'
    : health.online && bindingMatches && !policyBlocked
      ? 'ready'
      : 'unavailable'
  const resolvedDefault = isInstance
    ? options && 'instanceDefault' in options
      ? options.instanceDefault
      : await resolveInstanceAcpDefault().catch(() => undefined)
    : undefined
  return {
    runtime,
    configured: true,
    online: health.online,
    activeRuns: health.activeRuns,
    maxConcurrent: health.maxConcurrent,
    enabled: row?.enabled ?? false,
    ...(isInstance ? { isDefault: !!row?.enabled && bindingMatches && resolvedDefault === runtime } : {}),
    state,
    loginPending: health.loginPending,
    ...(row
      ? {
          catalog: row.catalog,
          checkedAt: row.checkedAt,
          model: row.model ?? row.catalog.model,
          ...(row.effort ? { effort: row.effort } : {}),
          ...policyFields,
        }
      : {}),
  }
}

export async function acpViewsFor(
  ownerId: string,
  options?: { probeTimeoutMs?: number },
): Promise<Record<AcpRuntimeId, AcpConnectionView>> {
  const instanceDefault =
    ownerId === ACP_INSTANCE_OWNER ? await resolveInstanceAcpDefault().catch(() => undefined) : undefined
  const entries = await Promise.all(
    ACP_RUNTIMES.map(
      async (runtime) => [runtime, await acpView(runtime, ownerId, { ...options, instanceDefault })] as const,
    ),
  )
  return Object.fromEntries(entries) as Record<AcpRuntimeId, AcpConnectionView>
}

async function saveDiscoveredCatalog(
  runtime: AcpRuntimeId,
  ownerId: string,
  host: AcpHost,
  catalog: AcpCatalog,
  updatedBy: string,
  options: { mode: 'login' } | { mode: 'refresh'; expectedGeneration: string | null; expectedProfileEpoch: number },
) {
  const label = ACP_RUNTIME_LABELS[runtime]
  if (!catalog.models.length || acpHostFor(runtime)?.binding !== host.binding)
    throw new Error(`${label} worker configuration changed. Try again.`)

  if (options.mode === 'refresh') {
    if (currentProfileEpoch(runtime, ownerId) !== options.expectedProfileEpoch) {
      throw new Error(`${label} connection changed while refreshing. Try again.`)
    }
    if (options.expectedGeneration !== null) {
      const bindingChanged = await db.transaction(async (tx) => {
        const [previous] = await tx
          .select()
          .from(acpConnections)
          .where(
            and(
              eq(acpConnections.runtime, runtime),
              eq(acpConnections.ownerId, ownerId),
              eq(acpConnections.pendingDelete, false),
            ),
          )
          .for('update')
        if (!previous || previous.generation !== options.expectedGeneration) {
          throw new Error(`${label} connection changed while refreshing. Try again.`)
        }
        // Preserve admin restrictions verbatim even when a refreshed catalog drops models or efforts.
        const allowedModelsList = allowedAcpModels(catalog, previous.allowedModels)
        const allowedEffortsList = allowedAcpEfforts(catalog, previous.maxEffort)
        const chosenModel =
          previous.model && allowedModelsList.some(({ id }) => id === previous.model)
            ? previous.model
            : (allowedModelsList[0]?.id ?? previous.model ?? catalog.model)
        const chosenEffort =
          previous.effort && allowedEffortsList.some(({ id }) => id === previous.effort)
            ? previous.effort
            : catalog.effort && allowedEffortsList.some(({ id }) => id === catalog.effort)
              ? catalog.effort
              : (allowedEffortsList.at(-1)?.id ?? previous.effort ?? null)
        const changed = previous.hostBinding !== host.binding
        const nextGeneration = changed ? randomUUID() : previous.generation
        const updated = await tx
          .update(acpConnections)
          .set({
            generation: nextGeneration,
            hostBinding: host.binding,
            model: chosenModel,
            effort: chosenEffort,
            catalog,
            checkedAt: Date.now(),
            updatedBy,
          })
          .where(
            and(
              eq(acpConnections.runtime, runtime),
              eq(acpConnections.ownerId, ownerId),
              eq(acpConnections.generation, options.expectedGeneration),
              eq(acpConnections.pendingDelete, false),
            ),
          )
          .returning({ generation: acpConnections.generation })
        if (!updated.length) {
          throw new Error(`${label} connection changed while refreshing. Try again.`)
        }
        return changed
      })
      if (bindingChanged) acpRuns.cancelOwner(runtime, ownerId)
      return
    }

    // Pre-authenticated volume adoption (no row existed before refresh started).
    const row = {
      runtime,
      ownerId,
      generation: randomUUID(),
      hostBinding: host.binding,
      enabled: true,
      model: catalog.model,
      effort: catalog.effort ?? catalog.efforts.at(-1)?.id ?? null,
      allowedModels: null,
      maxEffort: null,
      pendingDelete: false,
      catalog,
      checkedAt: Date.now(),
      updatedBy,
    }
    const inserted = await db
      .insert(acpConnections)
      .values(row)
      .onConflictDoNothing({ target: [acpConnections.runtime, acpConnections.ownerId] })
      .returning({ generation: acpConnections.generation })
    if (!inserted.length) {
      throw new Error(`${label} connection changed while refreshing. Try again.`)
    }
    return
  }

  // Login completion: creates or replaces the connection and preserves any saved admin restrictions.
  await db.transaction(async (tx) => {
    const [previous] = await tx
      .select()
      .from(acpConnections)
      .where(
        and(
          eq(acpConnections.runtime, runtime),
          eq(acpConnections.ownerId, ownerId),
          eq(acpConnections.pendingDelete, false),
        ),
      )
      .for('update')
    const nextAllowedModels = previous?.allowedModels ?? null
    const nextMaxEffort = previous?.maxEffort ?? null
    const allowedModelsList = allowedAcpModels(catalog, nextAllowedModels)
    const allowedEffortsList = allowedAcpEfforts(catalog, nextMaxEffort)
    const chosenModel =
      previous?.model && allowedModelsList.some(({ id }) => id === previous.model)
        ? previous.model
        : (allowedModelsList[0]?.id ?? previous?.model ?? catalog.model)
    const chosenEffort =
      previous?.effort && allowedEffortsList.some(({ id }) => id === previous.effort)
        ? previous.effort
        : catalog.effort && allowedEffortsList.some(({ id }) => id === catalog.effort)
          ? catalog.effort
          : (allowedEffortsList.at(-1)?.id ?? previous?.effort ?? null)
    const row = {
      runtime,
      ownerId,
      generation: randomUUID(),
      hostBinding: host.binding,
      enabled: true,
      model: chosenModel,
      effort: chosenEffort,
      allowedModels: nextAllowedModels,
      maxEffort: nextMaxEffort,
      pendingDelete: false,
      catalog,
      checkedAt: Date.now(),
      updatedBy,
    }
    await tx
      .insert(acpConnections)
      .values(row)
      .onConflictDoUpdate({ target: [acpConnections.runtime, acpConnections.ownerId], set: row })
  })
}

export async function startAcpAuth(runtime: AcpRuntimeId, ownerId: string): Promise<AcpLoginStart> {
  return withProfileLock(runtime, ownerId, async () => {
    const host = acpHostFor(runtime)
    const label = ACP_RUNTIME_LABELS[runtime]
    if (!host) throw new Error(`${label} worker is not configured on this server.`)
    const profileKey = acpProfileKey(ownerId)
    const raw = await getAcpConnectionRaw(runtime, ownerId)
    if (raw?.pendingDelete) {
      const cleared = await deleteWorkerProfile(host, profileKey)
      if (!cleared) throw new Error(`Could not clear previous ${label} credentials on the worker. Try again shortly.`)
      await db
        .delete(acpConnections)
        .where(
          and(
            eq(acpConnections.runtime, runtime),
            eq(acpConnections.ownerId, ownerId),
            eq(acpConnections.pendingDelete, true),
            eq(acpConnections.generation, raw.generation),
          ),
        )
    }
    const response = await fetch(`${host.url}/profiles/${profileKey}/login/start`, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${host.token}` },
      signal: AbortSignal.timeout(25_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 429) {
        throw new AcpRequestError(`${label} worker is busy. Try again shortly.`, 429)
      }
      throw new Error(`Could not start ${label} sign-in on the worker.`)
    }
    const parsed = z
      .object({
        loginId: z.uuid(),
        mode: z.enum(['code', 'browser']).default('code'),
        authUrl: z.url().refine((value) => value.startsWith('https://')),
        userCode: z.string().min(1).max(64).optional(),
      })
      .parse(await readBoundedJson(response, 32_000))
    const epoch = bumpProfileEpoch(runtime, ownerId)
    activeLogins.set(profileStateKey(runtime, ownerId), { loginId: parsed.loginId, epoch })
    return {
      loginId: parsed.loginId,
      mode: parsed.mode,
      authUrl: parsed.authUrl,
      ...(parsed.userCode ? { userCode: parsed.userCode } : {}),
    }
  })
}

export async function completeAcpAuth(
  runtime: AcpRuntimeId,
  ownerId: string,
  loginId: string,
  code: string | undefined,
  updatedBy: string,
): Promise<AcpLoginCompleteResult> {
  const host = acpHostFor(runtime)
  const label = ACP_RUNTIME_LABELS[runtime]
  if (!host) throw new Error(`${label} worker is not configured on this server.`)
  const key = profileStateKey(runtime, ownerId)
  const tracked = activeLogins.get(key)
  if (tracked && tracked.loginId !== loginId) {
    throw new Error(`${label} sign-in was superseded. Start sign-in again.`)
  }
  const expectedEpoch = tracked?.epoch ?? currentProfileEpoch(runtime, ownerId)
  const profileKey = acpProfileKey(ownerId)
  const response = await fetch(`${host.url}/profiles/${profileKey}/login/complete`, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${host.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(code ? { loginId, code } : { loginId }),
    signal: AbortSignal.timeout(65_000),
  })
  if (response.status === 202) {
    await response.body?.cancel()
    return { pending: true }
  }
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 429) {
      throw new AcpRequestError(`${label} worker is busy. Try again shortly.`, 429)
    }
    throw new Error(
      code
        ? `Could not complete ${label} sign-in. Check the code and try again.`
        : `Could not complete ${label} sign-in. Try starting sign-in again.`,
    )
  }
  const parsed = z.object({ ok: z.literal(true), catalog: acpCatalogSchema }).parse(await readBoundedJson(response))
  await withProfileLock(runtime, ownerId, async () => {
    const currentLogin = activeLogins.get(key)
    const epochMatches = currentProfileEpoch(runtime, ownerId) === expectedEpoch
    const loginMatches = !currentLogin || currentLogin.loginId === loginId
    if (!epochMatches || !loginMatches) {
      // A disconnect, cancel, or newer login happened while this completion was in flight.
      // Never delete a newer login or an already-saved newer connection; only clean up
      // if no newer login is active and no live connection row exists (disconnected state).
      const existing = await getAcpConnectionRaw(runtime, ownerId)
      const hasNewerOwner = !!currentLogin || (!!existing && !existing.pendingDelete)
      if (!hasNewerOwner) {
        const deleted = await deleteWorkerProfile(host, profileKey)
        if (!deleted && !existing) {
          await db
            .insert(acpConnections)
            .values({
              runtime,
              ownerId,
              enabled: false,
              generation: randomUUID(),
              hostBinding: host.binding,
              model: null,
              effort: null,
              allowedModels: null,
              maxEffort: null,
              pendingDelete: true,
              catalog: { model: '', models: [], efforts: [] },
              checkedAt: Date.now(),
              updatedBy: null,
            })
            .onConflictDoNothing({ target: [acpConnections.runtime, acpConnections.ownerId] })
        }
      }
      throw new Error(`${label} sign-in was cancelled. Start sign-in again.`)
    }
    if (currentLogin?.loginId === loginId) activeLogins.delete(key)
    await saveDiscoveredCatalog(runtime, ownerId, host, parsed.catalog, updatedBy, { mode: 'login' })
  })
  return acpView(runtime, ownerId)
}

export async function cancelAcpAuth(runtime: AcpRuntimeId, ownerId: string): Promise<void> {
  await withProfileLock(runtime, ownerId, async () => {
    bumpProfileEpoch(runtime, ownerId)
    activeLogins.delete(profileStateKey(runtime, ownerId))
    const host = acpHostFor(runtime)
    if (!host) return
    const profileKey = acpProfileKey(ownerId)
    await fetch(`${host.url}/profiles/${profileKey}/login`, {
      method: 'DELETE',
      redirect: 'error',
      headers: { Authorization: `Bearer ${host.token}` },
      signal: AbortSignal.timeout(5000),
    })
      .then((response) => response.body?.cancel())
      .catch(() => {})
  })
}

export async function refreshAcpCatalog(
  runtime: AcpRuntimeId,
  ownerId: string,
  updatedBy: string,
): Promise<AcpConnectionView> {
  const host = acpHostFor(runtime)
  const label = ACP_RUNTIME_LABELS[runtime]
  if (!host) throw new Error(`${label} worker is not configured on this server.`)
  const before = await getAcpConnectionRaw(runtime, ownerId)
  if (before?.pendingDelete) throw new Error(`${label} is disconnecting. Try again shortly.`)
  if (!before && ownerId !== ACP_INSTANCE_OWNER) throw new Error(`Sign in to ${label} first.`)
  const expectedEpoch = currentProfileEpoch(runtime, ownerId)
  const profileKey = acpProfileKey(ownerId)
  const response = await fetch(`${host.url}/profiles/${profileKey}/catalog`, {
    redirect: 'error',
    headers: { Authorization: `Bearer ${host.token}` },
    signal: AbortSignal.timeout(35_000),
  })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 429) {
      throw new AcpRequestError(`${label} worker is busy. Try again shortly.`, 429)
    }
    throw new Error(`${label} worker is not signed in or is unreachable.`)
  }
  const parsed = z.object({ catalog: acpCatalogSchema }).parse(await readBoundedJson(response))
  await withProfileLock(runtime, ownerId, async () => {
    await saveDiscoveredCatalog(runtime, ownerId, host, parsed.catalog, updatedBy, {
      mode: 'refresh',
      expectedGeneration: before?.generation ?? null,
      expectedProfileEpoch: expectedEpoch,
    })
  })
  return acpView(runtime, ownerId)
}

export const acpConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    model: z.string().min(1).max(120).optional(),
    effort: z.string().min(1).max(120).nullable().optional(),
    allowedModels: z.array(z.string().min(1).max(120)).min(1).max(100).nullable().optional(),
    maxEffort: z.string().min(1).max(120).nullable().optional(),
  })
  .strict()

export async function saveAcpConfig(
  runtime: AcpRuntimeId,
  ownerId: string,
  patch: z.infer<typeof acpConfigSchema>,
  updatedBy: string,
): Promise<AcpConnectionView> {
  await withProfileLock(runtime, ownerId, async () => {
    const label = ACP_RUNTIME_LABELS[runtime]
    const host = acpHostFor(runtime)
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(acpConnections)
        .where(
          and(
            eq(acpConnections.runtime, runtime),
            eq(acpConnections.ownerId, ownerId),
            eq(acpConnections.pendingDelete, false),
          ),
        )
        .for('update')
      if (!row) throw new Error(`Sign in to ${label} first.`)
      if (patch.enabled && host?.binding !== row.hostBinding)
        throw new Error(`${label} worker configuration changed. Refresh the connection first.`)

      let nextAllowedModels = row.allowedModels ?? null
      if (patch.allowedModels !== undefined) {
        if (patch.allowedModels === null) {
          nextAllowedModels = null
        } else {
          const unique = [...new Set(patch.allowedModels)]
          if (!unique.length || unique.some((id) => !row.catalog.models.some((m) => m.id === id)))
            throw new Error('Model unavailable. Refresh the connection.')
          nextAllowedModels = unique.length === row.catalog.models.length ? null : unique
        }
      }
      const modelsPool = allowedAcpModels(row.catalog, nextAllowedModels)

      let nextMaxEffort = row.maxEffort ?? null
      if (patch.maxEffort !== undefined) {
        if (patch.maxEffort === null) {
          nextMaxEffort = null
        } else {
          if (!row.catalog.efforts.some((e) => e.id === patch.maxEffort))
            throw new Error('Thinking level unavailable. Refresh the connection.')
          const last = row.catalog.efforts.at(-1)?.id
          nextMaxEffort = patch.maxEffort === last ? null : patch.maxEffort
        }
      }
      const effortsPool = allowedAcpEfforts(row.catalog, nextMaxEffort)

      if (patch.model && !modelsPool.some(({ id }) => id === patch.model))
        throw new Error('Model unavailable. Refresh the connection.')
      if (patch.effort && !effortsPool.some(({ id }) => id === patch.effort))
        throw new Error('Thinking level unavailable. Refresh the connection.')

      const effectiveModel =
        patch.model ??
        (row.model && modelsPool.some((m) => m.id === row.model) ? row.model : (modelsPool[0]?.id ?? row.catalog.model))
      const effectiveEffort =
        patch.effort !== undefined
          ? patch.effort
          : row.effort && effortsPool.some((e) => e.id === row.effort)
            ? row.effort
            : (effortsPool.at(-1)?.id ?? null)

      const next = {
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        model: effectiveModel,
        effort: effectiveEffort,
        ...(ownerId === ACP_INSTANCE_OWNER && patch.allowedModels !== undefined
          ? { allowedModels: nextAllowedModels }
          : {}),
        ...(ownerId === ACP_INSTANCE_OWNER && patch.maxEffort !== undefined ? { maxEffort: nextMaxEffort } : {}),
        updatedBy,
        ...(patch.enabled !== undefined ? { generation: randomUUID() } : {}),
      }
      const saved = await tx
        .update(acpConnections)
        .set(next)
        .where(
          and(
            eq(acpConnections.runtime, runtime),
            eq(acpConnections.ownerId, ownerId),
            eq(acpConnections.generation, row.generation),
            eq(acpConnections.pendingDelete, false),
          ),
        )
        .returning({ generation: acpConnections.generation })
      if (!saved.length) throw new Error(`${label} settings changed concurrently. Refresh and try again.`)
    })
    if (patch.enabled === false) acpRuns.cancelOwner(runtime, ownerId)
  })
  return acpView(runtime, ownerId)
}

async function deleteWorkerProfile(host: AcpHost, profileKey: string): Promise<boolean> {
  try {
    const response = await fetch(`${host.url}/profiles/${profileKey}`, {
      method: 'DELETE',
      redirect: 'error',
      headers: { Authorization: `Bearer ${host.token}` },
      signal: AbortSignal.timeout(5000),
    })
    await response.body?.cancel()
    return response.ok || response.status === 404
  } catch {
    return false
  }
}

export async function disconnectAcp(runtime: AcpRuntimeId, ownerId: string): Promise<AcpConnectionView> {
  await withProfileLock(runtime, ownerId, async () => {
    bumpProfileEpoch(runtime, ownerId)
    activeLogins.delete(profileStateKey(runtime, ownerId))
    acpRuns.cancelOwner(runtime, ownerId)
    await db.delete(agentDefaults).where(and(eq(agentDefaults.userId, ownerId), eq(agentDefaults.provider, runtime)))

    // Revoke access immediately in Postgres and persist a tombstone until the worker confirms
    // profile deletion (so an offline worker never leaves credentials stranded without retry,
    // even if a login wrote credentials before a connection row was saved).
    const tombstoneGen = randomUUID()
    const existing = await getAcpConnectionRaw(runtime, ownerId)
    if (existing) {
      await db
        .update(acpConnections)
        .set({
          enabled: false,
          generation: tombstoneGen,
          pendingDelete: true,
          checkedAt: Date.now(),
        })
        .where(and(eq(acpConnections.runtime, runtime), eq(acpConnections.ownerId, ownerId)))
    }

    const host = acpHostFor(runtime)
    const deleted = !host || (await deleteWorkerProfile(host, acpProfileKey(ownerId)))
    if (deleted) {
      if (existing) {
        await db
          .delete(acpConnections)
          .where(
            and(
              eq(acpConnections.runtime, runtime),
              eq(acpConnections.ownerId, ownerId),
              eq(acpConnections.pendingDelete, true),
              eq(acpConnections.generation, tombstoneGen),
            ),
          )
      }
    } else if (!existing && host) {
      await db
        .insert(acpConnections)
        .values({
          runtime,
          ownerId,
          enabled: false,
          generation: tombstoneGen,
          hostBinding: host.binding,
          model: null,
          effort: null,
          allowedModels: null,
          maxEffort: null,
          pendingDelete: true,
          catalog: { model: '', models: [], efforts: [] },
          checkedAt: Date.now(),
          updatedBy: null,
        })
        .onConflictDoNothing({ target: [acpConnections.runtime, acpConnections.ownerId] })
    }
  })
  return acpView(runtime, ownerId)
}

/** Retry any deferred worker profile deletions once workers come back online, serialized per profile. */
async function drainPendingAcpDeletions(runtime?: AcpRuntimeId): Promise<number> {
  const rows = await db
    .select()
    .from(acpConnections)
    .where(
      runtime
        ? and(eq(acpConnections.pendingDelete, true), eq(acpConnections.runtime, runtime))
        : eq(acpConnections.pendingDelete, true),
    )
  let drained = 0
  for (const row of rows) {
    if (!isAcpRuntime(row.runtime)) continue
    const runtimeId = row.runtime
    const didDrain = await withProfileLock(runtimeId, row.ownerId, async () => {
      // Re-verify the tombstone inside the per-profile lock before calling DELETE on the worker,
      // so a concurrent startAcpAuth cannot have its new credentials deleted by a stale cleanup.
      const current = await getAcpConnectionRaw(runtimeId, row.ownerId)
      if (!current?.pendingDelete || current.generation !== row.generation) return false
      let host: AcpHost | undefined
      try {
        host = acpHostFor(runtimeId)
      } catch {
        return false
      }
      const confirmed = !host || (await deleteWorkerProfile(host, acpProfileKey(row.ownerId)))
      if (!confirmed) return false
      const removed = await db
        .delete(acpConnections)
        .where(
          and(
            eq(acpConnections.runtime, runtimeId),
            eq(acpConnections.ownerId, row.ownerId),
            eq(acpConnections.pendingDelete, true),
            eq(acpConnections.generation, row.generation),
          ),
        )
        .returning({ runtime: acpConnections.runtime })
      return removed.length > 0
    })
    if (didDrain) drained += 1
  }
  return drained
}

/** Periodic background retry for pending ACP profile deletions (safe across worker outages). */
export function startAcpCleanupRetry(intervalMs = 60_000): () => void {
  const timer = setInterval(() => {
    void drainPendingAcpDeletions().catch(() => {})
  }, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}

export async function disconnectAllUserAcp(userId: string): Promise<void> {
  acpRuns.cancelUser(userId)
  for (const runtime of ACP_RUNTIMES) {
    await disconnectAcp(runtime, userId).catch(() => {})
  }
}

export async function acpAuthorized(
  runtime: AcpRuntimeId,
  ownerId: string,
  generation: string,
  binding: string,
): Promise<boolean> {
  const row = await getAcpConnection(runtime, ownerId)
  return (
    !!row?.enabled &&
    row.generation === generation &&
    row.hostBinding === binding &&
    acpHostFor(runtime)?.binding === binding
  )
}
