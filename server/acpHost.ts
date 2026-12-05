import { createHash } from 'node:crypto'
import { env } from './env.ts'
import { httpOrigin } from '../shared/httpOrigin.ts'
import type { AcpRuntimeId } from '../shared/acp.ts'

export const ACP_INSTANCE_OWNER = '__instance__'

export interface AcpHost {
  runtime: AcpRuntimeId
  url: string
  token: string
  binding: string
}

const cache = new Map<AcpRuntimeId, { key: string; host: AcpHost }>()

/** Map a Doop owner ('__instance__' or a userId) to a strict, path-safe worker profile key. */
export function acpProfileKey(ownerId: string): string {
  if (ownerId === ACP_INSTANCE_OWNER) return 'instance'
  return `user_${createHash('sha256').update(ownerId).digest('hex')}`
}

function workerEnvFor(runtime: AcpRuntimeId): { rawUrl: string; token: string; label: string } {
  switch (runtime) {
    case 'antigravity':
      return {
        rawUrl: env.DOOP_ANTIGRAVITY_WORKER_URL.trim(),
        token: env.DOOP_ANTIGRAVITY_WORKER_TOKEN,
        label: 'DOOP_ANTIGRAVITY_WORKER',
      }
    case 'claude-acp':
      return {
        rawUrl: env.DOOP_CLAUDE_ACP_WORKER_URL.trim(),
        token: env.DOOP_CLAUDE_ACP_WORKER_TOKEN,
        label: 'DOOP_CLAUDE_ACP_WORKER',
      }
    case 'codex-acp':
      return {
        rawUrl: env.DOOP_CODEX_ACP_WORKER_URL.trim(),
        token: env.DOOP_CODEX_ACP_WORKER_TOKEN,
        label: 'DOOP_CODEX_ACP_WORKER',
      }
    case 'mistral-acp':
      return {
        rawUrl: env.DOOP_MISTRAL_ACP_WORKER_URL.trim(),
        token: env.DOOP_MISTRAL_ACP_WORKER_TOKEN,
        label: 'DOOP_MISTRAL_ACP_WORKER',
      }
  }
}

/** Configured isolated worker destination for a hosted ACP runtime. Never browser-supplied. */
export function acpHostFor(runtime: AcpRuntimeId): AcpHost | undefined {
  const { rawUrl, token, label } = workerEnvFor(runtime)
  if (!rawUrl && !token) return undefined
  const key = `${rawUrl}\0${token}`
  const hit = cache.get(runtime)
  if (hit && hit.key === key) return hit.host
  if (!rawUrl || token.length < 32) throw new Error(`Invalid ${label} configuration`)
  try {
    const url = httpOrigin(rawUrl)
    const host: AcpHost = {
      runtime,
      url,
      token,
      binding: createHash('sha256')
        .update(JSON.stringify([runtime, url, token]))
        .digest('hex'),
    }
    cache.set(runtime, { key, host })
    return host
  } catch {
    throw new Error(`Invalid ${label} configuration`)
  }
}
