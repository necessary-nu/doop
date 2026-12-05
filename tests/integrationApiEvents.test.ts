import { describe, expect, it } from 'vitest'
import { emitCanvasEvent, type CanvasEvent } from '../server/events.ts'
import { integrationApi } from '../server/integrationApi.ts'

/* A package's factory runs before the loader checks the package (spec: integration packages,
   Server loading), so what it subscribes to through its API waits for the verdict: started when
   the package is accepted, dropped when it is refused. */

const EVENT: CanvasEvent = {
  type: 'asset.stored',
  asset: { id: 'a', mime: 'image/png', ext: 'png', size: 1, canvasId: 'c' },
}

function recorder() {
  const heard: string[] = []
  return { heard, listener: (canvasId: string) => void heard.push(canvasId) }
}

describe("a package's canvas event subscriptions", () => {
  it('start once the package is accepted, and at once after that', () => {
    const { api, accept } = integrationApi('held')
    const early = recorder()
    const stopped = recorder()
    api.onCanvasEvent(early.listener)
    api.onCanvasEvent(stopped.listener)()
    emitCanvasEvent('before', EVENT)
    accept()
    const late = recorder()
    const stopLate = api.onCanvasEvent(late.listener)
    emitCanvasEvent('after', EVENT)
    stopLate()
    emitCanvasEvent('last', EVENT)
    expect(early.heard).toEqual(['after', 'last'])
    expect(stopped.heard).toEqual([])
    expect(late.heard).toEqual(['after'])
  })

  it('a listener added while held stops when its unsubscribe is called after the package is accepted', () => {
    const { api, accept } = integrationApi('held')
    const early = recorder()
    const stop = api.onCanvasEvent(early.listener)
    accept()
    emitCanvasEvent('first', EVENT)
    stop()
    emitCanvasEvent('second', EVENT)
    expect(early.heard).toEqual(['first'])
  })

  it('never start for a refused package, whenever it subscribes', () => {
    const { api, refuse } = integrationApi('refused')
    const early = recorder()
    const late = recorder()
    api.onCanvasEvent(early.listener)
    refuse()
    api.onCanvasEvent(late.listener)
    emitCanvasEvent('after', EVENT)
    expect(early.heard).toEqual([])
    expect(late.heard).toEqual([])
  })
})
