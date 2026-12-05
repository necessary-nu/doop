// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ServerMessage, WireCanvas } from '../shared/types'

/* The room's integration traffic in the browser (spec: .context/specs/integration-packages.md,
   Room data): `init` hands every integration its own room data, undefined when its server sent
   none, and an `integration` message reaches the integration it names and no other. One that
   throws keeps the failure to itself. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

const integrations = vi.hoisted(() => ({
  fixture: { id: 'fixture', onRoomData: vi.fn(), onRoomMessage: vi.fn() },
  other: { id: 'other', onRoomData: vi.fn(), onRoomMessage: vi.fn() },
  /* hears nothing from the room */
  quiet: { id: 'quiet' },
}))

/** the room's socket, played by the test */
const room = vi.hoisted(() => ({
  sent: [] as { type: string }[],
  socket: null as null | { onmessage?: (e: { data: string }) => void },
}))
vi.stubGlobal(
  'WebSocket',
  class {
    static OPEN = 1
    readyState = 0
    onopen?: () => void
    constructor() {
      room.socket = this as never
      queueMicrotask(() => {
        this.readyState = 1
        this.onopen?.()
      })
    }
    send(data: string) {
      room.sent.push(JSON.parse(data))
    }
    close() {
      this.readyState = 3
    }
  },
)

const { useStore } = await import('../src/lib/store')
const { connect, disconnect, roomIntegrationsThrough } = await import('../src/lib/ws')
const { composeFramesThrough, composesHeaders } = await import('../src/lib/frameCompose')
roomIntegrationsThrough(() => [integrations.fixture, integrations.other, integrations.quiet])

const canvas: WireCanvas = {
  id: 'c',
  name: 'Canvas',
  pages: [{ id: 'first', name: 'first' }],
  frames: [],
  createdAt: 1,
  updatedAt: 1,
}

function deliver(message: ServerMessage) {
  room.socket?.onmessage?.({ data: JSON.stringify(message) })
}

const joins = () => room.sent.filter((message) => message.type === 'join').length

async function join(roomData?: Record<string, unknown>, serverBuild = 'dev') {
  const before = joins()
  connect('c')
  await vi.waitFor(() => expect(joins()).toBe(before + 1))
  deliver({
    type: 'init',
    canvas,
    loadedPageIds: ['first'],
    presences: [],
    activity: [],
    tasks: [],
    feedback: [],
    comments: [],
    decisions: [],
    proposals: [],
    selfColor: '#000',
    serverBuild,
    ...(roomData ? { integrations: roomData } : {}),
  })
}

beforeEach(() => {
  room.sent.length = 0
  vi.clearAllMocks()
  useStore.getState().setCanvas(null)
})
afterEach(() => {
  disconnect()
  vi.restoreAllMocks()
})

it('hands each integration its room data from init, undefined when its server sent none', async () => {
  await join({ fixture: { tickets: 3 } })
  expect(integrations.fixture.onRoomData).toHaveBeenCalledExactlyOnceWith('c', { tickets: 3 })
  expect(integrations.other.onRoomData).toHaveBeenCalledExactlyOnceWith('c', undefined)
  /* a guest's init carries none at all */
  await join()
  expect(integrations.fixture.onRoomData).toHaveBeenLastCalledWith('c', undefined)
})

it('hands an integration message to the integration it names alone', async () => {
  await join({})
  deliver({ type: 'integration', id: 'fixture', payload: { linked: 'el-1' } })
  expect(integrations.fixture.onRoomMessage).toHaveBeenCalledExactlyOnceWith('c', { linked: 'el-1' })
  expect(integrations.other.onRoomMessage).not.toHaveBeenCalled()
  /* a package not registered in this browser, or one that does not listen: nothing happens */
  deliver({ type: 'integration', id: 'not-here', payload: 1 })
  deliver({ type: 'integration', id: 'quiet', payload: 2 })
  expect(integrations.fixture.onRoomMessage).toHaveBeenCalledOnce()
})

it('keeps a throwing integration from the others and from the room', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  integrations.fixture.onRoomData.mockImplementationOnce(() => {
    throw new Error('fixture broke')
  })
  await join({ fixture: 1, other: 2 })
  expect(integrations.other.onRoomData).toHaveBeenCalledExactlyOnceWith('c', 2)
  expect(useStore.getState().canvas?.id).toBe('c')
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('fixture'), expect.any(Error))

  integrations.fixture.onRoomMessage.mockImplementationOnce(() => {
    throw new Error('fixture broke again')
  })
  deliver({ type: 'integration', id: 'fixture', payload: 'first' })
  deliver({ type: 'integration', id: 'fixture', payload: 'second' })
  expect(integrations.fixture.onRoomMessage).toHaveBeenLastCalledWith('c', 'second')
})

/* A package installed or updated between this page's load and its first join (a restart while the
   tab was still loading) changes the server's build before the tab ever heard it: the tab is told
   by the build its page names, not by the first one the room sends. */
it('tells a tab its page is stale when the first room it joins is already of another build', async () => {
  const meta = document.createElement('meta')
  meta.name = 'doop-build'
  meta.content = 'loaded-page'
  document.head.append(meta)
  try {
    await join(undefined, 'after-restart')
    expect(useStore.getState().updateReady).toBe(true)
  } finally {
    meta.remove()
    useStore.getState().setUpdateReady(false)
  }
})

it('applies integrationsComposed before setCanvas notifies store subscribers', async () => {
  composeFramesThrough(() => [
    {
      id: 'fixture',
      compose: {
        frameData: () => 'data',
        subscribe: () => () => {},
        apply: (html: string) => html,
        strip: (html: string) => html,
      },
    },
  ])
  let seenHeaders: Record<string, string> | null = null
  const unsubscribe = useStore.subscribe((state, prev) => {
    if (state.canvas && !prev.canvas) seenHeaders = composesHeaders()
  })
  try {
    const before = joins()
    connect('c')
    await vi.waitFor(() => expect(joins()).toBe(before + 1))
    deliver({
      type: 'init',
      canvas,
      loadedPageIds: ['first'],
      presences: [],
      activity: [],
      tasks: [],
      feedback: [],
      comments: [],
      decisions: [],
      proposals: [],
      selfColor: '#000',
      serverBuild: 'dev',
      integrationsComposed: ['fixture'],
    })
    /* subscriber saw fixture already handed off to the server */
    expect(seenHeaders).toEqual({ 'x-doop-composes-frames': '1' })
  } finally {
    unsubscribe()
    composeFramesThrough(() => [])
  }
})

it('ignores a stale page:failed retry timer after disconnecting or switching sockets', async () => {
  vi.useFakeTimers()
  try {
    connect('c')
    await vi.waitFor(() => expect(joins()).toBe(1))
    deliver({
      type: 'init',
      canvas: {
        ...canvas,
        pages: [
          { id: 'first', name: 'first' },
          { id: 'second', name: 'second' },
        ],
      },
      loadedPageIds: ['first'],
      presences: [],
      activity: [],
      tasks: [],
      feedback: [],
      comments: [],
      decisions: [],
      proposals: [],
      selfColor: '#000',
      serverBuild: 'dev',
    })
    useStore.getState().setActivePage('second')
    const loadsBefore = room.sent.filter((m) => m.type === 'page:load').length
    expect(loadsBefore).toBe(1)

    deliver({ type: 'page:failed', pageId: 'second' })
    /* disconnect before PAGE_RETRY_MS elapses */
    disconnect()
    await vi.advanceTimersByTimeAsync(2500)
    expect(room.sent.filter((m) => m.type === 'page:load')).toHaveLength(loadsBefore)
  } finally {
    vi.useRealTimers()
  }
})
