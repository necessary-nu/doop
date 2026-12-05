import type { Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import WebSocket from 'ws'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createAcpWorker } from '../server/acpWorker.ts'
import type { AgentTask, Canvas } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

let server: Server
let worker: HttpServer
let admin: Client
let client: Client
let canvasId: string
let diagnosticFile: string
let environment: Record<string, string> = {
  ADMIN_EMAILS: 'acp-admin@example.test',
  ANTHROPIC_API_KEY: '',
  OPENAI_API_KEY: '',
  SMTP_HOST: '',
  RESIDENT_TASK_LIMIT: '10',
  DOOP_GEMINI_CLOUD_WORKERS: '',
  DOOP_ANTIGRAVITY_WORKER_URL: '',
  DOOP_ANTIGRAVITY_WORKER_TOKEN: '',
}
const token = 'isolated-test-worker-'.repeat(3)
beforeAll(async () => {
  server = await startServer(environment)
  diagnosticFile = join(server.dataDir, 'fake-acp-errors.txt')
  admin = await new Client(server).signUp('acp-admin@example.test', 'ACP admin')
  client = await new Client(server).signUp('acp-fixture@example.test', 'ACP fixture')
  canvasId = (await (await client.post('/api/canvases', { name: 'Resident ACP fixture' })).json()).id
  const hosted = createAcpWorker({
    token,
    origin: server.base,
    baseHome: join(server.dataDir, 'worker-home'),
    runtime: {
      runtimeId: 'antigravity',
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/acp/agent.mjs', import.meta.url)), 'resident', diagnosticFile],
      env: {},
      timeoutMs: 30_000,
    },
  })
  worker = hosted.app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => worker.once('listening', resolve))
  environment = {
    ...environment,
    DOOP_ANTIGRAVITY_WORKER_URL: `http://127.0.0.1:${(worker.address() as AddressInfo).port}`,
    DOOP_ANTIGRAVITY_WORKER_TOKEN: token,
  }
  await server.stop({ keepData: true })
  server = await startServer(environment, server.dataDir)
  expect((await admin.post('/api/admin/acp/antigravity/refresh')).status).toBe(200)
}, 120_000)
afterAll(async () => {
  await server?.stop()
  worker?.closeAllConnections()
  await new Promise<void>((resolve) => worker?.close(() => resolve()))
})

async function tasks(): Promise<AgentTask[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('Room snapshot timed out'))
    }, 5000)
    ws.on('error', reject)
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'acp-test', name: 'Fixture', kind: 'user' })),
    )
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw))
      if (message.type !== 'init') return
      clearTimeout(timer)
      ws.close()
      resolve(message.tasks)
    })
  })
}
async function run(title: string): Promise<AgentTask> {
  const response = await client.post(`/api/canvases/${canvasId}/cards`, { title })
  expect(response.status).toBe(200)
  const { id } = await response.json()
  let final: AgentTask | undefined
  await expect
    .poll(
      async () => {
        final = (await tasks()).find((task) => task.id === id)
        return !!(final?.endedAt || final?.failedAt)
      },
      { timeout: 30_000, interval: 100 },
    )
    .toBe(true)
  return final!
}

it('completes real resident work through the instance worker, meters under RESIDENT_TASK_LIMIT like mistral, clears progress, and persists the reply', async () => {
  const before = await (await client.get('/api/agent-allowance')).json()
  const seenToolCounts: number[] = []
  const observer = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
  await new Promise<void>((resolve, reject) => {
    observer.once('error', reject)
    observer.once('open', () => {
      observer.send(
        JSON.stringify({ type: 'join', canvasId, clientId: 'acp-observer', name: 'Observer', kind: 'user' }),
      )
      resolve()
    })
  })
  observer.on('message', (raw) => {
    const message = JSON.parse(String(raw))
    if (message.type === 'task' && message.task?.acpProgress?.tools?.length) {
      seenToolCounts.push(message.task.acpProgress.tools.length)
    }
  })
  let done: AgentTask
  try {
    done = await run('Create a simple heading frame. Verify its screenshot.')
  } finally {
    observer.close()
  }
  expect(done.failureReason, await readFile(diagnosticFile, 'utf8').catch(() => '')).toBeUndefined()
  expect(done.reply).toBe('Fixture completed the canvas task.')
  const canvas: Canvas = await (await client.get(`/api/canvases/${canvasId}`)).json()
  expect(canvas.frames.filter((frame) => frame.name === 'Verified fixture')).toHaveLength(1)
  expect(seenToolCounts.at(-1)).toBe(1)
  expect(done.acpProgress).toBeUndefined()
  expect((await (await client.get('/api/agent-allowance')).json()).used).toBe(before.used + 1)
  await server.stop({ keepData: true })
  server = await startServer(environment, server.dataDir)
  expect((await tasks()).find((task) => task.id === done.id)?.reply).toBe(done.reply)
}, 60_000)

it('fails resident completion when ACP ends successfully without the required screenshot', async () => {
  const failed = await run('FIXTURE_SKIP_SCREENSHOT: create a frame, then finish.')
  expect(failed.failedAt).toBeTruthy()
  expect(failed.reply).toBe('Fixture completed the canvas task.')
  expect(failed.failureReason).toContain('changed a frame but could not verify it')
})

it('sanitizes quota failures without exposing private diagnostics', async () => {
  const failed = await run('FIXTURE_QUOTA_FAILURE: create a frame.')
  expect(failed.failedAt).toBeTruthy()
  expect(failed.failureReason).toContain('Antigravity')
  expect(JSON.stringify(failed)).not.toContain('private account diagnostic')
})
