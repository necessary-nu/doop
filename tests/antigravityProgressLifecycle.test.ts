import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AcpEvent } from '../shared/acp.ts'

vi.mock('../server/db/persist.ts', () => ({
  saveTask: () => {},
  saveFeedback: () => {},
  saveComment: () => {},
  saveActivity: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
  saveCanvas: () => {},
  refreshAssetRefs: () => {},
  saveFrame: () => {},
}))

const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')

describe('harnessProgress lifecycle', () => {
  let canvasId: string
  const broadcasts: { canvasId: string; message: unknown }[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    broadcasts.length = 0
    actions.wire(
      (id, message) => broadcasts.push({ canvasId: id, message }),
      () => {},
    )
    actions.hydrateLogs({
      tasks: new Map(),
      feedback: new Map(),
      comments: new Map(),
      activity: new Map(),
      decisions: new Map(),
      proposals: new Map(),
    })
    canvasId = store.createCanvas('progress lifecycle', 'alice').id
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const textEvent = (runId: string, sequence: number, text: string): AcpEvent => ({
    version: 1,
    runId,
    sequence,
    payload: { kind: 'text', text },
  })

  it('flushes throttled bursts on the trailing edge and clears acpProgress on completion', () => {
    const card = actions.addQueuedCard(canvasId, 'Draw a card', 'alice')!
    broadcasts.length = 0
    const onProgress = actions.harnessProgress(canvasId, [card.id], [])
    const runId = randomUUID()

    onProgress(textEvent(runId, 1, 'Hello'))
    expect(broadcasts).toHaveLength(1)

    // Arrives within the 250ms throttle window — must still flush after the window expires.
    vi.advanceTimersByTime(50)
    onProgress(textEvent(runId, 2, ' world'))
    expect(broadcasts).toHaveLength(1)

    vi.advanceTimersByTime(250)
    expect(broadcasts).toHaveLength(2)
    expect(card.acpProgress?.text).toBe('Hello world')

    actions.completeCard(canvasId, card.id)
    expect(card.acpProgress).toBeUndefined()
  })

  it('ignores late progress events after a card is stopped and clears acpProgress on fail and retry', () => {
    const card = actions.addQueuedCard(canvasId, 'Draw a card', 'alice')!
    const onProgress = actions.harnessProgress(canvasId, [card.id], [])
    const runId = randomUUID()

    onProgress(textEvent(runId, 1, 'Starting'))
    expect(card.acpProgress?.text).toBe('Starting')

    actions.stopCard(canvasId, card.id, 'alice')
    expect(card.failedAt).toBeTruthy()
    expect(card.acpProgress).toBeUndefined()

    broadcasts.length = 0
    onProgress(textEvent(runId, 2, ' late chunk'))
    onProgress({ version: 1, runId, sequence: 3, payload: { kind: 'result', success: false, text: 'stopped' } })
    vi.advanceTimersByTime(500)
    expect(card.acpProgress).toBeUndefined()
    expect(broadcasts).toHaveLength(0)

    actions.retryCard(canvasId, card.id, 'alice')
    expect(card.acpProgress).toBeUndefined()
  })
})
