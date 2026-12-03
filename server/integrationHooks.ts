import { env } from './env.ts'

/**
 * Calling an integration's code (spec: .context/specs/integration-packages.md, Hooks that fail). A
 * package is trusted, but its mistakes are its own: what Doop waits on a package for is bounded, so
 * one that hangs cannot hold boot, a room's opening or a page load, and a hook that throws costs
 * only what it would have given (its routes, its worker, its connection status), not the server or
 * the Integrations page. The built-ins' hooks are called the same way.
 */

/** A hook that ran past DOOP_INTEGRATIONS_HOOK_MS. */
export class HookTimeoutError extends Error {}

/** `answer`, or a HookTimeoutError naming `label` once DOOP_INTEGRATIONS_HOOK_MS pass first. Every
 *  package hook Doop waits on goes through it: the factory and its import at boot, `loadPages` and
 *  `evictPages` as pages load and go, `initData` as a room opens. The hook itself is not stopped;
 *  what it answers late is dropped. */
export async function withinHookBound<T>(answer: T | PromiseLike<T>, label: string): Promise<T> {
  const ms = env.DOOP_INTEGRATIONS_HOOK_MS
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

/** Log that integration `id`'s `hook` failed, the first time it does. */
function hookFailed(id: string, hook: string, error: unknown): void {
  const said = `${id} ${hook}`
  if (failed.has(said)) return
  failed.add(said)
  console.error(`[integrations] ${id} ${hook} failed:`, error)
}

/** What integration `id`'s `hook` answers, or undefined when it throws, which is logged: the server
 *  goes on without what that hook would have given it (a router not mounted). */
export function guardedHook<T>(id: string, hook: string, call: () => T): T | undefined {
  try {
    return call()
  } catch (error) {
    hookFailed(id, hook, error)
    return undefined
  }
}

/** `guardedHook` for a hook that may answer a promise: what it resolves to, or `fallback` when it
 *  throws or rejects, which is logged. Called at once, as the hook would be. */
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
