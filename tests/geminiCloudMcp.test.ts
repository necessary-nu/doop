import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { GeminiCloudJob } from '../shared/geminiCloud.ts'

const state = vi.hoisted(() => ({ allowed: true, banned: false }))
vi.mock('../server/auth.ts', () => ({ isBanned: async () => state.banned }))
vi.mock('../server/access.ts', () => ({ canEditCanvas: (user: string) => user === 'alice' && state.allowed }))
vi.mock('../server/store.ts', () => ({
  store: { getCanvas: (id: string) => ({ id }), load: async (id: string) => ({ id }) },
}))
import { handleGeminiCloudMcp } from '../server/geminiCloudMcp.ts'
import { geminiCloudRuns } from '../server/geminiCloudRuns.ts'

const servers: Server[] = []
afterEach(async () => {
  unstubAllEnvs()
  state.allowed = true
  state.banned = false
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    ),
  )
})
async function listen(app: ReturnType<typeof express>) {
  const server = await new Promise<Server>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('Gemini cloud dispatch and run-scoped MCP', () => {
  it('dispatches without Google credentials, executes tools, enforces revocation and expires the capability', async () => {
    const app = express()
    app.use(express.json())
    app.all('/gemini-cloud/mcp/:id', (req, res, next) => {
      handleGeminiCloudMcp(req, res).catch(next)
    })
    const origin = await listen(app)
    let endpoint = ''
    let token = ''
    const execute = vi.fn(async () => ({
      type: 'tool_result' as const,
      tool_use_id: 'tool',
      content: [
        {
          type: 'image' as const,
          source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'aW1hZ2U=' },
        },
      ],
    }))
    let workerError: unknown
    const worker = express()
    worker.use(express.json())
    worker.post('/runs', (req, res) => {
      void (async () => {
        expect(req.headers.authorization).toBe(`Bearer ${'w'.repeat(32)}`)
        const job: GeminiCloudJob = req.body
        expect(Object.keys(job).sort()).toEqual(['id', 'maxTurns', 'prompt', 'system', 'token'])
        endpoint = `${origin}/gemini-cloud/mcp/${job.id}`
        token = job.token
        const client = new Client({ name: 'gemini-test', version: '1' })
        await client.connect(
          new StreamableHTTPClientTransport(new URL(endpoint), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        )
        try {
          expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['screenshot_frame'])
          const result = await client.callTool({ name: 'screenshot_frame', arguments: {} })
          expect(result.content).toEqual([{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }])
          await expect(client.callTool({ name: 'run_shell_command', arguments: {} })).rejects.toThrow(
            'Run or tool unavailable',
          )
          await expect(
            geminiCloudRuns.execute(job.id, job.token, 'screenshot_frame', {}, async () => false),
          ).rejects.toThrow('revoked')
          state.allowed = false
          expect(
            (await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status,
          ).toBe(403)
          state.allowed = true
          state.banned = true
          expect(
            (await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status,
          ).toBe(403)
          state.banned = false
          expect((await fetch(endpoint, { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status).toBe(
            403,
          )
        } finally {
          await client.close()
        }
        res.json({ success: true, text: 'Verified' })
      })().catch((error) => {
        workerError = error
        res.status(500).end()
      })
    })
    const workerUrl = await listen(worker)
    const config = { url: workerUrl, token: 'w'.repeat(32) }
    stubEnv('DOOP_GEMINI_CLOUD_WORKERS', JSON.stringify({ alice: config }))
    const result = await geminiCloudRuns.start('alice', config, {
      canvasId: 'canvas-a',
      prompt: 'Verify',
      system: 'Use tools',
      maxTurns: 4,
      tools: [{ name: 'screenshot_frame', input_schema: { type: 'object', properties: {} } }],
      execute,
    })
    expect(workerError).toBeUndefined()
    expect(result).toEqual({ success: true, text: 'Verified' })
    expect(execute).toHaveBeenCalledOnce()
    expect((await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status).toBe(403)
  })

  it('tells a tool call still in flight that the run is over, rather than waiting on it forever', async () => {
    const signals: (AbortSignal | undefined)[] = []
    let call: Promise<unknown> | undefined
    const worker = express()
    worker.use(express.json())
    worker.post('/runs', (req, res) => {
      const job: GeminiCloudJob = req.body
      call = geminiCloudRuns.execute(job.id, job.token, 'screenshot_frame', {}, async () => true)
      void vi.waitFor(() => expect(signals).toHaveLength(1)).then(() => res.json({ success: true, text: 'Left' }))
    })
    const config = { url: await listen(worker), token: 'w'.repeat(32) }
    stubEnv('DOOP_GEMINI_CLOUD_WORKERS', JSON.stringify({ alice: config }))
    const result = await geminiCloudRuns.start('alice', config, {
      canvasId: 'canvas-a',
      prompt: 'Leave mid-call',
      system: 'Use tools',
      maxTurns: 4,
      tools: [{ name: 'screenshot_frame', input_schema: { type: 'object', properties: {} } }],
      execute: (block, signal) =>
        new Promise((resolve) => {
          signals.push(signal)
          signal?.addEventListener('abort', () =>
            resolve({ type: 'tool_result', tool_use_id: block.id, content: 'stopped', is_error: true }),
          )
        }),
    })
    expect(result).toEqual({ success: true, text: 'Left' })
    expect(signals[0]?.aborted).toBe(true)
    expect(await call).toMatchObject({ content: 'stopped', is_error: true })
  })

  it('re-checks run authorization after awaiting canExecute so a run closed mid-check cannot execute tools', async () => {
    let releaseCanExecute!: () => void
    const canExecuteGate = new Promise<boolean>((resolve) => {
      releaseCanExecute = () => resolve(true)
    })
    let callError: unknown
    const execute = vi.fn(async () => ({ type: 'tool_result' as const, tool_use_id: 'tool', content: 'ok' }))
    const worker = express()
    worker.use(express.json())
    worker.post('/runs', (req, res) => {
      const job: GeminiCloudJob = req.body
      void geminiCloudRuns
        .execute(job.id, job.token, 'screenshot_frame', {}, () => canExecuteGate)
        .catch((error: unknown) => {
          callError = error
        })
      /* respond to end the run while canExecute is still awaiting, then resolve canExecute */
      res.json({ success: true, text: 'Ended' })
      setTimeout(() => releaseCanExecute(), 20)
    })
    const config = { url: await listen(worker), token: 'w'.repeat(32) }
    stubEnv('DOOP_GEMINI_CLOUD_WORKERS', JSON.stringify({ alice: config }))
    const result = await geminiCloudRuns.start('alice', config, {
      canvasId: 'canvas-a',
      prompt: 'Race close',
      system: 'Use tools',
      maxTurns: 4,
      tools: [{ name: 'screenshot_frame', input_schema: { type: 'object', properties: {} } }],
      execute,
    })
    expect(result).toEqual({ success: true, text: 'Ended' })
    expect(callError).toBeInstanceOf(Error)
    expect((callError as Error).message).toContain('Run access revoked')
    expect(execute).not.toHaveBeenCalled()
  })

  it('forwards per-call cancellation signal to execute without closing the run', async () => {
    const signals: (AbortSignal | undefined)[] = []
    let workerError: unknown
    const worker = express()
    worker.use(express.json())
    worker.post('/runs', (req, res) => {
      void (async () => {
        const job: GeminiCloudJob = req.body
        const cancel = new AbortController()
        const call = geminiCloudRuns.execute(job.id, job.token, 'screenshot_frame', {}, async () => true, cancel.signal)
        await vi.waitFor(() => expect(signals).toHaveLength(1))
        cancel.abort()
        expect(await call).toMatchObject({ content: 'call-canceled', is_error: true })
        expect(geminiCloudRuns.authorized(job.id, job.token)).toBeDefined()
        res.json({ success: true, text: 'Continued' })
      })().catch((error) => {
        workerError = error
        res.status(500).end()
      })
    })
    const config = { url: await listen(worker), token: 'w'.repeat(32) }
    stubEnv('DOOP_GEMINI_CLOUD_WORKERS', JSON.stringify({ alice: config }))
    const result = await geminiCloudRuns.start('alice', config, {
      canvasId: 'canvas-a',
      prompt: 'Cancel call',
      system: 'Use tools',
      maxTurns: 4,
      tools: [{ name: 'screenshot_frame', input_schema: { type: 'object', properties: {} } }],
      execute: (block, signal) =>
        new Promise((resolve) => {
          signals.push(signal)
          signal?.addEventListener('abort', () =>
            resolve({ type: 'tool_result', tool_use_id: block.id, content: 'call-canceled', is_error: true }),
          )
        }),
    })
    expect(workerError).toBeUndefined()
    expect(result).toEqual({ success: true, text: 'Continued' })
  })
})
