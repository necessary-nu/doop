import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  awaitedHook,
  HookTimeoutError,
  noticesSettled,
  noticesWaiting,
  queueNotice,
  routerHook,
  withinHookBound,
} from '../server/integrationHooks.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* Calling an integration's hooks (spec: integration packages, Hooks that fail): never waited on
   longer than DOOP_INTEGRATIONS_HOOK_MS, and one that fails is logged once and costs only its own
   contribution. What an integration is told after the fact reaches it in order, one notice at a
   time. */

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

describe('routerHook and awaitedHook', () => {
  it('answer what the hook answers', async () => {
    const router = () => {}
    expect(routerHook('planning', 'canvasRouter', () => router)).toBe(router)
    expect(await awaitedHook('planning', 'connectionStatus', async () => ({ connected: true }), 'failed')).toEqual({
      connected: true,
    })
  })

  it('answer the fallback for a hook that throws or rejects, said once per integration and hook', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fails = () => {
      throw new Error('broken')
    }
    expect(routerHook('thrower', 'webhookRouter', fails)).toBeUndefined()
    expect(routerHook('thrower', 'webhookRouter', fails)).toBeUndefined()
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

  it('answers nothing for a router hook that answers what is not a router, said once', () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(routerHook('promising', 'connectRouter', () => Promise.resolve(() => {}))).toBeUndefined()
    expect(routerHook('promising', 'connectRouter', () => Promise.resolve(() => {}))).toBeUndefined()
    expect(routerHook('empty', 'canvasRouter', () => undefined)).toBeUndefined()
    expect(said.mock.calls.map(([line, error]) => `${String(line)} ${String(error)}`)).toEqual([
      '[integrations] promising connectRouter failed: TypeError: it answered a promise, not a router',
      '[integrations] empty canvasRouter failed: TypeError: it answered nothing, not a router',
    ])
  })
})

/** Every promise callback queued so far, and those they queue, run. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

describe('queueNotice', () => {
  it("runs an integration's notices one at a time, each awaited, and another integration's beside them", async () => {
    const heard: string[] = []
    let copied = () => {}
    const copying = new Promise<void>((resolve) => (copied = resolve))
    void queueNotice('slow', 'onFramesCopied', async () => {
      heard.push('slow copying')
      await copying
      heard.push('slow copied')
    })
    void queueNotice('slow', 'onFrameWritten', () => heard.push('slow written'))
    void queueNotice('quick', 'onFramesCopied', () => heard.push('quick copied'))
    void queueNotice('quick', 'onFrameWritten', () => heard.push('quick written'))
    await settle()
    expect(heard).toEqual(['slow copying', 'quick copied', 'quick written'])
    expect(noticesWaiting()).toBe(2)

    copied()
    await noticesSettled()
    expect(heard).toEqual(['slow copying', 'quick copied', 'quick written', 'slow copied', 'slow written'])
    expect(noticesWaiting()).toBe(0)
  })

  it('cuts off a notice past the bound and one that fails, says so once per integration and hook, and goes on', async () => {
    stubEnv('DOOP_INTEGRATIONS_HOOK_MS', '50')
    vi.useFakeTimers()
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const heard: string[] = []
    const fails = () => {
      throw new Error('broken')
    }
    void queueNotice('stalled', 'onFrameWritten', () => new Promise(() => {}))
    void queueNotice('stalled', 'onFrameWritten', () => new Promise(() => {}))
    const deleted = queueNotice('stalled', 'onCanvasDeleted', () => heard.push('stalled deleted'))
    void queueNotice('failing', 'onFramesCopied', fails)
    void queueNotice('failing', 'onFramesCopied', () => Promise.reject(new Error('gone')))
    const written = queueNotice('failing', 'onFrameWritten', () => heard.push('failing written'))

    await written
    expect(heard).toEqual(['failing written'])
    await vi.advanceTimersByTimeAsync(50)
    expect(heard).toEqual(['failing written'])
    await vi.advanceTimersByTimeAsync(50)
    await deleted
    expect(heard).toEqual(['failing written', 'stalled deleted'])
    expect(said.mock.calls.map(([line]) => line)).toEqual([
      '[integrations] failing onFramesCopied failed:',
      '[integrations] stalled onFrameWritten timed out: onFrameWritten took longer than 50 ms',
    ])
  })
})
