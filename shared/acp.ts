import { z } from 'zod'

export const ACP_RUNTIMES = ['antigravity', 'claude-acp', 'codex-acp', 'mistral-acp'] as const
export type AcpRuntimeId = (typeof ACP_RUNTIMES)[number]

export const ACP_RUNTIME_LABELS: Record<AcpRuntimeId, string> = {
  antigravity: 'Antigravity',
  'claude-acp': 'Claude Code',
  'codex-acp': 'Codex',
  'mistral-acp': 'Mistral Vibe',
}

export type AcpLoginMode = 'code' | 'browser'

export interface AcpLoginStart {
  loginId: string
  mode: AcpLoginMode
  authUrl: string
  /** Displayed for device-code flows (e.g. Codex `codex login --device-auth`). */
  userCode?: string
}

export type AcpLoginCompleteResult = { pending: true } | AcpConnectionView

export function isAcpRuntime(value: unknown): value is AcpRuntimeId {
  return typeof value === 'string' && (ACP_RUNTIMES as readonly string[]).includes(value)
}

export const ACP_RUN_TIMEOUT_MS = 30 * 60_000
export const ACP_TEXT_LIMIT = 100_000
export const acpProfileKeySchema = z.string().regex(/^(?:instance|user_[a-f0-9]{64})$/)

const acpChoiceSchema = z.object({ id: z.string().min(1).max(120), name: z.string().max(200) })
export const acpCatalogSchema = z.object({
  model: z.string().max(120),
  models: z.array(acpChoiceSchema).max(100),
  effort: z.string().max(120).optional(),
  efforts: z.array(acpChoiceSchema).max(30),
})
export type AcpCatalog = z.infer<typeof acpCatalogSchema>
const toolStatus = z.enum(['pending', 'in_progress', 'completed', 'failed'])
const acpPayloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().max(4000) }),
  z.object({ kind: z.literal('tool'), id: z.string().max(200), status: toolStatus, title: z.string().max(100) }),
  z.object({
    kind: z.literal('plan'),
    entries: z.array(z.object({ text: z.string().max(200), status: toolStatus })).max(30),
  }),
  z.object({ kind: z.literal('config'), catalog: acpCatalogSchema }),
  z.object({
    kind: z.literal('result'),
    success: z.boolean(),
    text: z.string().max(ACP_TEXT_LIMIT),
    fromDoop: z.boolean().optional(),
  }),
])
export type AcpPayload = z.infer<typeof acpPayloadSchema>
export const acpEventSchema = z.object({
  version: z.literal(1),
  runId: z.uuid(),
  sequence: z.number().int().positive().max(20_000),
  payload: acpPayloadSchema,
})
export type AcpEvent = z.infer<typeof acpEventSchema>

export const acpJobSchema = z
  .object({
    id: z.uuid(),
    profileKey: acpProfileKeySchema,
    generation: z.uuid(),
    token: z.string().regex(/^[a-f0-9]{64}$/),
    prompt: z.string().min(1).max(500_000),
    system: z.string().min(1).max(500_000),
    maxTurns: z.number().int().min(1).max(200),
    toolNames: z
      .array(
        z
          .string()
          .regex(/^[A-Za-z0-9_-]+$/)
          .max(128),
      )
      .max(500),
    model: z.string().max(120).optional(),
    effort: z.string().max(120).optional(),
  })
  .strict()
export type AcpJob = z.infer<typeof acpJobSchema>

export interface AcpConnectionView {
  runtime: AcpRuntimeId
  configured: boolean
  online: boolean
  activeRuns: number
  maxConcurrent: number
  enabled: boolean
  /** True when this runtime is the instance-wide default (Admin view). */
  isDefault?: boolean
  state: 'disconnected' | 'ready' | 'unavailable'
  loginPending: boolean
  model?: string
  effort?: string
  /** Instance-wide model allowlist (null/absent = all advertised models allowed). */
  allowedModels?: string[] | null
  /** Instance-wide maximum thinking level (null/absent = no cap). */
  maxEffort?: string | null
  catalog?: AcpCatalog
  checkedAt?: number
}

/** Shared transient snapshot. Final replies keep using the task's persisted reply. */
export interface AcpProgress {
  runId: string
  sequence: number
  text: string
  tools: { id: string; title: string; status: z.infer<typeof toolStatus> }[]
  plan: { text: string; status: z.infer<typeof toolStatus> }[]
  model?: string
  terminal: boolean
}

/** Old streams never replace a newer snapshot; callers reset explicitly when a new run starts. */
export function applyAcpEvent(previous: AcpProgress | undefined, event: AcpEvent): AcpProgress | undefined {
  if (previous && (previous.runId !== event.runId || previous.sequence >= event.sequence || previous.terminal))
    return previous
  const next: AcpProgress = {
    ...(previous ?? { runId: event.runId, text: '', tools: [], plan: [], terminal: false }),
    sequence: event.sequence,
  }
  const payload = event.payload
  if (payload.kind === 'text') next.text = (next.text + payload.text).slice(-ACP_TEXT_LIMIT)
  if (payload.kind === 'tool')
    next.tools = [
      ...next.tools.filter((tool) => tool.id !== payload.id),
      { id: payload.id, title: payload.title, status: payload.status },
    ].slice(-100)
  if (payload.kind === 'plan') next.plan = payload.entries
  if (payload.kind === 'config') next.model = payload.catalog.model
  if (payload.kind === 'result') next.terminal = true
  return next
}
