import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { expect, it, vi } from 'vitest'
import { AcpRuns } from '../server/acpRuns.ts'
import type { AcpJob } from '../shared/acp.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it.each(['request', 'connection', 'expiry'])(
  'settles an in-flight mutation and rejects queued tools after %s cancellation',
  async (mode) => {
    const registry = new AcpRuns()
    const jobReceived = deferred<AcpJob>()
    const worker = express()
    worker.use(express.json())
    worker.post('/runs', (req, res) => {
      res.type('application/x-ndjson').flushHeaders()
      jobReceived.resolve(req.body)
    })
    const server = worker.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', resolve))
    const controller = new AbortController()
    const entered = deferred<AbortSignal | undefined>()
    const finish = deferred<void>()
    const execute = vi.fn(async (_tool, signal: AbortSignal | undefined) => {
      entered.resolve(signal)
      await finish.promise
      return { type: 'tool_result' as const, tool_use_id: 'write', content: 'Landed' }
    })
    let settled = false
    const run = registry
      .start(
        'antigravity',
        '__instance__',
        'alice',
        {
          runtime: 'antigravity',
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          token: 'w'.repeat(32),
          binding: 'binding',
        },
        randomUUID(),
        {},
        {
          canvasId: 'canvas-a',
          prompt: 'Change it',
          system: 'Doop context',
          maxTurns: 4,
          tools: [{ name: 'write', input_schema: { type: 'object', properties: {} } }],
          execute,
          signal: controller.signal,
        },
        async () => true,
      )
      .finally(() => {
        settled = true
      })
    try {
      const job = await jobReceived.promise
      const first = registry.execute(job.id, job.token, 'write', {}, async () => true)
      const signal = await entered.promise
      const queued = registry.execute(job.id, job.token, 'write', {}, async () => true)
      const queuedCheck = expect(queued).rejects.toThrow('revoked')
      if (mode === 'request') controller.abort()
      else if (mode === 'connection') registry.cancelOwner('antigravity', '__instance__')
      else registry.authorized(job.id, job.token)!.expiresAt = Date.now() - 1
      expect(signal?.aborted).toBe(mode !== 'expiry')
      expect(registry.authorized(job.id, job.token)).toBeUndefined()
      await expect(registry.execute(job.id, job.token, 'write', {}, async () => true)).rejects.toThrow('unavailable')
      await new Promise((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      finish.resolve()
      await first
      await queuedCheck
      controller.abort()
      expect((await run).success).toBe(false)
      expect(execute).toHaveBeenCalledOnce()
    } finally {
      finish.resolve()
      controller.abort()
      await run
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
)

it('reports a distinct busy message when the worker returns HTTP 409', async () => {
  const registry = new AcpRuns()
  const worker = express()
  worker.use(express.json())
  worker.post('/runs', (_req, res) => {
    res.status(409).json({ error: 'Worker busy' })
  })
  const server = worker.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  try {
    const result = await registry.start(
      'claude-acp',
      'alice',
      'alice',
      {
        runtime: 'claude-acp',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token: 'w'.repeat(32),
        binding: 'binding',
      },
      randomUUID(),
      {},
      {
        canvasId: 'canvas-a',
        prompt: 'Change it',
        system: 'Doop context',
        maxTurns: 4,
        tools: [],
        execute: vi.fn(),
      },
      async () => true,
    )
    expect(result).toMatchObject({ success: false, fromDoop: true })
    expect(result.text).toContain('busy')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
