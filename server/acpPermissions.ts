import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'
import type { AcpRuntimeId } from '../shared/acp.ts'

function metaObject(toolCall: RequestPermissionRequest['toolCall']): Record<string, unknown> | undefined {
  const meta = (toolCall as { _meta?: unknown })._meta
  return meta && typeof meta === 'object' ? (meta as Record<string, unknown>) : undefined
}

function claudeToolName(toolCall: RequestPermissionRequest['toolCall']): string | undefined {
  const meta = metaObject(toolCall)
  const cc = meta?.claudeCode
  if (cc && typeof cc === 'object' && 'toolName' in cc && typeof (cc as { toolName?: unknown }).toolName === 'string')
    return (cc as { toolName: string }).toolName
  return undefined
}

function vibeToolName(toolCall: RequestPermissionRequest['toolCall']): string | undefined {
  const meta = metaObject(toolCall)
  return typeof meta?.tool_name === 'string' ? meta.tool_name : undefined
}

function isCodexMcpApproval(toolCall: RequestPermissionRequest['toolCall'], tools: readonly string[]): boolean {
  const meta = metaObject(toolCall)
  // Codex's McpToolReporter emits title `doop: <tool>` (with `_meta.is_mcp_tool_call: true`)
  // and ElicitationReporter emits `MCP tool call approval` with rawInput.serverName === 'doop'.
  if (tools.some((name) => toolCall.title === `doop: ${name}` || toolCall.title === `MCP ${name} on doop`)) {
    return toolCall.kind !== 'edit' && toolCall.kind !== 'read' && toolCall.kind !== 'search'
  }
  const rawInput = (toolCall as { rawInput?: unknown }).rawInput
  const serverName =
    rawInput && typeof rawInput === 'object' && 'serverName' in rawInput
      ? (rawInput as { serverName?: unknown }).serverName
      : undefined
  if (serverName === 'doop' && (meta?.is_mcp_tool_call === true || toolCall.title === 'MCP tool call approval')) {
    return true
  }
  return false
}

/** One-call permission handshake for verified Doop MCP tools inside an isolated session.
 * The authenticated run endpoint independently authorizes every actual tool invocation. */
export function doopPermission(
  request: RequestPermissionRequest,
  sessionId: string,
  tools: readonly string[],
  runtime: AcpRuntimeId = 'antigravity',
): RequestPermissionResponse | undefined {
  const { toolCall } = request
  if (request.sessionId !== sessionId || toolCall.locations?.length) return undefined
  let matched = false
  if (runtime === 'claude-acp') {
    const metaTool = claudeToolName(toolCall)
    matched = tools.some(
      (name) =>
        metaTool === `mcp__doop__${name}` ||
        toolCall.title === `mcp__doop__${name}` ||
        toolCall.title === `doop: ${name}`,
    )
  } else if (runtime === 'codex-acp') {
    matched = isCodexMcpApproval(toolCall, tools)
  } else if (runtime === 'mistral-acp') {
    const metaTool = vibeToolName(toolCall)
    matched =
      toolCall.kind === 'other' &&
      tools.some(
        (name) =>
          metaTool === `doop_${name}` ||
          metaTool === `mcp_doop_${name}` ||
          toolCall.title === `doop_${name}` ||
          toolCall.title === `doop: ${name}`,
      )
  } else {
    matched = toolCall.kind === 'other' && tools.some((name) => toolCall.title === `Run mcp_doop_${name}`)
  }
  if (!matched) return undefined
  const allow = request.options.find((option) => option.kind === 'allow_once')
  return allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : undefined
}
