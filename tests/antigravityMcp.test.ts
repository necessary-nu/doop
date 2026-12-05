import { afterEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { AcpJob } from '../shared/acp.ts'

const state = vi.hoisted(() => ({ allowed: true, banned: false, connected: true }))
vi.mock('../server/acpConnections.ts', () => ({ acpAuthorized: async () => state.connected }))
vi.mock('../server/auth.ts', () => ({ isBanned: async () => state.banned }))
vi.mock('../server/access.ts', () => ({ canEditCanvas: (user: string) => user === 'alice' && state.allowed }))
vi.mock('../server/store.ts', () => ({
  store: { getCanvas: (id: string) => ({ id }), load: async (id: string) => ({ id }) },
}))
import { handleAcpMcp } from '../server/acpMcp.ts'
import { acpRuns } from '../server/acpRuns.ts'

const servers: Server[] = []
afterEach(async () => {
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

describe('ACP dispatch and run-scoped MCP', () => {
  it('dispatches without user credentials, executes tools, enforces revocation and expires the capability', async () => {
    const app = express()
    app.use(express.json())
    app.all('/acp/mcp/:id', (req, res, next) => {
      handleAcpMcp(req, res).catch(next)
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
        const job: AcpJob = req.body
        expect(job.generation).toBe('generation')
        expect(job.profileKey).toBe('instance')
        endpoint = `${origin}/acp/mcp/${job.id}`
        token = job.token
        const client = new Client({ name: 'acp-test', version: '1' })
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
          await expect(acpRuns.execute(job.id, job.token, 'screenshot_frame', {}, async () => false)).rejects.toThrow(
            'revoked',
          )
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
        res.type('application/x-ndjson').end(
          JSON.stringify({
            version: 1,
            runId: job.id,
            sequence: 1,
            payload: { kind: 'result', success: true, text: 'Verified' },
          }) + '\n',
        )
      })().catch((error) => {
        workerError = error
        res.status(500).end()
      })
    })
    const workerUrl = await listen(worker)
    const config = { runtime: 'antigravity' as const, url: workerUrl, token: 'w'.repeat(32), binding: 'binding' }
    const result = await acpRuns.start(
      'antigravity',
      '__instance__',
      'alice',
      config,
      'generation',
      {},
      {
        canvasId: 'canvas-a',
        prompt: 'Verify',
        system: 'Use tools',
        maxTurns: 4,
        tools: [{ name: 'screenshot_frame', input_schema: { type: 'object', properties: {} } }],
        execute,
      },
      async () => state.connected,
    )
    expect(workerError).toBeUndefined()
    expect(result).toEqual({ success: true, text: 'Verified' })
    expect(execute).toHaveBeenCalledOnce()
    expect((await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status).toBe(403)
  })
})
