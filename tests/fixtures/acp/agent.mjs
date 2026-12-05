import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { residentFixture } from './resident.mjs'

const scenario = process.argv[2] ?? 'normal'
if (process.argv[3]?.endsWith('.workspace')) writeFileSync(process.argv[3], process.cwd())
let writes = Promise.resolve()
const send = (message) => {
  const line = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
  if (scenario === 'split') {
    writes = writes.then(async () => {
      process.stdout.write(line.slice(0, 7))
      await delay(5)
      process.stdout.write(line.slice(7))
    })
  } else process.stdout.write(line)
}
const result = (id, value) => send({ id, result: value })
const update = (value) => send({ method: 'session/update', params: { sessionId: 'session', update: value } })
let promptId
let sessionRequest
const configOptions = [
  {
    id: 'm',
    category: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'model-a',
    options: [{ value: 'model-a', name: 'Model A' }],
  },
  {
    id: 'e',
    category: 'thought_level',
    name: 'Thinking',
    type: 'select',
    currentValue: 'high',
    options: [{ value: 'high', name: 'High' }],
  },
]
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    if (scenario === 'hang') return
    if (scenario === 'oversized') return process.stdout.write('x'.repeat(2_000_000))
    if (scenario === 'malformed') {
      process.stdout.write('not json\n')
      return process.exit(1)
    }
    return result(message.id, {
      protocolVersion: scenario === 'version' ? 99 : 1,
      agentInfo: { name: 'fixture', version: '1.5.24' },
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    })
  }
  if (message.method === 'session/new') {
    if (scenario === 'auth') return send({ id: message.id, error: { code: -32000, message: 'secret auth details' } })
    sessionRequest = message.params
    return result(message.id, { sessionId: 'session', configOptions })
  }
  if (message.method === 'session/set_config_option') return result(message.id, { configOptions })
  if (message.method === 'session/prompt') {
    promptId = message.id
    if (scenario === 'resident') {
      void residentFixture(message.params.prompt, sessionRequest, update).then(
        () => result(message.id, { stopReason: 'end_turn' }),
        (error) => {
          appendFileSync(process.argv[3], error.message + '\n')
          send({ id: message.id, error: { code: -32000, message: error.message } })
        },
      )
      return
    }
    if (scenario === 'harness') {
      let agent = null
      try {
        agent = readFileSync('.agents/agents/doop.md', 'utf8')
      } catch {
        /* claude-acp does not write an Antigravity agent markdown file */
      }
      update({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: JSON.stringify({
            prompt: message.params.prompt,
            system: sessionRequest._meta,
            mcp: sessionRequest.mcpServers,
            agent,
            env: process.env,
          }),
        },
      })
      return result(message.id, { stopReason: 'end_turn' })
    }
    if (scenario === 'eof') return process.exit(1)
    if (scenario === 'child') {
      const child = spawn(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000)'],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      )
      child.stdout.once('data', () => {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(child.pid) } })
        result(message.id, { stopReason: 'end_turn' })
      })
      return
    }
    if (scenario === 'cancel') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'started' } })
      return
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } })
    return send({
      id: 'permission',
      method: 'session/request_permission',
      params: {
        sessionId: 'session',
        toolCall:
          scenario === 'mcp-permission'
            ? { toolCallId: 'tool', title: 'Run mcp_doop_read_canvas', kind: 'other' }
            : { toolCallId: 'tool', title: 'Untrusted title' },
        options:
          scenario === 'mcp-permission'
            ? [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }]
            : [{ optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      },
    })
  }
  if (message.id === 'permission') {
    if (scenario === 'mcp-permission')
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(message.result) } })
    update({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Read canvas', kind: 'read', status: 'completed' })
    return result(promptId, { stopReason: 'end_turn' })
  }
  if (message.method === 'session/cancel') return result(promptId, { stopReason: 'cancelled' })
  if (message.id !== undefined) result(message.id, {})
})
