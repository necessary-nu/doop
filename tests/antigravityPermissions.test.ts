import { expect, it } from 'vitest'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { doopPermission } from '../server/acpPermissions.ts'
const request: RequestPermissionRequest = {
  sessionId: 'session',
  toolCall: { toolCallId: 'tool', kind: 'other', title: 'Run mcp_doop_create_frame' },
  options: [
    { optionId: 'once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: 'Always', kind: 'allow_always' },
  ],
}
it('allows one invocation only for the current session and a dispatcher-listed Doop tool', () => {
  expect(doopPermission(request, 'session', ['create_frame'])).toEqual({
    outcome: { outcome: 'selected', optionId: 'once' },
  })
  expect(doopPermission(request, 'old', ['create_frame'])).toBeUndefined()
  expect(doopPermission(request, 'session', ['screenshot_frame'])).toBeUndefined()
  expect(doopPermission({ ...request, options: request.options.slice(1) }, 'session', ['create_frame'])).toBeUndefined()
  expect(
    doopPermission({ ...request, toolCall: { ...request.toolCall, title: 'Run mcp_doop_fixture-note' } }, 'session', [
      'fixture-note',
    ]),
  ).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
})
it('allows Claude Code ACP Doop MCP tool requests via _meta.claudeCode.toolName or title', () => {
  const claudeReq: RequestPermissionRequest = {
    sessionId: 'session',
    toolCall: {
      toolCallId: 'tool',
      kind: 'other',
      title: 'doop: create_frame',
      _meta: { claudeCode: { toolName: 'mcp__doop__create_frame' } },
    },
    options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
  }
  expect(doopPermission(claudeReq, 'session', ['create_frame'], 'claude-acp')).toEqual({
    outcome: { outcome: 'selected', optionId: 'once' },
  })
  // Non-Doop tool in Claude Code ACP must be denied
  expect(
    doopPermission(
      {
        ...claudeReq,
        toolCall: {
          ...claudeReq.toolCall,
          title: 'Bash',
          _meta: { claudeCode: { toolName: 'Bash' } },
        },
      },
      'session',
      ['create_frame'],
      'claude-acp',
    ),
  ).toBeUndefined()
  // Antigravity must not accept Claude Code double-underscore prefix
  expect(doopPermission(claudeReq, 'session', ['create_frame'], 'antigravity')).toBeUndefined()
})
it('allows Codex ACP and Mistral Vibe ACP Doop MCP tool calls while denying shell/file approvals', () => {
  const codexMcp: RequestPermissionRequest = {
    sessionId: 'session',
    toolCall: {
      toolCallId: 'tool',
      kind: 'execute',
      title: 'doop: create_frame',
      _meta: { is_mcp_tool_call: true },
    },
    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
  }
  expect(doopPermission(codexMcp, 'session', ['create_frame'], 'codex-acp')).toEqual({
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  })
  // Codex shell commands must be denied
  expect(
    doopPermission(
      {
        ...codexMcp,
        toolCall: { toolCallId: 'tool', kind: 'execute', title: 'Run rm -rf /' },
      },
      'session',
      ['create_frame'],
      'codex-acp',
    ),
  ).toBeUndefined()

  const vibeMcp: RequestPermissionRequest = {
    sessionId: 'session',
    toolCall: {
      toolCallId: 'tool',
      kind: 'other',
      title: 'doop_create_frame',
      _meta: { tool_name: 'doop_create_frame' },
    },
    options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
  }
  expect(doopPermission(vibeMcp, 'session', ['create_frame'], 'mistral-acp')).toEqual({
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  })
  // Vibe bash tool must be denied
  expect(
    doopPermission(
      {
        ...vibeMcp,
        toolCall: { toolCallId: 'tool', kind: 'execute', title: 'bash', _meta: { tool_name: 'bash' } },
      },
      'session',
      ['create_frame'],
      'mistral-acp',
    ),
  ).toBeUndefined()
})
it.each([
  'Run mcp_other_create_frame',
  'Run mcp_doop_create_frame; command(pwd)',
  'create_frame',
  'Run mcp_doop_create_frame_extra',
])('denies unrecognized permission %s', (title) => {
  expect(
    doopPermission({ ...request, toolCall: { ...request.toolCall, title } }, 'session', ['create_frame']),
  ).toBeUndefined()
})
it('denies execution and file-location requests even with a matching title', () => {
  expect(
    doopPermission({ ...request, toolCall: { ...request.toolCall, kind: 'execute' } }, 'session', ['create_frame']),
  ).toBeUndefined()
  expect(
    doopPermission({ ...request, toolCall: { ...request.toolCall, locations: [{ path: '/tmp/file' }] } }, 'session', [
      'create_frame',
    ]),
  ).toBeUndefined()
})
