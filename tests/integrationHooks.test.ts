import { afterEach, describe, expect, it, vi } from 'vitest'
import { awaitedHook, guardedHook, HookTimeoutError, withinHookBound } from '../server/integrationHooks.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* Calling an integration's hooks (spec: integration packages, Hooks that fail): never waited on
   longer than DOOP_INTEGRATIONS_HOOK_MS, and one that fails is logged once and costs only its own
   contribution. */

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  unstubAllEnvs()
})

describe('withinHookBound', () => {
  it('answers what the hook answers, a value or a promise, and passes its failure on', async () => {
    expect(await withinHookBound('now', 'initData')).toBe('now')
    expect(await withinHookBound(Promise.resolve({ later: true }), 'initData')).toEqual({ later: true })
    await expect(withinHookBound(Promise.reject(new Error('broken')), 'initData')).rejects.toThrow('broken')
  })

  it('refuses a hook that runs past the bound, naming it', async () => {
    stubEnv('DOOP_INTEGRATIONS_HOOK_MS', '50')
    vi.useFakeTimers()
    const waited = withinHookBound(new Promise(() => {}), "server.js's default export")
    const refused = expect(waited).rejects.toThrow(
      new HookTimeoutError("server.js's default export took longer than 50 ms"),
    )
    await vi.advanceTimersByTimeAsync(50)
    await refused
  })
})

describe('guardedHook and awaitedHook', () => {
  it('answer what the hook answers', async () => {
    expect(guardedHook('planning', 'canvasRouter', () => 'router')).toBe('router')
    expect(await awaitedHook('planning', 'connectionStatus', async () => ({ connected: true }), 'failed')).toEqual({
      connected: true,
    })
  })

  it('answer the fallback for a hook that throws or rejects, said once per integration and hook', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fails = () => {
      throw new Error('broken')
    }
    expect(guardedHook('thrower', 'webhookRouter', fails)).toBeUndefined()
    expect(guardedHook('thrower', 'webhookRouter', fails)).toBeUndefined()
    expect(await awaitedHook('thrower', 'startWorker', fails)).toBeUndefined()
    expect(await awaitedHook('rejecter', 'connectionStatus', () => Promise.reject(new Error('gone')), 'failed')).toBe(
      'failed',
    )
    expect(await awaitedHook('rejecter', 'connectionStatus', () => Promise.reject(new Error('gone')), 'failed')).toBe(
      'failed',
    )
    expect(said.mock.calls.map(([line]) => line)).toEqual([
      '[integrations] thrower webhookRouter failed:',
      '[integrations] thrower startWorker failed:',
      '[integrations] rejecter connectionStatus failed:',
    ])
  })
})
