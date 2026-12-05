import { spawn, type ChildProcess } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientCapabilities,
  type ClientContext,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk'

export interface AcpProcessOptions {
  command: string
  args: string[]
  cwd: string
  /** Explicit host-owned environment; never inherit dispatcher credentials. */
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
  handshakeTimeoutMs?: number
  shutdownGraceMs?: number
  clientCapabilities?: ClientCapabilities
  onUpdate?: (event: SessionNotification) => void
  onPermission?: (request: RequestPermissionRequest) => RequestPermissionResponse
}

interface AcpPeer {
  agent: ClientContext
  initialized: InitializeResponse
  setSessionId: (id: string) => void
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return
  try {
    if (process.platform === 'win32') child.kill(signal)
    else process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

/** One subprocess owns one run. The SDK handles framing; this layer bounds its lifetime and output. */
export async function withAcpProcess<T>(options: AcpProcessOptions, run: (peer: AcpPeer) => Promise<T>): Promise<T> {
  if (options.signal?.aborted) throw new Error('Antigravity run cancelled.')
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let spawnFailed = false
  let exitCode: number | null | undefined
  const exited = new Promise<void>((resolve) => {
    child.once('error', () => {
      spawnFailed = true
      resolve()
    })
    child.once('exit', (code) => {
      exitCode = code
      resolve()
    })
  })
  child.stderr.resume()
  // The SDK handles broken pipes. Also consume native errors during teardown.
  child.stdin.on('error', () => {})
  let bytes = 0
  // Node's and lib.dom's Web Stream declarations differ on BYOB view types.
  const stdout = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
  const input = stdout.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength
        if (bytes > 8_000_000) throw new Error('Antigravity output limit exceeded.')
        controller.enqueue(chunk)
      },
    }),
  )
  let sessionId: string | undefined
  let terminal = false
  let aborted = false
  const connection = client({ name: 'doop' })
    .onNotification(methods.client.session.update, ({ params }) => {
      if (!terminal && !aborted) options.onUpdate?.(params)
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      if (terminal || aborted) return { outcome: { outcome: 'cancelled' } }
      const response = options.onPermission?.(params)
      return terminal || aborted
        ? { outcome: { outcome: 'cancelled' } }
        : (response ?? { outcome: { outcome: 'cancelled' } })
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), input, { maxMessageBytes: 1_000_000 }))
  const abort = () => {
    if (terminal || aborted) return
    aborted = true
    if (sessionId) void connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {})
    // Let the cancel notification flush before closing the JSON-RPC connection.
    setImmediate(() => connection.close(new Error('Antigravity run cancelled.')))
  }
  const failHandshake = setTimeout(
    () => connection.close(new Error('Antigravity initialization timed out.')),
    options.handshakeTimeoutMs ?? 15_000,
  )
  const timeout = setTimeout(abort, options.timeoutMs ?? 30 * 60_000)
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()
  void exited.then(() => {
    if (!terminal)
      connection.close(
        new Error(spawnFailed ? 'Antigravity could not start.' : 'Antigravity exited before the run completed.'),
      )
  })
  try {
    const initialized = await connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 'doop', version: '1' },
      clientCapabilities: options.clientCapabilities ?? {},
    })
    clearTimeout(failHandshake)
    if (initialized.protocolVersion !== PROTOCOL_VERSION)
      throw new Error('Antigravity uses an unsupported ACP version.')
    const result = await run({
      agent: connection.agent,
      initialized,
      setSessionId: (id) => {
        sessionId = id
      },
    })
    if (aborted) throw new Error('Antigravity run cancelled.')
    if (spawnFailed || (exitCode !== undefined && exitCode !== 0)) throw new Error('Antigravity exited with an error.')
    return result
  } finally {
    terminal = true
    clearTimeout(failHandshake)
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', abort)
    connection.close()
    child.stdin.destroy()
    const grace = options.shutdownGraceMs ?? 250
    try {
      killGroup(child, 'SIGTERM')
      // Kill the entire process group even if its parent exits first.
      await delay(grace)
      killGroup(child, 'SIGKILL')
      await Promise.race([exited, delay(1500)])
    } finally {
      child.stdout.destroy()
      child.stderr.destroy()
    }
  }
}
