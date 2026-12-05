// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import {
  clearPendingElementCopy,
  consumePendingElementCopy,
  noteFrameDocument,
  notePendingElementCopy,
  onFrameChange,
  onFrameShown,
  registerFrameWindow,
  unregisterFrameWindow,
} from '../src/lib/frameBridge'

/* `onFrameShown` (spec: integration packages, Client API, Showing): each subscription is its own,
   whatever callback it carries, and the call that stops it ends that one alone, however often it
   is called. */

it('keeps two subscriptions of one callback apart', () => {
  const shown = vi.fn()
  const first = onFrameShown('f1', shown)
  const second = onFrameShown('f1', shown)
  noteFrameDocument('f1', '<p>one</p>')
  expect(shown).toHaveBeenCalledTimes(2)
  first()
  noteFrameDocument('f1', '<p>two</p>')
  expect(shown).toHaveBeenCalledTimes(3)
  second()
  noteFrameDocument('f1', '<p>three</p>')
  expect(shown).toHaveBeenCalledTimes(3)
})

it('ends only its own subscription when stopped twice, the frame’s later listeners kept', () => {
  const early = vi.fn()
  const stop = onFrameShown('f2', early)
  stop()
  const later = vi.fn()
  const stopLater = onFrameShown('f2', later)
  /* the first stop again, after every listener of its time had gone */
  stop()
  noteFrameDocument('f2', '<p>shown</p>')
  expect(early).not.toHaveBeenCalled()
  expect(later).toHaveBeenCalledOnce()
  stopLater()
})

it('skips a listener unsubscribed by an earlier listener during the same notification', () => {
  const second = vi.fn()
  let stopSecond = () => {}
  const stopFirst = onFrameShown('f3', () => stopSecond())
  stopSecond = onFrameShown('f3', second)
  noteFrameDocument('f3', '<p>one</p>')
  expect(second).not.toHaveBeenCalled()
  stopFirst()
})

it('fires onFrameChange on doop:html-result without double-firing onFrameShown, and fires both on doop:frame-updated', () => {
  const win = { postMessage: vi.fn() } as unknown as Window
  registerFrameWindow('f4', win)
  const changed = vi.fn()
  const shown = vi.fn()
  const offChange = onFrameChange('f4', changed)
  const offShown = onFrameShown('f4', shown)
  try {
    window.dispatchEvent(new MessageEvent('message', { source: win, data: { type: 'doop:html-result', reqId: 1 } }))
    expect(changed).toHaveBeenCalledTimes(1)
    expect(shown).not.toHaveBeenCalled()

    noteFrameDocument('f4', '<p>rendered</p>')
    expect(shown).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new MessageEvent('message', { source: win, data: { type: 'doop:frame-updated' } }))
    expect(changed).toHaveBeenCalledTimes(2)
    expect(shown).toHaveBeenCalledTimes(2)
  } finally {
    offChange()
    offShown()
    unregisterFrameWindow('f4', win)
  }
})

it('stores a one-shot pending element copy claim, respects claim identity on clear, and clears on unregister', () => {
  const first = {
    reason: 'duplicate' as const,
    elements: [{ fromFrameId: 'f5', fromElementId: 'aaa111', toElementId: 'bbb222' }],
  }
  const second = {
    reason: 'duplicate' as const,
    elements: [{ fromFrameId: 'f5', fromElementId: 'ccc333', toElementId: 'ddd444' }],
  }

  notePendingElementCopy('f5', first)
  expect(consumePendingElementCopy('f5')).toBe(first)
  expect(consumePendingElementCopy('f5')).toBeUndefined()

  notePendingElementCopy('f5', second)
  clearPendingElementCopy('f5', first)
  expect(consumePendingElementCopy('f5')).toBe(second)

  const win = { postMessage: vi.fn() } as unknown as Window
  registerFrameWindow('f5', win)
  notePendingElementCopy('f5', first)
  unregisterFrameWindow('f5', win)
  expect(consumePendingElementCopy('f5')).toBeUndefined()
})
