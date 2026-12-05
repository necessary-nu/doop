import { randomBytes, randomUUID } from 'node:crypto'
import {
  ACP_RUNTIME_LABELS,
  ACP_RUN_TIMEOUT_MS,
  acpEventSchema,
  type AcpEvent,
  type AcpRuntimeId,
} from '../shared/acp.ts'
import type { LocalAgentResult } from '../shared/localAgent.ts'
import type { LocalHarnessRequest } from './localAgentRuns.ts'
import { acpProfileKey, type AcpHost } from './acpHost.ts'
import { matchesSecret } from './secret.ts'

interface Run {
  runtime: AcpRuntimeId
  ownerId: string
  userId: string
  generation: string
  binding: string
  token: string
  expiresAt: number
  request: LocalHarnessRequest
  stop: AbortController
  active: boolean
  tail: Promise<unknown>
}

/** Bounded NDJSON decoder: final result, sequence and run identity are all mandatory. */
export async function readAcpStream(
  body: ReadableStream<Uint8Array>,
  runId: string,
  emit: (event: AcpEvent) => void,
): Promise<LocalAgentResult> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let bytes = 0
  let sequence = 0
  let result: LocalAgentResult | undefined
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 4_000_000) throw new Error('ACP stream limit exceeded')
      buffer += decoder.decode(value, { stream: true })
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        if (line.length > 1_000_000 || result) throw new Error('Invalid ACP stream')
        const event = acpEventSchema.parse(JSON.parse(line))
        if (event.runId !== runId || event.sequence !== sequence + 1) throw new Error('Invalid ACP event identity')
        sequence = event.sequence
        if (event.payload.kind === 'result')
          result = {
            success: event.payload.success,
            text: event.payload.text,
            ...(event.payload.fromDoop ? { fromDoop: true } : {}),
          }
        emit(event)
      }
      if (buffer.length > 1_000_000) throw new Error('ACP line limit exceeded')
    }
    buffer += decoder.decode()
    if (buffer.trim() || !result) throw new Error('ACP stream ended before its result')
    return result
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Registry owns tool authority until all in-flight mutations have settled. */
export class AcpRuns {
  private runs = new Map<string, Run>()

  authorized(id: string, token: string): Run | undefined {
    const run = this.runs.get(id)
    return run?.active &&
      !run.stop.signal.aborted &&
      !run.request.isCanceled?.() &&
      run.expiresAt > Date.now() &&
      matchesSecret(token, run.token)
      ? run
      : undefined
  }

  cancelOwner(runtime: AcpRuntimeId, ownerId: string) {
    for (const run of this.runs.values()) {
      if (run.runtime === runtime && run.ownerId === ownerId) {
        run.active = false
        run.stop.abort()
      }
    }
  }

  cancelUser(userId: string) {
    for (const run of this.runs.values()) {
      if (run.ownerId === userId || run.userId === userId) {
        run.active = false
        run.stop.abort()
      }
    }
  }

  async start(
    runtime: AcpRuntimeId,
    ownerId: string,
    userId: string,
    host: AcpHost,
    generation: string,
    pick: { model?: string; effort?: string },
    request: LocalHarnessRequest,
    authorized: () => Promise<boolean>,
  ): Promise<LocalAgentResult> {
    const label = ACP_RUNTIME_LABELS[runtime]
    const failure: LocalAgentResult = {
      success: false,
      fromDoop: true,
      text: `${label} connection unavailable or interrupted. Check its settings before retrying; earlier canvas edits may remain.`,
    }
    if (request.signal?.aborted || request.isCanceled?.() || !(await authorized())) return failure
    const id = randomUUID()
    const run: Run = {
      runtime,
      ownerId,
      userId,
      generation,
      binding: host.binding,
      token: randomBytes(32).toString('hex'),
      expiresAt: Date.now() + ACP_RUN_TIMEOUT_MS,
      request,
      stop: new AbortController(),
      active: true,
      tail: Promise.resolve(),
    }
    this.runs.set(id, run)
    const revoke = () => {
      run.active = false
      run.stop.abort()
    }
    request.signal?.addEventListener('abort', revoke, { once: true })
    if (request.signal?.aborted) revoke()
    const expiry = setTimeout(revoke, ACP_RUN_TIMEOUT_MS)
    const revocation = setInterval(() => {
      void authorized().then((allowed) => {
        if (!allowed) revoke()
      }, revoke)
    }, 2000)
    try {
      const response = await fetch(`${host.url}/runs`, {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: `Bearer ${host.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id,
          profileKey: acpProfileKey(ownerId),
          generation,
          token: run.token,
          prompt: request.prompt,
          system: request.system,
          maxTurns: request.maxTurns,
          toolNames: request.tools.map((tool) => tool.name),
          ...pick,
        }),
        signal: run.stop.signal,
      })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        console.error(`[acp-runs] worker rejected run runtime=${runtime} id=${id} status=${response.status}`)
        if (response.status === 409)
          return {
            success: false,
            fromDoop: true,
            text: `${label} worker is busy with other tasks. Retry once a slot frees up.`,
          }
        return failure
      }
      const result = await readAcpStream(response.body, id, (event) => {
        if (run.active && !run.stop.signal.aborted) request.onProgress?.(event)
      })
      return !run.stop.signal.aborted && (await authorized()) ? result : failure
    } catch (error) {
      if (!run.stop.signal.aborted)
        console.error(
          `[acp-runs] run failed runtime=${runtime} id=${id} error=${error instanceof Error ? error.message : 'unknown'}`,
        )
      return failure
    } finally {
      clearInterval(revocation)
      clearTimeout(expiry)
      request.signal?.removeEventListener('abort', revoke)
      revoke()
      await run.tail
      this.runs.delete(id)
    }
  }

  async execute(
    id: string,
    token: string,
    name: string,
    input: Record<string, unknown>,
    canExecute: () => Promise<boolean>,
  ) {
    const run = this.authorized(id, token)
    if (!run || !run.request.tools.some((tool) => tool.name === name)) throw new Error('Run or tool unavailable')
    const result = run.tail.then(async () => {
      if (!this.authorized(id, token) || !(await canExecute()) || !this.authorized(id, token))
        throw new Error('Run access revoked')
      return run.request.execute({ type: 'tool_use', id: randomUUID(), name, input }, run.stop.signal)
    })
    run.tail = result.catch(() => {})
    return result
  }
}

export const acpRuns = new AcpRuns()
