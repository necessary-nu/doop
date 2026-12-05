// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { COMPOSES_HEADER, COMPOSES_INTEGRATIONS_HEADER } from '../shared/frameCompose'
import type { Frame } from '../shared/types'

/* What the browser tells the server it composes (spec: integration packages, Frame pipeline): the
   room's join and every request name the integrations whose client composes here, so the server
   composes in the part of every other one. A signed-out guest is sent no integration's data, so
   its browser names none and composes none. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

/** the room's socket, played by the test */
const room = vi.hoisted(() => ({
  sent: [] as { type: string; composesIntegrations?: string[] }[],
  socket: undefined as { onmessage?: (event: { data: string }) => void } | undefined,
}))
vi.stubGlobal(
  'WebSocket',
  class {
    static OPEN = 1
    readyState = 0
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    constructor() {
      room.socket = this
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
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal('fetch', fetchMock)

const { useStore } = await import('../src/lib/store')
const { connect, disconnect } = await import('../src/lib/ws')
const { composeFrame, composeFrameWithShared, composeFramesThrough } = await import('../src/lib/frameCompose')
const { api } = await import('../src/lib/api')
const { clearHistory, undo } = await import('../src/lib/history')
const { saveFrameHtml } = await import('../src/lib/layerEdits')
const { canvasIntegrationFetch, composesHeaders } = await import('../src/integrationApi')

/* `l10n` composes a frame's translated title; `markers` has no compose, so the server composes for it */
const translations = new Map<string, string>([['home', 'Título']])
const l10n = {
  id: 'l10n',
  name: 'Localisation',
  compose: {
    frameData: (frameId: string) => translations.get(frameId),
    subscribe: () => () => {},
    apply: (html: string, title: unknown) => html.replace('>Title<', `>${String(title)}<`),
    strip: (html: string) => html,
  },
}
composeFramesThrough(() => [l10n, { id: 'markers', name: 'Markers' }])

const frame = { id: 'home', canvasId: 'c', name: 'Home', html: '<h1>Title</h1>' } as Frame

async function joined(guest: boolean): Promise<string[] | undefined> {
  const before = room.sent.length
  connect('c', guest)
  await vi.waitFor(() => expect(room.sent.length).toBe(before + 1))
  const join = room.sent.at(-1)!
  expect(join.type).toBe('join')
  return join.composesIntegrations
}

beforeEach(() => {
  useStore.getState().setCanvas({ id: 'c', name: 'Canvas', frames: [frame], createdAt: 0, updatedAt: 0 })
  fetchMock.mockImplementation(() => Promise.resolve(Response.json({})))
})
afterEach(() => {
  disconnect()
  fetchMock.mockReset()
})

const sentHeaders = (call = 0) => new Headers(fetchMock.mock.calls[call]![1]!.headers)

it('names the integrations whose part this browser composes, in the join and on every request', async () => {
  expect(await joined(false)).toEqual(['l10n'])
  expect(composesHeaders()).toEqual({ [COMPOSES_HEADER]: '1', [COMPOSES_INTEGRATIONS_HEADER]: 'l10n' })

  await api.getCanvas('c')
  await canvasIntegrationFetch('c', 'l10n', 'strings')
  for (const call of [0, 1]) {
    expect(sentHeaders(call).get(COMPOSES_HEADER)).toBe('1')
    expect(sentHeaders(call).get(COMPOSES_INTEGRATIONS_HEADER)).toBe('l10n')
  }
  expect(composeFrame(frame.html, frame.id)).toContain('>Título<')
})

it('composes no integration’s part as a signed-out guest, and says so as it joins', async () => {
  expect(await joined(true)).toEqual([])
  expect(composesHeaders()).toEqual({ [COMPOSES_HEADER]: '1' })
  /* the server put the part in what it sent: composing it again here would have no data */
  expect(composeFrame(frame.html, frame.id)).toContain('>Title<')

  /* signed in again on this page, it composes as before */
  expect(await joined(false)).toEqual(['l10n'])
  expect(composeFrame(frame.html, frame.id)).toContain('>Título<')
})

it('leaves a package to the server when the room says it composes it here, and names it again as it rejoins', async () => {
  expect(await joined(false)).toEqual(['l10n'])
  /* the room could not read l10n's data for this person: the server composes its part */
  const init = {
    type: 'init',
    canvas: { id: 'c', name: 'Canvas', frames: [frame], createdAt: 0, updatedAt: 0 },
    presences: [],
    activity: [],
    tasks: [],
    feedback: [],
    comments: [],
    decisions: [],
    proposals: [],
    selfColor: '#888888',
    serverBuild: 'dev',
    integrations: {},
    integrationsComposed: ['l10n'],
  }
  room.socket!.onmessage!({ data: JSON.stringify(init) })
  expect(composesHeaders()).toEqual({ [COMPOSES_HEADER]: '1' })
  expect(composeFrame(frame.html, frame.id)).toContain('>Title<')

  /* a new join names every package its clients compose: the server decides again */
  expect(await joined(false)).toEqual(['l10n'])
  room.socket!.onmessage!({ data: JSON.stringify({ ...init, integrationsComposed: undefined }) })
  expect(composesHeaders()).toEqual({ [COMPOSES_HEADER]: '1', [COMPOSES_INTEGRATIONS_HEADER]: 'l10n' })
  expect(composeFrame(frame.html, frame.id)).toContain('>Título<')
})

it('refuses to save a frame whose part a package here cannot take out, with a notice, and sends nothing', async () => {
  const broken = {
    id: 'broken',
    name: 'Broken',
    compose: {
      ...l10n.compose,
      strip: () => {
        throw new Error('strip broke')
      },
    },
  }
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  composeFramesThrough(() => [broken])
  try {
    await expect(api.updateFrame(frame.id, { html: '<h1>Título</h1>' })).rejects.toThrow(
      'Not saved: the broken integration could not take its part out of this frame',
    )
    expect(fetchMock).not.toHaveBeenCalled()
    expect(useStore.getState().notice?.text).toContain('Not saved: the broken integration')
  } finally {
    composeFramesThrough(() => [l10n, { id: 'markers', name: 'Markers' }])
    error.mockRestore()
  }
})

it('resets guest and server-composed state on disconnect', async () => {
  expect(await joined(true)).toEqual([])
  expect(composesHeaders()).toEqual({ [COMPOSES_HEADER]: '1' })
  disconnect()
  expect(composesHeaders()).toEqual({ [COMPOSES_HEADER]: '1', [COMPOSES_INTEGRATIONS_HEADER]: 'l10n' })

  expect(await joined(false)).toEqual(['l10n'])
  room.socket!.onmessage!({
    data: JSON.stringify({
      type: 'init',
      canvas: { id: 'c', name: 'Canvas', frames: [frame], createdAt: 0, updatedAt: 0 },
      presences: [],
      activity: [],
      tasks: [],
      feedback: [],
      comments: [],
      decisions: [],
      proposals: [],
      selfColor: '#888888',
      serverBuild: 'dev',
      integrations: {},
      integrationsComposed: ['l10n'],
    }),
  })
  expect(composesHeaders()).toEqual({ [COMPOSES_HEADER]: '1' })
  disconnect()
  expect(composesHeaders()).toEqual({ [COMPOSES_HEADER]: '1', [COMPOSES_INTEGRATIONS_HEADER]: 'l10n' })
})

it('does not mutate local store or undo stack when saveFrameHtml fails compose.strip', async () => {
  clearHistory()
  const broken = {
    id: 'broken-save',
    name: 'Broken Save',
    compose: {
      ...l10n.compose,
      strip: () => {
        throw new Error('strip broke')
      },
    },
  }
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  composeFramesThrough(() => [broken])
  try {
    useStore.setState({ notice: null })
    saveFrameHtml(frame, '<h1>Changed</h1>')
    expect(useStore.getState().canvas?.frames[0]?.html).toBe('<h1>Title</h1>')
    expect(useStore.getState().notice?.text).toContain('Not saved: the broken-save integration')
    expect(fetchMock).not.toHaveBeenCalled()
    await undo()
    expect(fetchMock).not.toHaveBeenCalled()
  } finally {
    composeFramesThrough(() => [l10n, { id: 'markers', name: 'Markers' }])
    error.mockRestore()
  }
})

it('exports composeFrameWithShared and logs compose.frameData and compose.apply failures separately', () => {
  const result = composeFrameWithShared(frame.html, frame.id)
  expect(result.html).toBe(composeFrame(frame.html, frame.id))
  expect(result.shared).toContain('l10n')
  expect(composeFrameWithShared('', frame.id)).toEqual({ html: '', shared: '' })

  let failFrameData = true
  const flaky = {
    id: 'flaky-hooks',
    name: 'Flaky',
    compose: {
      frameData: () => {
        if (failFrameData) throw new Error('frameData broke')
        return 'ok'
      },
      subscribe: () => () => {},
      apply: () => {
        throw new Error('apply broke')
      },
      strip: (html: string) => html,
    },
  }
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  composeFramesThrough(() => [flaky])
  try {
    composeFrame(frame.html, frame.id)
    failFrameData = false
    composeFrame(frame.html, frame.id)
    const messages = error.mock.calls.map(([msg]) => String(msg))
    expect(messages).toContain('[integrations] flaky-hooks compose.frameData failed:')
    expect(messages).toContain('[integrations] flaky-hooks compose.apply failed:')
  } finally {
    composeFramesThrough(() => [l10n, { id: 'markers', name: 'Markers' }])
    error.mockRestore()
  }
})
