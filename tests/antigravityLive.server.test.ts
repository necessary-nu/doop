import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import { expect, it } from 'vitest'
import type { AgentTask, Canvas, TaskFeedback } from '../shared/types.ts'
import type { AcpConnectionView } from '../shared/acp.ts'
import { Client, freePort, startServer, type Server } from './harness.ts'

const exec = promisify(execFile)
const volume = process.env.DOOP_ACP_LIVE_VOLUME
const image = process.env.DOOP_ACP_LIVE_IMAGE ?? 'doop-antigravity:dev'
type Snapshot = { tasks: AgentTask[]; feedback: TaskFeedback[]; canvas: Canvas }

/** A new room connection, like reloading the canvas, then immediately close it. */
async function snapshot(server: Server, client: Client, canvasId: string): Promise<Snapshot> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
    const timeout = setTimeout(() => {
      ws.terminate()
      reject(new Error('Room snapshot timed out'))
    }, 10_000)
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: randomUUID(), name: 'Live ACP test', kind: 'user' })),
    )
    ws.on('error', reject)
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw))
      if (message.type !== 'init') return
      clearTimeout(timeout)
      ws.close()
      resolve(message)
    })
  })
}

async function until<T>(read: () => Promise<T | undefined>, label: string, timeout = 240_000): Promise<T> {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const result = await read()
    if (result !== undefined) return result
    await delay(1000)
  }
  throw new Error(`Timed out: ${label}`)
}

// Explicit opt-in only: this uses a real login and model quota, never the default suite.
it.skipIf(!volume)(
  'runs the resident through an isolated signed-in instance worker',
  async () => {
    let server: Server | undefined
    const workerName = `doop-acp-live-${randomUUID()}`
    const workerPort = await freePort()
    const secret = randomBytes(32).toString('hex')
    const environment = {
      HOST: '0.0.0.0',
      ADMIN_EMAILS: 'acp-live@example.test',
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      SMTP_HOST: '',
      RESIDENT_TASK_LIMIT: '20',
      DOOP_GEMINI_CLOUD_WORKERS: '',
      DOOP_ANTIGRAVITY_WORKER_URL: '',
      DOOP_ANTIGRAVITY_WORKER_TOKEN: '',
    }
    try {
      server = await startServer(environment)
      const client = await new Client(server).signUp('acp-live@example.test', 'ACP validation')
      const { id: userId } = await (await client.get('/api/me')).json()
      const { id: canvasId } = await (await client.post('/api/canvases', { name: 'Disposable ACP validation' })).json()
      const workerEnv = join(server.dataDir, 'worker.env')
      await writeFile(
        workerEnv,
        `ACP_RUNTIME=antigravity\nACP_WORKER_TOKEN=${secret}\nDOOP_ORIGIN=http://host.docker.internal:${server.port}\n`,
        { mode: 0o600 },
      )
      await exec('docker', [
        'run',
        '-d',
        '--rm',
        '--init',
        '--name',
        workerName,
        '--env-file',
        workerEnv,
        '-v',
        `${volume}:/home/node`,
        '-p',
        `127.0.0.1:${workerPort}:4402`,
        image,
      ])
      await until(
        async () => {
          try {
            return (await fetch(`http://127.0.0.1:${workerPort}/healthz`)).ok ? true : undefined
          } catch {
            return undefined
          }
        },
        'worker startup',
        30_000,
      )
      await server.stop({ keepData: true })
      server = await startServer(
        {
          ...environment,
          DOOP_ANTIGRAVITY_WORKER_URL: `http://127.0.0.1:${workerPort}`,
          DOOP_ANTIGRAVITY_WORKER_TOKEN: secret,
        },
        server.dataDir,
      )
      const runningServer = server
      const connect = await client.post('/api/admin/acp/antigravity/refresh')
      expect(connect.status).toBe(200)
      const connection: AcpConnectionView = await connect.json()
      expect(connection.state).toBe('ready')
      const model = connection.catalog!.model
      const effort = connection.catalog!.efforts[0]?.id
      expect((await client.put('/api/admin/acp/antigravity', { model, effort })).status).toBe(200)
      const getSnapshot = () => snapshot(runningServer, client, canvasId)
      const task = async (id: string) => (await getSnapshot()).tasks.find((task) => task.id === id)
      const waitTask = (id: string) =>
        until(async () => {
          const current = await task(id)
          return current?.endedAt || current?.failedAt ? current : undefined
        }, 'resident task')
      const queue = async (title: string, extra: Record<string, unknown> = {}) => {
        const response = await client.post(`/api/canvases/${canvasId}/cards`, { title, ...extra })
        expect(response.status).toBe(200)
        return (await response.json()) as AgentTask
      }
      const first = await queue(
        'Create exactly one simple 480 by 320 frame named ACP live. Use a dark blue background, a white h1 with id headline saying Hosted ACP, and a short paragraph saying Ready. No external assets. Take a screenshot and inspect it before finishing.',
      )
      const started = await until(async () => {
        const current = await task(first.id)
        return current?.acpProgress ? current : undefined
      }, 'streamed progress')
      expect(started.acpProgress?.model).toBe(model)
      await delay(30_000)
      const done = await waitTask(first.id)
      expect(done.failureReason).toBeUndefined()
      expect(done.endedAt).toBeTruthy()
      expect(done.reply).toBeTruthy()
      expect(done.acpProgress).toBeUndefined()
      const canvas: Canvas = await (await client.get(`/api/canvases/${canvasId}`)).json()
      const frame = canvas.frames.find((frame) => frame.name === 'ACP live')
      expect(frame?.html).toContain('Hosted ACP')
      expect((await getSnapshot()).tasks.find((task) => task.id === first.id)?.reply).toBe(done.reply)

      const reference = await client.post(`/api/canvases/${canvasId}/frames`, {
        name: 'Reference swatch',
        x: 700,
        y: 0,
        width: 200,
        height: 200,
        html: '<!doctype html><html><body style="margin:0;background:#f97316;height:200px"></body></html>',
      })
      expect(reference.status).toBe(200)
      const referenceFrame = await reference.json()
      const edit = await queue(
        'Change only the selected heading: set its text to Hosted follow-up and use the orange color from the attached Reference swatch. Inspect the reference screenshot first and verify the edited frame screenshot.',
        { scope: { frameId: frame!.id, selector: '#headline' }, attachments: [referenceFrame.id] },
      )
      const edited = await waitTask(edit.id)
      expect(edited.failureReason).toBeUndefined()
      expect(edited.endedAt).toBeTruthy()
      expect(edited.acpProgress).toBeUndefined()
      const afterEdit: Canvas = await (await client.get(`/api/canvases/${canvasId}`)).json()
      expect(afterEdit.frames.find((f) => f.id === frame!.id)?.html).toContain('Hosted follow-up')
      expect(afterEdit.frames.find((f) => f.id === referenceFrame.id)?.html).toBe(referenceFrame.html)
      const feedbackResponse = await client.post(`/api/tasks/${edit.id}/feedback`, {
        text: 'Change that same heading to Fresh context verified, keeping its orange color and everything else. Inspect the current frame and verify the screenshot.',
      })
      expect(feedbackResponse.status).toBe(200)
      const feedback = await feedbackResponse.json()
      const answered = await until(async () => {
        const current = (await getSnapshot()).feedback.find((item) => item.id === feedback.id)
        return current?.completedAt || current?.failedAt ? current : undefined
      }, 'feedback')
      expect(answered.failureReason).toBeUndefined()
      expect(answered.completedAt).toBeTruthy()
      expect(answered.acpProgress).toBeUndefined()
      const afterFeedback: Canvas = await (await client.get(`/api/canvases/${canvasId}`)).json()
      expect(afterFeedback.frames.find((f) => f.id === frame!.id)?.html).toContain('Fresh context verified')
      if (process.env.DOOP_ACP_LIVE_SCREENSHOT) {
        const screenshot = await client.get(`/api/frames/${frame!.id}/screenshot.png`)
        expect(screenshot.status).toBe(200)
        await writeFile(process.env.DOOP_ACP_LIVE_SCREENSHOT, Buffer.from(await screenshot.arrayBuffer()))
      }

      const owner = await new Client(runningServer).signUp('acp-owner@example.test', 'Other canvas owner')
      expect((await owner.get('/api/admin/acp')).status).toBe(404)
      const sharedCanvas = await (await owner.post('/api/canvases', { name: 'Revocation validation' })).json()
      expect((await owner.patch(`/api/canvases/${sharedCanvas.id}`, { linkAccess: 'none' })).status).toBe(200)
      expect(
        (await owner.post(`/api/canvases/${sharedCanvas.id}/members`, { email: 'acp-live@example.test' })).status,
      ).toBe(200)
      const revokedResponse = await client.post(`/api/canvases/${sharedCanvas.id}/cards`, {
        title: 'Create a small frame with a heading saying Access check. Inspect it with a screenshot.',
      })
      expect(revokedResponse.status).toBe(200)
      const revoked = await revokedResponse.json()
      const sharedTask = async () =>
        (await snapshot(runningServer, owner, sharedCanvas.id)).tasks.find((task) => task.id === revoked.id)
      await until(async () => ((await sharedTask())?.acpProgress ? true : undefined), 'shared task started')
      expect((await owner.delete(`/api/canvases/${sharedCanvas.id}/members/${userId}`)).status).toBe(200)
      expect((await client.get(`/api/canvases/${sharedCanvas.id}`)).status).toBe(403)
      const denied = await until(
        async () => {
          const current = await sharedTask()
          return current?.failedAt ? current : undefined
        },
        'access revocation',
        30_000,
      )
      expect(denied.failureReason).toContain('Antigravity')

      for (const mode of ['stop', 'disable', 'restart'] as const) {
        const pending = await queue(
          'Inspect the current canvas and every frame carefully with screenshots, then make the heading slightly larger. Verify before finishing.',
        )
        await until(async () => ((await task(pending.id))?.acpProgress ? true : undefined), `${mode} started`)
        if (mode === 'stop')
          expect((await client.post(`/api/canvases/${canvasId}/cards/${pending.id}/stop`)).status).toBe(200)
        if (mode === 'disable')
          expect((await client.put('/api/admin/acp/antigravity', { enabled: false })).status).toBe(200)
        if (mode === 'restart') await exec('docker', ['restart', workerName])
        const stopped = await waitTask(pending.id)
        expect(stopped.failedAt || stopped.endedAt).toBeTruthy()
        if (mode !== 'stop') expect(stopped.failedAt).toBeTruthy()
        await until(
          async () => {
            const response = await client.post('/api/admin/acp/antigravity/refresh')
            return response.ok ? true : undefined
          },
          'worker reconnect',
          60_000,
        )
        expect((await client.put('/api/admin/acp/antigravity', { enabled: true })).status).toBe(200)
      }
    } finally {
      await exec('docker', ['rm', '-f', workerName]).catch(() => {})
      await server?.stop()
    }
  },
  900_000,
)
