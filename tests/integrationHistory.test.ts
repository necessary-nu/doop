import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types'
import type { IntegrationEdit } from '../src/lib/history'

/* An integration package's own writes in the canvas's undo history
   (`recordIntegration`, spec: integration packages, Client API): undo and redo
   call the package's functions, awaited, each step discrete among the
   editor's own. */

const api = vi.hoisted(() => ({ updateFrame: vi.fn() }))
vi.mock('../src/lib/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
const { useStore } = await import('../src/lib/store')
const { clearHistory, recordIntegration, recordUpdate, undo, redo } = await import('../src/lib/history')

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
