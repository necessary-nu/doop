import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types'
import type { IntegrationEdit } from '../src/lib/history'

/* An integration package's own writes in the canvas's undo history
   (`beginIntegrationEdit`, spec: integration packages, Client API): undo and redo
   call the package's functions, awaited, each step discrete among the
   editor's own, and a step goes into the history its change began in alone. */

const api = vi.hoisted(() => ({ updateFrame: vi.fn(), createFrame: vi.fn(), deleteFrame: vi.fn() }))
vi.mock('../src/lib/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
const { useStore } = await import('../src/lib/store')
const { beginIntegrationEdit, clearHistory, deleteFrameTracked, recordUpdate, trackSave, undo, redo } =
  await import('../src/lib/history')

/** A change that began and landed at once. */
const recordIntegration = (edit: IntegrationEdit) => beginIntegrationEdit()(edit)

const frame: Frame = {
  id: 'f',
  canvasId: 'c',
  name: 'Home',
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html: '<p>one</p>',
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
}
const canvas = { id: 'c', name: 'Design', frames: [frame], createdAt: 0, updatedAt: 0 } satisfies Canvas

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => (resolve = res))
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearHistory()
  useStore.setState({ notice: null })
  useStore.getState().setCanvas(structuredClone(canvas))
  api.updateFrame.mockImplementation(async (id: string, patch: Partial<Frame>) => ({ ...frame, id, ...patch }))
})

it('calls the package’s undo and redo, one step each time', async () => {
  const calls: string[] = []
  recordIntegration({ undo: () => void calls.push('undo'), redo: () => void calls.push('redo') })
  await undo()
  expect(calls).toEqual(['undo'])
  /* nothing older to undo */
  await undo()
  expect(calls).toEqual(['undo'])
  await redo()
  expect(calls).toEqual(['undo', 'redo'])
  await undo()
  expect(calls).toEqual(['undo', 'redo', 'undo'])
})

it('waits for an asynchronous undo before the next step runs', async () => {
  const unlinked = deferred()
  const calls: string[] = []
  recordUpdate('f', { html: '<p>one</p>' }, { html: '<p>two</p>' }, true)
  recordIntegration({
    undo: async () => {
      calls.push('unlink')
      await unlinked.promise
      calls.push('unlinked')
    },
    redo: () => void calls.push('link'),
  })
  const first = undo()
  /* pressed again while the package's undo runs: ignored, as for any step in flight */
  await undo()
  expect(api.updateFrame).not.toHaveBeenCalled()
  unlinked.resolve()
  await first
  expect(calls).toEqual(['unlink', 'unlinked'])
  await undo()
  expect(api.updateFrame).toHaveBeenCalledWith('f', { html: '<p>one</p>' })
  await redo()
  await redo()
  expect(calls).toEqual(['unlink', 'unlinked', 'link'])
})

it('stays a step of its own beside the editor’s edits', async () => {
  const calls: string[] = []
  recordUpdate('f', { name: 'Home' }, { name: 'Start' })
  recordIntegration({ undo: () => void calls.push('undo'), redo: () => void calls.push('redo') })
  /* an edit right after, within the coalescing window, is not folded into either */
  recordUpdate('f', { name: 'Start' }, { name: 'Landing' })
  await undo()
  expect(api.updateFrame).toHaveBeenLastCalledWith('f', { name: 'Start' })
  expect(calls).toEqual([])
  await undo()
  expect(calls).toEqual(['undo'])
  await undo()
  expect(api.updateFrame).toHaveBeenLastCalledWith('f', { name: 'Home' })
})

it('says which step failed, and drops it', async () => {
  const link = vi.fn()
  recordIntegration({ label: 'Link to ENG-42', undo: () => Promise.reject(new Error('offline')), redo: link })
  await undo()
  expect(useStore.getState().notice?.text).toBe('Couldn’t undo “Link to ENG-42”')
  await redo()
  expect(link).not.toHaveBeenCalled()
  recordIntegration({
    undo: () => {
      throw new Error('offline')
    },
    redo: link,
  })
  await undo()
  expect(useStore.getState().notice?.text).toBe('Couldn’t undo that change')
})

it('records nothing without an open canvas, and a step from another canvas does not run', async () => {
  const calls: string[] = []
  useStore.setState({ canvas: null })
  recordIntegration({ undo: () => void calls.push('undo'), redo: () => void calls.push('redo') })
  useStore.getState().setCanvas(structuredClone(canvas))
  await undo()
  expect(calls).toEqual([])

  recordIntegration({ undo: () => void calls.push('undo'), redo: () => void calls.push('redo') })
  useStore.getState().setCanvas({ ...structuredClone(canvas), id: 'other' })
  await undo()
  expect(calls).toEqual([])
})

describe('the history a change began in', () => {
  it('files nothing in another canvas’s history when the change lands after the person left', async () => {
    const calls: string[] = []
    const linked = deferred()
    const change = (async () => {
      const record = beginIntegrationEdit()
      await linked.promise
      record({ undo: () => void calls.push('undo'), redo: () => void calls.push('redo') })
    })()
    /* the person opens another canvas (CanvasPage clears the history) before the write lands */
    clearHistory()
    useStore.getState().setCanvas({ ...structuredClone(canvas), id: 'other' })
    linked.resolve()
    await change
    await undo()
    expect(calls).toEqual([])
  })

  it('files nothing when the canvas was opened afresh before the change landed', async () => {
    const calls: string[] = []
    const record = beginIntegrationEdit()
    clearHistory()
    record({ undo: () => void calls.push('undo'), redo: () => void calls.push('redo') })
    await undo()
    expect(calls).toEqual([])
  })

  it('makes no step of a step’s own undo writing through the package’s usual path, and keeps redo', async () => {
    const calls: string[] = []
    /* the package's one way to change its data, which records each change as a step */
    async function flip(to: string) {
      const record = beginIntegrationEdit()
      calls.push(to)
      await Promise.resolve()
      record({ undo: () => flip('before'), redo: () => flip('after') })
    }
    await flip('after')
    await undo()
    expect(calls).toEqual(['after', 'before'])
    /* nothing older to undo: the undo's own write made no step */
    await undo()
    expect(calls).toEqual(['after', 'before'])
    await redo()
    expect(calls).toEqual(['after', 'before', 'after'])
  })

  it('files a change that lands while a step is undone once that step is done', async () => {
    const calls: string[] = []
    const undoStarted = deferred()
    const unlinked = deferred()
    recordIntegration({
      undo: () => {
        undoStarted.resolve()
        return unlinked.promise
      },
      redo: () => void calls.push('relink'),
    })
    const record = beginIntegrationEdit()
    const undoing = undo()
    await undoStarted.promise
    record({ undo: () => void calls.push('untranslate'), redo: () => {} })
    unlinked.resolve()
    await undoing
    /* filed after the undo: the newest step, and a change after an undo leaves nothing to redo */
    await redo()
    expect(calls).toEqual([])
    await undo()
    expect(calls).toEqual(['untranslate'])
  })

  it('pushes a change that lands while settling onto undoStack so undo reverses it, not an earlier step', async () => {
    const calls: string[] = []
    recordIntegration({ undo: () => void calls.push('older'), redo: () => void calls.push('redo-older') })
    const saving = deferred()
    trackSave(saving.promise)
    const record = beginIntegrationEdit()
    const undoing = undo()
    /* undo is waiting on inflight save (not yet stepping): this edit lands before the pop */
    record({ undo: () => void calls.push('newer'), redo: () => void calls.push('redo-newer') })
    saving.resolve()
    await undoing
    expect(calls).toEqual(['newer'])
    await redo()
    expect(calls).toEqual(['newer', 'redo-newer'])
  })

  it('times out a hanging package undo, notifies, drops the entry, and keeps history working', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const calls: string[] = []
      recordIntegration({ undo: () => void calls.push('earlier'), redo: () => {} })
      recordIntegration({
        label: 'Hanging link',
        undo: () => new Promise(() => {}),
        redo: () => void calls.push('redo-hung'),
      })
      const undoing = undo()
      await vi.advanceTimersByTimeAsync(10_000)
      await undoing
      expect(useStore.getState().notice?.text).toBe('Couldn’t undo “Hanging link”')
      /* history is not bricked: redo has nothing, and the earlier step still undoes */
      await redo()
      expect(calls).toEqual([])
      await undo()
      expect(calls).toEqual(['earlier'])
    } finally {
      error.mockRestore()
      vi.useRealTimers()
    }
  })

  it('bails out when history is cleared mid-step and does not block or suppress the new canvas', async () => {
    const calls: string[] = []
    const undoStarted = deferred()
    const oldUndo = deferred()
    recordIntegration({
      label: 'Old link',
      undo: () => {
        undoStarted.resolve()
        return oldUndo.promise
      },
      redo: () => void calls.push('old-redo'),
    })
    const oldStepping = undo()
    await undoStarted.promise

    /* switch to another canvas while Canvas A's undo is still in flight */
    clearHistory()
    useStore.getState().setCanvas({ ...structuredClone(canvas), id: 'other' })

    /* beginIntegrationEdit on Canvas B is not suppressed by Canvas A's in-flight integration undo */
    recordIntegration({ undo: () => void calls.push('new-undo'), redo: () => void calls.push('new-redo') })

    /* Canvas B can undo immediately without waiting for Canvas A */
    await undo()
    expect(calls).toEqual(['new-undo'])

    /* Canvas A's stale undo finally finishes: must not touch Canvas B's redoStack or notices */
    oldUndo.resolve()
    await oldStepping
    expect(useStore.getState().notice).toBeNull()
    await redo()
    expect(calls).toEqual(['new-undo', 'new-redo'])
  })

  it('does not remap ids or upsert frames when history is cleared during recreate', async () => {
    const created = deferred()
    api.deleteFrame.mockResolvedValue({ ok: true })
    api.createFrame.mockImplementation(async (_canvasId: string, input: Partial<Frame>) => {
      await created.promise
      return { ...frame, ...input, id: 'f2' }
    })
    deleteFrameTracked(useStore.getState().canvas!.frames[0]!)
    useStore.getState().removeFrame('f')
    const undoing = undo()
    await vi.waitFor(() => expect(api.createFrame).toHaveBeenCalledOnce())

    clearHistory()
    useStore.getState().setCanvas({ ...structuredClone(canvas), id: 'other', frames: [] })
    created.resolve()
    await undoing

    expect(useStore.getState().canvas?.frames).toEqual([])
    const seen: string[] = []
    recordIntegration({ undo: (current) => void seen.push(current('f')), redo: () => {} })
    await undo()
    /* old rename f -> f2 must not have been recorded in Canvas B's history */
    expect(seen).toEqual(['f'])
  })

  it('finds a frame the history brought back under a new id by the id the step knew', async () => {
    api.deleteFrame.mockResolvedValue({ ok: true })
    api.createFrame.mockImplementation(async (_canvasId: string, input: Partial<Frame>) => ({
      ...frame,
      ...input,
      id: 'f2',
    }))
    const seen: string[] = []
    recordIntegration({
      undo: (current) => void seen.push(current('f')),
      redo: (current) => void seen.push(current('f')),
    })
    deleteFrameTracked(useStore.getState().canvas!.frames[0]!)
    /* as the room tells of the deletion */
    useStore.getState().removeFrame('f')
    /* the deletion undone: the frame is back as f2 */
    await undo()
    expect(useStore.getState().canvas?.frames.map((f) => f.id)).toEqual(['f2'])
    await undo()
    expect(seen).toEqual(['f2'])
    expect(api.createFrame).toHaveBeenCalledWith(
      'c',
      expect.objectContaining({ copiedFrom: { frameId: 'f', reason: 'restore' } }),
    )
  })
})

describe('a step a package keeps extending (`coalesce`)', () => {
  const KEY = { integration: 'l10n', key: 'f/abc123/fr' }
  /* the package's text, which each entry's undo and redo write back */
  let text: string
  const calls: string[] = []
  let now: number

  /** The package's text changed to `after`, recorded as an entry of the run `coalesce` names
   *  (null: an entry of no run). */
  function typed(after: string, coalesce: IntegrationEdit['coalesce'] | null = KEY) {
    const before = text
    text = after
    recordIntegration({
      label: `Type ${after}`,
      ...(coalesce ? { coalesce } : {}),
      undo: () => {
        calls.push(`undo to ${before}`)
        text = before
      },
      redo: () => {
        calls.push(`redo to ${after}`)
        text = after
      },
    })
  }

  beforeEach(() => {
    text = ''
    calls.length = 0
    now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('makes one step of a run of entries: undo goes back to the first state, redo on to the last', async () => {
    typed('B')
    now += 400
    typed('Bo')
    now += 1400
    typed('Bon')
    await undo()
    expect(text).toBe('')
    /* nothing older to undo */
    await undo()
    expect(calls).toEqual(['undo to '])
    await redo()
    expect(text).toBe('Bon')
    expect(calls).toEqual(['undo to ', 'redo to Bon'])
  })

  it('names a failed step by the newest entry’s label', async () => {
    recordIntegration({
      label: 'Type B',
      coalesce: KEY,
      undo: () => Promise.reject(new Error('offline')),
      redo: () => {},
    })
    recordIntegration({ label: 'Type Bo', coalesce: KEY, undo: () => {}, redo: () => {} })
    await undo()
    expect(useStore.getState().notice?.text).toBe('Couldn’t undo “Type Bo”')
  })

  it('starts a new step past the editor’s typing window', async () => {
    typed('B')
    now += 1500
    typed('Bo')
    await undo()
    expect(text).toBe('B')
    await undo()
    expect(text).toBe('')
  })

  it('starts a new step for another key, another package or an entry without one', async () => {
    typed('B')
    typed('Bo', { integration: 'l10n', key: 'f/abc123/de' })
    typed('Bon', { integration: 'planning', key: 'f/abc123/de' })
    typed('Bonj', null)
    typed('Bonjo', null)
    for (const expected of ['Bonj', 'Bon', 'Bo', 'B', '']) {
      await undo()
      expect(text).toBe(expected)
    }
  })

  it('starts a new step once anything else was recorded, undone or redone since', async () => {
    typed('B')
    recordUpdate('f', { name: 'Home' }, { name: 'Start' })
    typed('Bo')
    await undo()
    expect(text).toBe('B')
    expect(api.updateFrame).not.toHaveBeenCalled()

    /* its own step undone and redone */
    await redo()
    expect(text).toBe('Bo')
    typed('Bon')
    await undo()
    expect(text).toBe('Bo')

    /* a step recorded after it and undone again */
    typed('Bonj')
    recordIntegration({ undo: () => {}, redo: () => {} })
    await undo()
    typed('Bonjo')
    await undo()
    expect(text).toBe('Bonj')
  })

  it('starts a new step on another canvas', async () => {
    typed('B')
    useStore.getState().setCanvas({ ...structuredClone(canvas), id: 'other' })
    typed('Bo')
    await undo()
    expect(text).toBe('B')
  })
})
