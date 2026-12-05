import { env } from './env.ts'
import { detached } from './journal.ts'

/**
 * Calling an integration's code (spec: .context/specs/integration-packages.md, Hooks that fail). A
 * package is trusted, but its mistakes are its own: what Doop waits on a package for is bounded, so
 * one that hangs cannot hold boot, a room's opening, a page load or what the integration is told
 * next, and a hook that throws costs only what it would have given (its routes, its worker, its
 * connection status), not the server or the Integrations page. The built-ins' hooks are called the
 * same way.
 */

/** A hook that ran past DOOP_INTEGRATIONS_HOOK_MS. */
export class HookTimeoutError extends Error {}

/** `answer`, or a HookTimeoutError naming `label` once DOOP_INTEGRATIONS_HOOK_MS pass first. Every
 *  package hook Doop waits on goes through it: the factory and its import at boot, `loadPages` and
 *  `evictPages` as pages load and go, `initData` as a room opens, each notice (`queueNotice`). The
 *  hook itself is not stopped; what it answers late is dropped. */
export async function withinHookBound<T>(answer: T | PromiseLike<T>, label: string): Promise<T> {
  return withinBound(answer, label, env.DOOP_INTEGRATIONS_HOOK_MS)
}

/** `answer`, or a HookTimeoutError naming `label` once `ms` pass first: `withinHookBound` for a hook with a
 *  bound of its own (an automation step's action, DOOP_INTEGRATIONS_ACTION_MS). */
export async function withinBound<T>(answer: T | PromiseLike<T>, label: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HookTimeoutError(`${label} took longer than ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([answer, late])
  } finally {
    clearTimeout(timer)
  }
}

/* a hook that failed is said once per integration, not on every request that calls it */
const failed = new Set<string>()

/** Log that integration `id`'s `hook` failed or ran past its bound, the first time it does. */
export function hookFailed(id: string, hook: string, error: unknown): void {
  const said = `${id} ${hook}`
  if (failed.has(said)) return
  failed.add(said)
  if (error instanceof HookTimeoutError) console.error(`[integrations] ${id} ${hook} timed out: ${error.message}`)
  else console.error(`[integrations] ${id} ${hook} failed:`, error)
}

/** What a router hook (`webhookRouter`, `connectRouter`, `canvasRouter`) answers when it is a router, a function
 *  as Express's routers are, or undefined: it threw, or answered something Express cannot mount (a promise, from
 *  a hook written async; an object; nothing), which would throw as the server is put together. Logged once. */
export function routerHook<T>(id: string, hook: string, call: () => T): T | undefined {
  let router: T
  try {
    router = call()
  } catch (error) {
    hookFailed(id, hook, error)
    return undefined
  }
  if (typeof router === 'function') return router
  hookFailed(id, hook, new TypeError(`it answered ${whatItIs(router)}, not a router`))
  return undefined
}

function whatItIs(value: unknown): string {
  if (value === undefined || value === null) return 'nothing'
  if (typeof (value as { then?: unknown }).then === 'function') return 'a promise'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

/** What a hook that may answer a promise resolves to, or `fallback` when it throws or rejects, which is
 *  logged: the server goes on without what that hook would have given it. Called at once, as the hook
 *  would be. */
export async function awaitedHook<T, F = undefined>(
  id: string,
  hook: string,
  call: () => T | PromiseLike<T>,
  fallback?: F,
): Promise<T | F> {
  try {
    return await call()
  } catch (error) {
    hookFailed(id, hook, error)
    return fallback as F
  }
}

/* Notices: what an integration is told once it has happened (a frame copied, a frame written, a
   canvas deleted). Per integration, the last notice queued, which the next one waits for. */
const lastNotice = new Map<string, Promise<void>>()
let noticesQueued = 0

/** Tell integration `id` something through `hook`, once every notice queued for it before has run:
 *  each is awaited, up to DOOP_INTEGRATIONS_HOOK_MS, before the next to that integration is called,
 *  so it hears of a copy, then of the copy written, with what it did about the first done.
 *  Integrations do not wait on each other. A notice that throws, rejects or runs past the bound is
 *  logged, once per integration and hook, and the next one goes on: one cut off keeps running,
 *  unwaited. Called outside any write boundary, since the commit it follows is over (a checkpoint
 *  leaves its request open). `stored`: what the notice is about landing in the database (a frame's
 *  row, a deletion), which it waits for, unbounded, before it is called, and the notices after it
 *  with it, so a package never hears of a state a crash could take back. Settles, never rejects,
 *  once this notice has run or been cut off. */
export function queueNotice(
  id: string,
  hook: string,
  call: () => unknown,
  stored: Promise<unknown> = Promise.resolve(),
): Promise<void> {
  const run = async () => {
    try {
      try {
        await stored
      } catch {
        /* the core DB write or deletion did not land (e.g. failed permanently at shutdown):
           skip calling the package rather than blaming it or acting on unpersisted state */
        return
      }
      await withinHookBound(call(), hook)
    } catch (error) {
      hookFailed(id, hook, error)
    } finally {
      noticesQueued -= 1
    }
  }
  noticesQueued += 1
  const notice = detached(() => (lastNotice.get(id) ?? Promise.resolve()).then(run))
  lastNotice.set(id, notice)
  void notice.then(() => lastNotice.get(id) === notice && lastNotice.delete(id))
  return notice
}

/** Settles once every notice queued so far has run or been cut off, and every one they queued. */
export async function noticesSettled(): Promise<void> {
  while (lastNotice.size) await Promise.all(lastNotice.values())
}

/** How many notices are queued or running. */
export function noticesWaiting(): number {
  return noticesQueued
}
