import { describe, expect, it } from 'vitest'
import { methods, type SessionNotification } from '@agentclientprotocol/sdk'
import { withAcpProcess } from '../server/acpClient.ts'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('./fixtures/acp/agent.mjs', import.meta.url))
const options = (scenario = 'normal') => ({
  command: process.execPath,
  args: [fixture, scenario],
  cwd: process.cwd(),
  env: {},
  timeoutMs: 3000,
  handshakeTimeoutMs: 2000,
  shutdownGraceMs: 50,
})

describe('ACP subprocess client', () => {
  it.each(['normal', 'split'])(
    'handles %s stdio and permission requests while a prompt is pending',
    async (scenario) => {
      const updates: SessionNotification[] = []
      let permissions = 0
      const result = await withAcpProcess(
        {
          ...options(scenario),
          onUpdate: (event) => updates.push(event),
          onPermission: () => {
            permissions++
            return { outcome: { outcome: 'selected', optionId: 'reject' } }
          },
        },
        async ({ agent, setSessionId }) => {
          const session = await agent.request(methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] })
          setSessionId(session.sessionId)
          return agent.request(methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'Hello' }],
          })
        },
      )
      expect(result.stopReason).toBe('end_turn')
      expect(permissions).toBe(1)
      expect(updates.map((event) => event.update.sessionUpdate)).toEqual(['agent_message_chunk', 'tool_call'])
    },
  )

  it.each(['version', 'oversized', 'malformed', 'hang'])(
    'rejects %s initialization with bounded cleanup',
    async (scenario) => {
      await expect(
        withAcpProcess({ ...options(scenario), handshakeTimeoutMs: 150 }, async () => true),
      ).rejects.toThrow()
    },
  )

  it('rejects a missing executable without an unhandled process error', async () => {
    await expect(
      withAcpProcess({ ...options(), command: '/missing-doop-acp-agent' }, async () => true),
    ).rejects.toThrow('could not start')
  })

  it('stops a prompt when its parent is aborted', async () => {
    const controller = new AbortController()
    await expect(
      withAcpProcess(
        {
          ...options('cancel'),
          signal: controller.signal,
          onUpdate: () => controller.abort(),
        },
        async ({ agent, setSessionId }) => {
          const session = await agent.request(methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] })
          setSessionId(session.sessionId)
          return agent.request(methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'Wait' }],
          })
        },
      ),
    ).rejects.toThrow('cancelled')
  })

  it('cancels while handling a permission request without hanging the pending prompt', async () => {
    const controller = new AbortController()
    await expect(
      withAcpProcess(
        {
          ...options(),
          signal: controller.signal,
          onPermission: () => {
            controller.abort()
            return { outcome: { outcome: 'selected', optionId: 'reject' } }
          },
        },
        async ({ agent, setSessionId }) => {
          const session = await agent.request(methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] })
          setSessionId(session.sessionId)
          return agent.request(methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'Wait' }],
          })
        },
      ),
    ).rejects.toThrow('cancelled')
  })

  it('lets cancellation win when the prompt result and parent stop race', async () => {
    const controller = new AbortController()
    await expect(
      withAcpProcess({ ...options(), signal: controller.signal }, async ({ agent, setSessionId }) => {
        const session = await agent.request(methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] })
        setSessionId(session.sessionId)
        const response = await agent.request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'Finish' }],
        })
        controller.abort()
        return response
      }),
    ).rejects.toThrow('cancelled')
  })

  it('fails if the process exits before answering the prompt', async () => {
    await expect(
      withAcpProcess(options('eof'), async ({ agent }) =>
        agent.request(methods.agent.session.prompt, {
          sessionId: 'session',
          prompt: [{ type: 'text', text: 'Hello' }],
        }),
      ),
    ).rejects.toThrow()
  })

  it.skipIf(process.platform === 'win32')('terminates child processes when a completed session is closed', async () => {
    let pid = 0
    await withAcpProcess(
      {
        ...options('child'),
        onUpdate: ({ update }) => {
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
            pid = Number(update.content.text)
        },
      },
      async ({ agent }) =>
        agent.request(methods.agent.session.prompt, {
          sessionId: 'session',
          prompt: [{ type: 'text', text: 'Hello' }],
        }),
    )
    expect(pid).toBeGreaterThan(0)
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0)
          return false
        } catch {
          return true
        }
      })
      .toBe(true)
  })
})
