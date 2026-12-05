import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import type { FramesCopied, FrameWrite, ServerExtension } from '../server/extensions.ts'
import type { Actor } from '../shared/types.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* persistence is not under test: what each integration is told of frame copies and writes is */
vi.mock('../server/db/persist.ts', () => ({
  saveTask: () => {},
  saveActivity: () => {},
  saveCanvas: () => {},
  refreshAssetRefs: () => {},
  saveFrame: () => {},
  saveFrameNow: async () => {},
  saveFrameVersion: () => {},
  deleteFrame: () => {},
  frameWritePending: () => false,
  saveFeedback: () => {},
  saveComment: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
}))
vi.mock('../server/fonts.ts', () => ({ fontsForCanvas: () => [] }))
/* the stream idle sweep is a module-level interval: the clock is faked before actions.ts loads */
vi.useFakeTimers({ now: 1_000_000 })
const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')
const { noticesSettled } = await import('../server/integrationHooks.ts')
const { checkpoint, inTransaction, openTransaction } = await import('../server/journal.ts')

/**
 * What integrations are told of frames (spec: integration packages, Where a frame came from and
 * Frame pipeline): each in the order it happened, one notice at a time, so an integration whose
 * `onFramesCopied` copies its rows a while is not told the copy was written before that is done.
 * One integration's slow hook keeps no other waiting, one that never settles holds its own
 * notices only until DOOP_INTEGRATIONS_HOOK_MS, and none joins the request it follows.
 */

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

type Watcher = Pick<ServerExtension, 'id' | 'onFrameWritten' | 'onFramesCopied'>

/** What a watcher was told, in order: the copies, and each write as the frame's name. */
function listener(id: string, copying: () => Promise<void> | void): { watcher: Watcher; heard: string[] } {
  const heard: string[] = []
  const watcher: Watcher = {
    id,
    onFramesCopied: async (copied: FramesCopied) => {
      heard.push(`copying ${copied.reason}`)
      await copying()
      heard.push(`copied ${copied.reason}`)
    },
    onFrameWritten: (change: FrameWrite) => {
      heard.push('deleted' in change ? 'deleted' : `written ${change.frame.name}`)
    },
  }
  return { watcher, heard }
}

/** A frame `user` makes on a new canvas, then a copy of it, told as a duplicate. */
function duplicated() {
  const canvasId = store.createCanvas('Copies', 'ada').id
  const source = actions.createFrame(canvasId, { name: 'Hero', html: '<h1>Hello</h1>' }, user)!
  const copy = actions.createFrame(
    canvasId,
    {
      name: 'Hero copy',
      html: '<h1>Hello</h1>',
      copiedFrom: { from: { canvasId, frameId: source.id }, reason: 'frame' },
    },
    user,
  )!
  return copy
}

let said: MockInstance<typeof console.error>

beforeEach(() => {
  stubEnv('DOOP_INTEGRATIONS_HOOK_MS', '1000')
  said = vi.spyOn(console, 'error').mockImplementation(() => {})
  actions.wire(
    () => {},
    () => {},
  )
})

afterEach(async () => {
  /* past the bound of every notice a test left hanging */
  await vi.advanceTimersByTimeAsync(10_000)
  await noticesSettled()
  actions.tellFrameWritesTo(() => [])
  actions.awaitFrameStorageThrough(
    () => Promise.resolve(),
    () => Promise.resolve(),
  )
  vi.restoreAllMocks()
  unstubAllEnvs()
})

it('tells an integration of a copy written once what it did on hearing of the copy is done', async () => {
  let copied = () => {}
  const slow = listener('slow', () => new Promise<void>((resolve) => (copied = resolve)))
  actions.tellFrameWritesTo(() => [slow.watcher])
  const copy = duplicated()
  /* the frame is written again while the integration is still copying: it hears of each version */
  actions.updateFrame(copy.id, { name: 'Hero renamed' }, user)
  await vi.advanceTimersByTimeAsync(0)
  expect(slow.heard).toEqual(['written Hero', 'copying frame'])

  copied()
  await noticesSettled()
  expect(slow.heard).toEqual([
    'written Hero',
    'copying frame',
    'copied frame',
    'written Hero copy',
    'written Hero renamed',
  ])
})

it('keeps no other integration waiting on one that is slow', async () => {
  const slow = listener('slow', () => new Promise<void>(() => {}))
  const quick = listener('quick', () => {})
  actions.tellFrameWritesTo(() => [slow.watcher, quick.watcher])
  duplicated()
  await vi.advanceTimersByTimeAsync(0)
  expect(quick.heard).toEqual(['written Hero', 'copying frame', 'copied frame', 'written Hero copy'])
  expect(slow.heard).toEqual(['written Hero', 'copying frame'])
})

it('cuts off a notice that never settles at the bound, says so once, and tells the next', async () => {
  const stalled = listener('stalled', () => new Promise<void>(() => {}))
  actions.tellFrameWritesTo(() => [stalled.watcher])
  const copy = duplicated()
  actions.deleteFrame(copy.id, user)
  await vi.advanceTimersByTimeAsync(999)
  expect(stalled.heard).toEqual(['written Hero', 'copying frame'])

  await vi.advanceTimersByTimeAsync(1)
  expect(stalled.heard).toEqual(['written Hero', 'copying frame', 'written Hero copy', 'deleted'])
  expect(said.mock.calls.map(([line]) => line)).toEqual([
    '[integrations] stalled onFramesCopied timed out: onFramesCopied took longer than 1000 ms',
  ])
})

it('runs a notice outside the request it follows, which a checkpoint leaves open', async () => {
  const inside: boolean[] = []
  actions.tellFrameWritesTo(() => [
    {
      id: 'checking',
      onFrameWritten: async () => {
        await Promise.resolve()
        inside.push(inTransaction())
      },
    },
  ])
  const canvasId = store.createCanvas('Requests', 'ada').id
  const request = openTransaction()
  request.run(() => {
    actions.createFrame(canvasId, { name: 'Hero', html: '<h1>Hello</h1>' }, user)
    checkpoint()
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(request.open).toBe(true)
  expect(inside).toEqual([false])
  request.commit()
})

it('tells each notice once what it is about is in the database, in order, and none past what a crash keeps', async () => {
  /* the database, played by the test: each frame's row and each deletion lands when released */
  const landing = new Map<string, (() => void)[]>()
  const landed = (key: string) =>
    new Promise<void>((resolve) => landing.set(key, [...(landing.get(key) ?? []), resolve]))
  const land = (key: string) => landing.get(key)?.forEach((resolve) => resolve())
  actions.awaitFrameStorageThrough(
    (frameId) => landed(`row ${frameId}`),
    (frameId) => landed(`gone ${frameId}`),
  )
  const quick = listener('quick', () => {})
  actions.tellFrameWritesTo(() => [quick.watcher])
  const canvasId = store.createCanvas('Durable', 'ada').id
  const source = actions.createFrame(canvasId, { name: 'Hero', html: '<h1>Hello</h1>' }, user)!
  const copy = actions.createFrame(
    canvasId,
    {
      name: 'Hero copy',
      html: '<h1>Hello</h1>',
      copiedFrom: { from: { canvasId, frameId: source.id }, reason: 'frame' },
    },
    user,
  )!
  actions.deleteFrame(source.id, user)
  /* committed, but nothing stored yet: as a crash would leave it, the package heard of none of it */
  await vi.advanceTimersByTimeAsync(5_000)
  expect(quick.heard).toEqual([])

  land(`row ${source.id}`)
  await vi.advanceTimersByTimeAsync(0)
  expect(quick.heard).toEqual(['written Hero'])
  /* the deletion has landed, but the copy before it has not: told in order, it waits */
  land(`gone ${source.id}`)
  await vi.advanceTimersByTimeAsync(0)
  expect(quick.heard).toEqual(['written Hero'])
  land(`row ${copy.id}`)
  await noticesSettled()
  expect(quick.heard).toEqual(['written Hero', 'copying frame', 'copied frame', 'written Hero copy', 'deleted'])
})
