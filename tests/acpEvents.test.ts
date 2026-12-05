import { describe, expect, it } from 'vitest'
import { acpEventSchema, applyAcpEvent, type AcpEvent } from '../shared/acp.ts'
import { acpCatalog, createAcpProjection } from '../server/acpEvents.ts'

const runId = '1b088126-e936-4339-8c2a-e0593b629865'
describe('ACP event projection', () => {
  it('ignores reasoning and raw tool data, bounds text and redacts run secrets', () => {
    const events: AcpEvent[] = []
    const projection = createAcpProjection(runId, ['secret-token'], (event) => events.push(event))
    projection.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private reasoning' } })
    projection.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello secret-token' } })
    projection.update({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool',
      title: '/private/secret',
      rawInput: { token: 'secret-token' },
      rawOutput: 'private result',
      status: 'pending',
      kind: 'execute',
    })
    expect(events.map((event) => event.payload)).toEqual([
      { kind: 'text', text: 'hello ' },
      { kind: 'tool', id: expect.stringMatching(/^[a-f0-9]{24}$/), title: 'Tool', status: 'pending' },
    ])

    // Known Doop MCP tools in the run allowlist produce readable titles without leaking raw args.
    const labeled: AcpEvent[] = []
    const withTools = createAcpProjection(runId, [], (event) => labeled.push(event), ['screenshot_frame'])
    withTools.update({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Run mcp_doop_screenshot_frame',
      status: 'in_progress',
      kind: 'other',
    })
    withTools.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
    })
    withTools.update({
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      title: 'doop: screenshot_frame',
      _meta: { claudeCode: { toolName: 'mcp__doop__screenshot_frame' } },
      status: 'in_progress',
      kind: 'other',
    })
    expect(labeled.map((event) => event.payload)).toEqual([
      { kind: 'tool', id: expect.stringMatching(/^[a-f0-9]{24}$/), title: 'Screenshot frame', status: 'in_progress' },
      { kind: 'tool', id: expect.stringMatching(/^[a-f0-9]{24}$/), title: 'Screenshot frame', status: 'completed' },
      { kind: 'tool', id: expect.stringMatching(/^[a-f0-9]{24}$/), title: 'Screenshot frame', status: 'in_progress' },
    ])
    for (const event of events) expect(acpEventSchema.safeParse(event).success).toBe(true)
    projection.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x'.repeat(110_000) } })
    expect(projection.text().length).toBeLessThanOrEqual(100_000)
    expect(events.every((event) => event.payload.kind !== 'text' || event.payload.text.length <= 4000)).toBe(true)
    expect(JSON.stringify(events)).not.toContain('secret-token')
    expect(projection.text()).toContain('[redacted]')
    projection.finish({ success: true, text: 'Done' })
    const count = events.length
    projection.finish({ success: false, text: 'Late failure' })
    projection.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } })
    expect(events).toHaveLength(count)
  })

  it('merges tools by ID and rejects duplicate, stale and post-terminal updates', () => {
    const event: AcpEvent = {
      version: 1,
      runId,
      sequence: 1,
      payload: { kind: 'tool', id: 'tool', title: 'Tool', status: 'pending' },
    }
    const first = applyAcpEvent(undefined, event)!
    const second = applyAcpEvent(first, {
      ...event,
      sequence: 2,
      payload: { ...event.payload, kind: 'tool', id: 'tool', title: 'Tool', status: 'completed' },
    })!
    expect(second.tools).toHaveLength(1)
    expect(second.tools[0]?.status).toBe('completed')
    expect(applyAcpEvent(second, event)).toBe(second)
    expect(applyAcpEvent(second, { ...event, sequence: 3, runId: 'other' })).toBe(second)
    const done = applyAcpEvent(second, {
      ...event,
      sequence: 3,
      payload: { kind: 'result', success: true, text: 'Done' },
    })!
    expect(applyAcpEvent(done, { ...event, sequence: 4 })).toBe(done)
  })

  it('keeps opaque catalog IDs and flattens groups while excluding permission modes', () => {
    expect(
      acpCatalog([
        {
          id: 'models',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'opaque/model',
          options: [{ group: 'vendor', name: 'Vendor', options: [{ value: 'opaque/model', name: 'Model A' }] }],
        },
        {
          id: 'thinking',
          name: 'Thinking',
          category: 'thought_level',
          type: 'select',
          currentValue: 'opaque/effort',
          options: [{ value: 'opaque/effort', name: 'High' }],
        },
        {
          id: 'mode',
          name: 'Permissions',
          category: 'mode',
          type: 'select',
          currentValue: 'auto',
          options: [{ value: 'auto', name: 'Auto' }],
        },
      ]),
    ).toEqual({
      model: 'opaque/model',
      models: [{ id: 'opaque/model', name: 'Model A' }],
      effort: 'opaque/effort',
      efforts: [{ id: 'opaque/effort', name: 'High' }],
    })
  })
})
