import type { SessionConfigOption, SessionUpdate } from '@agentclientprotocol/sdk'
import { createHash } from 'node:crypto'
import { ACP_TEXT_LIMIT, acpCatalogSchema, type AcpCatalog, type AcpEvent, type AcpPayload } from '../shared/acp.ts'

export function configChoices(option: SessionConfigOption | undefined) {
  return option?.type === 'select'
    ? option.options.flatMap((entry) => ('group' in entry ? entry.options : [entry]))
    : []
}

/** Display only model/thinking selectors. Permission-mode controls remain host-owned. */
export function acpCatalog(options: SessionConfigOption[]): AcpCatalog {
  const model = options.find((option) => option.category === 'model' && option.type === 'select')
  const effort = options.find((option) => option.category === 'thought_level' && option.type === 'select')
  return acpCatalogSchema.parse({
    model: model?.type === 'select' ? model.currentValue : '',
    models: configChoices(model).map(({ value, name }) => ({ id: value, name })),
    ...(effort?.type === 'select' ? { effort: effort.currentValue } : {}),
    efforts: configChoices(effort).map(({ value, name }) => ({ id: value, name })),
  })
}

function humanizeToolName(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').trim()
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}`.slice(0, 100) : 'Tool'
}

function extractMetaToolName(update: SessionUpdate): string | undefined {
  const meta = (update as { _meta?: unknown })._meta
  if (!meta || typeof meta !== 'object') return undefined
  if ('claudeCode' in meta) {
    const cc = (meta as { claudeCode?: unknown }).claudeCode
    if (cc && typeof cc === 'object' && 'toolName' in cc && typeof (cc as { toolName?: unknown }).toolName === 'string')
      return (cc as { toolName: string }).toolName
  }
  if ('tool_name' in meta && typeof (meta as { tool_name?: unknown }).tool_name === 'string')
    return (meta as { tool_name: string }).tool_name
  return undefined
}

/** Map an ACP tool title only if it exactly matches a known Doop MCP tool in the run's allowlist. */
function safeToolTitle(
  rawTitle: string | null | undefined,
  allowedTools: ReadonlySet<string>,
  metaTool?: string,
): string {
  if (!allowedTools.size) return 'Tool'
  for (const candidate of [metaTool, rawTitle]) {
    if (!candidate) continue
    const match = /^(?:Run\s+)?(?:mcp_doop_|mcp__doop__|doop_|doop:\s*)?([A-Za-z0-9_-]+)$/.exec(candidate.trim())
    const name = match?.[1]
    if (name && allowedTools.has(name)) return humanizeToolName(name)
  }
  return 'Tool'
}

/** ACP data is untrusted. Never project reasoning, arguments, results, locations or arbitrary tool titles. */
export function createAcpProjection(
  runId: string,
  secrets: string[],
  emit: (event: AcpEvent) => void,
  allowedTools: readonly string[] = [],
) {
  const toolAllowlist = new Set(allowedTools)
  const toolTitles = new Map<string, string>()
  let sequence = 0
  let terminal = false
  let text = ''
  let pending = ''
  const redact = (value: string) =>
    secrets.filter(Boolean).reduce((result, secret) => result.replaceAll(secret, '[redacted]'), value)
  const hold = Math.max(0, ...secrets.map((secret) => secret.length - 1))
  const send = (payload: AcpPayload) => {
    if (!terminal && sequence < 19_999) emit({ version: 1, runId, sequence: ++sequence, payload })
  }
  const flush = (final: boolean) => {
    const length = Math.max(0, pending.length - (final ? 0 : hold))
    // Keep a partial secret in the buffer until its entire value can be redacted.
    let end = length
    for (const secret of secrets.filter(Boolean)) {
      const start = pending.lastIndexOf(secret, length)
      if (start >= 0 && start < end && start + secret.length > end) end = start
    }
    const safe = redact(pending.slice(0, end)).slice(0, ACP_TEXT_LIMIT - text.length)
    pending = pending.slice(end)
    text += safe
    for (let offset = 0; offset < safe.length; offset += 4000)
      send({ kind: 'text', text: safe.slice(offset, offset + 4000) })
  }
  return {
    text: () => text + redact(pending).slice(0, ACP_TEXT_LIMIT - text.length),
    catalog: (catalog: AcpCatalog) => send({ kind: 'config', catalog }),
    update(update: SessionUpdate) {
      if (terminal) return
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        pending += update.content.text.slice(0, Math.max(0, ACP_TEXT_LIMIT - text.length - pending.length))
        flush(false)
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const id = createHash('sha256').update(update.toolCallId).digest('hex').slice(0, 24)
        const candidate = safeToolTitle(update.title, toolAllowlist, extractMetaToolName(update))
        if (candidate !== 'Tool' || !toolTitles.has(id)) toolTitles.set(id, candidate)
        if (update.status)
          send({
            kind: 'tool',
            id,
            title: toolTitles.get(id) ?? 'Tool',
            status: update.status,
          })
      } else if (update.sessionUpdate === 'plan') {
        send({
          kind: 'plan',
          entries: update.entries
            .slice(0, 30)
            .map((entry) => ({ text: redact(entry.content).slice(0, 200), status: entry.status })),
        })
      } else if (update.sessionUpdate === 'config_option_update') {
        send({ kind: 'config', catalog: acpCatalog(update.configOptions) })
      }
    },
    finish(result: { success: boolean; text: string; fromDoop?: boolean }) {
      if (terminal) return
      flush(true)
      // Reserve the last sequence for the single terminal result.
      emit({
        version: 1,
        runId,
        sequence: ++sequence,
        payload: { kind: 'result', ...result, text: redact(result.text).slice(0, ACP_TEXT_LIMIT) },
      })
      terminal = true
    },
  }
}
