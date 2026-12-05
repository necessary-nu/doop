import { createAcpWorker } from './acpWorker.ts'
import { assertAntigravityProfile } from './antigravityProfile.ts'
import { isAcpRuntime, type AcpRuntimeId } from '../shared/acp.ts'

// Separate process: it must not import or validate the web server's environment.
// eslint-disable-next-line eslint-js/no-restricted-syntax
const settings = process.env
const runtimeRaw = settings.ACP_RUNTIME ?? 'antigravity'
if (!isAcpRuntime(runtimeRaw)) throw new Error(`Unsupported ACP_RUNTIME: ${runtimeRaw}`)
const runtimeId: AcpRuntimeId = runtimeRaw
const baseHome = settings.HOME ?? ''

function fallbackToken(id: AcpRuntimeId): string {
  switch (id) {
    case 'antigravity':
      return settings.ANTIGRAVITY_WORKER_TOKEN ?? ''
    case 'claude-acp':
      return settings.CLAUDE_ACP_WORKER_TOKEN ?? ''
    case 'codex-acp':
      return settings.CODEX_ACP_WORKER_TOKEN ?? ''
    case 'mistral-acp':
      return settings.MISTRAL_ACP_WORKER_TOKEN ?? ''
  }
}

function defaultPort(id: AcpRuntimeId): number {
  switch (id) {
    case 'antigravity':
      return 4402
    case 'claude-acp':
      return 4403
    case 'codex-acp':
      return 4404
    case 'mistral-acp':
      return 4405
  }
}

function runtimeConfig(id: AcpRuntimeId) {
  const env = { HOME: baseHome, PATH: settings.PATH }
  switch (id) {
    case 'claude-acp':
      return {
        runtimeId: id,
        command: settings.ACP_CLI ?? 'claude-agent-acp',
        loginCommand: settings.CLAUDE_CLI ?? 'claude',
        permissionPolicy: 'doop-mcp' as const,
        env,
      }
    case 'codex-acp':
      return {
        runtimeId: id,
        command: settings.ACP_CLI ?? 'codex-acp',
        loginCommand: settings.CODEX_CLI ?? 'codex',
        permissionPolicy: 'doop-mcp' as const,
        env,
      }
    case 'mistral-acp':
      return {
        runtimeId: id,
        command: settings.ACP_CLI ?? 'vibe-acp',
        permissionPolicy: 'doop-mcp' as const,
        env,
      }
    case 'antigravity':
      return {
        runtimeId: id,
        command: settings.ACP_CLI ?? 'agy',
        permissionPolicy: 'doop-mcp' as const,
        env,
      }
  }
}

const token = settings.ACP_WORKER_TOKEN ?? fallbackToken(runtimeId)
const parsedMax = Number(settings.ACP_MAX_CONCURRENT ?? settings.ANTIGRAVITY_MAX_CONCURRENT ?? 4)
const worker = createAcpWorker({
  runtimeId,
  token,
  origin: settings.DOOP_ORIGIN ?? '',
  baseHome,
  maxConcurrent: Number.isFinite(parsedMax) ? parsedMax : 4,
  runtime: runtimeConfig(runtimeId),
  verifyProfile: runtimeId === 'antigravity' ? assertAntigravityProfile : undefined,
})
const server = worker.app.listen(Number(settings.PORT ?? defaultPort(runtimeId)), '0.0.0.0', (error) => {
  if (error) throw error
  console.log(`ACP worker (${runtimeId}) listening`)
})
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    worker.stop()
    server.close()
  })
