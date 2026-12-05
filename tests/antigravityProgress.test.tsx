// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AgentTask, TaskFeedback } from '../shared/types'
const state = vi.hoisted(() => ({ tasks: [] as AgentTask[], feedback: [] as TaskFeedback[] }))
vi.mock('../src/lib/store', () => ({ useStore: (select: (value: typeof state) => unknown) => select(state) }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'alice' } } }) } }))
vi.mock('../src/components/AgentIcon', () => ({ AgentIcon: () => null }))
import { AgentChat } from '../src/components/AgentChat'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('renders escaped streamed progress and tool status, then replaces it with the persisted final reply', async () => {
  const task: AgentTask = {
    id: 'card',
    agentName: 'Doop',
    color: '#000',
    status: 'Draw a frame',
    startedAt: 1,
    queuedBy: 'Alice',
    queuedByUserId: 'alice',
    claimedAt: 2,
    reply: 'stale previous answer',
    acpProgress: {
      runId: 'run',
      sequence: 2,
      text: '<img src=x> [untrusted](https://example.test)',
      terminal: false,
      model: 'opaque/model',
      plan: [{ text: 'Inspect the frame', status: 'in_progress' }],
      tools: [{ id: 'tool', title: 'Tool', status: 'completed' }],
    },
  }
  state.tasks = [task]
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<AgentChat />))
    expect(container.textContent).toContain('<img src=x>')
    expect(container.querySelector('img, a')).toBeNull()
    expect(container.textContent).toContain('opaque/model')
    expect(container.textContent).toContain('Inspect the frame')
    expect(container.textContent).toContain('Tool · Completed')
    expect(container.textContent).not.toContain('stale previous answer')
    state.tasks = [{ ...task, endedAt: 3, reply: 'Final persisted answer' }]
    await act(async () => root.render(<AgentChat />))
    expect(container.textContent).toContain('Final persisted answer')
    expect(container.textContent).not.toContain('<img src=x>')
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})
