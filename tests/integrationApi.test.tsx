// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMPOSES_HEADER } from '../shared/frameCompose'
import { integrationHead } from '../shared/integrationPage'
import type { Canvas, Frame } from '../shared/types'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import * as clientApi from '../src/integrationApi'
import {
  ApiError,
  canEdit,
  canvasIntegrationFetch,
  canvasIntegrationFetchResponse,
  ensureElementId,
  frameHtmlReady,
  getCanvasSelection,
  getCurrentPageId,
  getFrame,
  getFrameHtml,
  getFrames,
  getOpenCanvas,
  getPages,
  integrationFetch,
  integrationFetchResponse,
  loadFramePages,
  openLayersTab,
  showToast,
  useCanEdit,
  useCanvasSelection,
  useCurrentPageId,
  useFrameHtmlReady,
  useFrames,
  useOpenCanvas,
  usePages,
} from '../src/integrationApi'
import { useStore } from '../src/lib/store'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* The client API (spec: integration packages, Client API): what a package reads of the open
   canvas, through hooks and getters rather than the editor's store; a package's own routes, sent
   as the editor sends its own; and the element id an outside reference names an element by. */

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const html = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })

/** What a server that has no such route answers a request with (its catch-all), as it writes it */
const APP_PAGE = `<!doctype html><html><head>${integrationHead(
  { react: '/r.js', 'react/jsx-runtime': '/j.js', 'react-dom': '/d.js', '@doop-design/integration-api': '/a.js' },
  [],
)}</head><body><div id="root"></div></body></html>`

function sent(call = 0) {
  const [url, init] = fetchMock.mock.calls[call]!
  return { url: String(url), init: init!, headers: new Headers(init!.headers) }
}

describe('integrationFetch / canvasIntegrationFetch', () => {
  it('reaches the package’s routes with the editor’s headers and answers the JSON', async () => {
    fetchMock.mockResolvedValueOnce(json({ items: [1] }))
    expect(await integrationFetch('planning', 'items?open=1')).toEqual({ items: [1] })
    expect(sent().url).toBe('/api/integrations/planning/items?open=1')
    expect(sent().headers.get('Content-Type')).toBe('application/json')
    expect(sent().headers.get('x-doop-composes-frames')).toBe('1')

    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await canvasIntegrationFetch('canvas 1', 'planning', '/links', { method: 'POST', body: '{"a":1}' })
    expect(sent(1).url).toBe('/api/canvases/canvas%201/planning/links')
    expect(sent(1).init.method).toBe('POST')
    expect(sent(1).init.body).toBe('{"a":1}')
  })

  it('keeps the package’s own headers beside the editor’s', async () => {
    fetchMock.mockResolvedValueOnce(json({}))
    await integrationFetch('planning', 'upload', {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', 'X-Mine': 'yes' },
    })
    expect(sent().headers.get('Content-Type')).toBe('text/plain')
    expect(sent().headers.get('X-Mine')).toBe('yes')
    expect(sent().headers.get('x-doop-composes-frames')).toBe('1')
  })

  it('answers undefined for an empty body, and throws the status and body of a refusal', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    expect(await integrationFetch('planning', 'items/1', { method: 'DELETE' })).toBeUndefined()

    fetchMock.mockResolvedValueOnce(json({ error: 'not linked' }, 404))
    const refused = await integrationFetch('planning', 'items/2').catch((err: unknown) => err)
    expect(refused).toBeInstanceOf(ApiError)
    expect(refused).toMatchObject({ status: 404, body: { error: 'not linked' } })
  })

  it('throws the status of an answer that is not JSON, the app’s own page above all', async () => {
    fetchMock.mockResolvedValueOnce(html(APP_PAGE))
    const page = await integrationFetch('planning', 'no-such-route').catch((err: unknown) => err)
    expect(page).toBeInstanceOf(ApiError)
    expect(page).toMatchObject({ status: 200, body: { error: expect.stringContaining('app page') } })

    fetchMock.mockResolvedValueOnce(
      new Response('Bad gateway', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
    )
    const text = await canvasIntegrationFetch('c', 'planning', 'items').catch((err: unknown) => err)
    expect(text).toBeInstanceOf(ApiError)
    expect(text).toMatchObject({ status: 200, body: { error: expect.stringContaining('not JSON') } })
  })

  it('leaves the Content-Type of a body that is not a string to the body', async () => {
    const form = new FormData()
    form.set('file', new Blob(['<xliff/>']), 'strings.xlf')
    fetchMock.mockResolvedValueOnce(json({ imported: 1 }))
    expect(await canvasIntegrationFetch('c', 'l10n', 'import', { method: 'POST', body: form })).toEqual({
      imported: 1,
    })
    expect(sent().headers.has('Content-Type')).toBe(false)
    expect(sent().headers.get(COMPOSES_HEADER)).toBe('1')
  })

  it('rejects invalid ids and paths that escape the integration root without calling fetch', async () => {
    for (const badId of ['', '.', '..']) {
      await expect(integrationFetch(badId, 'items')).rejects.toThrow(RangeError)
      await expect(canvasIntegrationFetch('c', badId, 'items')).rejects.toThrow(RangeError)
      await expect(canvasIntegrationFetch(badId, 'planning', 'items')).rejects.toThrow(RangeError)
    }
    for (const badPath of ['../other', 'a/../../other', '%2e%2e/other', 'https://evil.com/x']) {
      await expect(integrationFetch('planning', badPath)).rejects.toThrow(RangeError)
      await expect(canvasIntegrationFetch('c', 'planning', badPath)).rejects.toThrow(RangeError)
      await expect(integrationFetchResponse('planning', badPath)).rejects.toThrow(RangeError)
      await expect(canvasIntegrationFetchResponse('c', 'planning', badPath)).rejects.toThrow(RangeError)
    }
    expect(fetchMock).not.toHaveBeenCalled()

    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await integrationFetch('planning', 'a/../items?open=1')
    expect(sent().url).toBe('/api/integrations/planning/items?open=1')
  })

  it('keeps ApiError.body as an object when a refusal returns JSON null, primitive or array', async () => {
    for (const raw of ['null', '42', '"oops"', '[1,2]']) {
      fetchMock.mockResolvedValueOnce(new Response(raw, { status: 500 }))
      const err = await integrationFetch('planning', 'items').catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).body).toEqual({})
    }
  })
})

describe('integrationFetchResponse / canvasIntegrationFetchResponse', () => {
  it('answers the response itself, sent as the JSON requests are', async () => {
    const file = new Response('{"hello":"Olá"}', {
      headers: { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="pt-BR.json"' },
    })
    fetchMock.mockResolvedValueOnce(file)
    const answer = await canvasIntegrationFetchResponse('canvas 1', 'l10n', '/export?format=json')
    expect(answer).toBe(file)
    expect(answer.bodyUsed).toBe(false)
    expect(answer.headers.get('Content-Disposition')).toBe('attachment; filename="pt-BR.json"')
    expect(sent().url).toBe('/api/canvases/canvas%201/l10n/export?format=json')
    expect(sent().headers.get(COMPOSES_HEADER)).toBe('1')
    expect(sent().headers.get('Content-Type')).toBe('application/json')

    fetchMock.mockResolvedValueOnce(new Response('ok'))
    await integrationFetchResponse('l10n', 'upload', { method: 'PUT', body: new Blob(['x'], { type: 'text/csv' }) })
    expect(sent(1).url).toBe('/api/integrations/l10n/upload')
    expect(sent(1).headers.has('Content-Type')).toBe(false)
    expect(sent(1).headers.get(COMPOSES_HEADER)).toBe('1')
  })

  it('throws the status and body of a refusal', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'no such language' }, 400))
    const refused = await canvasIntegrationFetchResponse('c', 'l10n', 'export?language=xx').catch((err: unknown) => err)
    expect(refused).toBeInstanceOf(ApiError)
    expect(refused).toMatchObject({ status: 400, body: { error: 'no such language' } })
  })

  it('never answers the app’s own page, and keeps a package’s HTML', async () => {
    fetchMock.mockResolvedValueOnce(html(APP_PAGE))
    const page = await integrationFetchResponse('l10n', 'export').catch((err: unknown) => err)
    expect(page).toBeInstanceOf(ApiError)
    expect(page).toMatchObject({ status: 200, body: { error: expect.stringContaining('app page') } })

    const preview = html('<!doctype html><title>Strings</title><p>Olá</p>')
    fetchMock.mockResolvedValueOnce(preview)
    const answer = await integrationFetchResponse('l10n', 'preview')
    expect(answer).toBe(preview)
    expect(await answer.text()).toContain('Olá')
  })
})

describe('ensureElementId', () => {
  const frame = (html: string): Frame => ({
    id: 'f',
    canvasId: 'c',
    name: 'Home',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    html,
    createdAt: 0,
    updatedAt: 0,
    updatedBy: 'Tester',
  })
  const open = (html: string) =>
    useStore
      .getState()
      .setCanvas({ id: 'c', name: 'Design', frames: [frame(html)], createdAt: 0, updatedAt: 0 } satisfies Canvas)

  it('asks the server to stamp an element that has no id yet', async () => {
    open('<body><h1>Title</h1></body>')
    fetchMock.mockResolvedValueOnce(json({ elementId: 'abc123', frameUpdatedAt: 1 }))
    expect(await ensureElementId('f', 'body > h1')).toBe('abc123')
    expect(sent().url).toBe('/api/frames/f/element-id')
    expect(JSON.parse(String(sent().init.body))).toEqual({ selector: 'body > h1' })
  })

  it('answers the id the element already wears without asking', async () => {
    open('<body><h1 data-doop-id="abc123">Title</h1></body>')
    expect(await ensureElementId('f', 'body > h1')).toBe('abc123')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws when the server cannot stamp it', async () => {
    open('<body><h1>Title</h1></body>')
    fetchMock.mockResolvedValueOnce(json({ error: 'the element could not be found in the frame right now' }, 409))
    await expect(ensureElementId('f', 'body > h2')).rejects.toMatchObject({ status: 409 })
  })
})

describe('showToast', () => {
  it('says it with the canvas page’s notice', () => {
    showToast('Linked to ENG-42')
    expect(useStore.getState().notice?.text).toBe('Linked to ENG-42')
  })
})

describe('the open canvas', () => {
  const frame = (id: string, pageId: string, html: string): Frame => ({
    id,
    canvasId: 'c',
    pageId,
    name: id,
    x: 0,
    y: 0,
    width: 100,
    height: 80,
    html,
    createdAt: 0,
    updatedAt: 0,
    updatedBy: 'Tester',
  })
  const home = frame('home', 'p1', '<body><h1 data-doop-id="title1">Title</h1><p>Note</p></body>')
  const card = frame('card', 'p2', '<body><p>Card</p></body>')
  const canvas = {
    id: 'c',
    name: 'Design',
    pages: [
      { id: 'p1', name: 'Home' },
      { id: 'p2', name: 'Cards' },
    ],
    frames: [home, card],
    createdAt: 0,
    updatedAt: 0,
  } satisfies Canvas

  /** Open the canvas with the HTML of the pages `loaded` names alone, as the room's `init` does. */
  const open = (loaded = ['p1', 'p2']) => useStore.getState().setCanvas(structuredClone(canvas), loaded)

  afterEach(() => {
    useStore.getState().setCanvas(null)
    useStore.setState({ selectedIds: [], selectedId: null, selectedElement: null, selectedElements: [] })
  })

  it('no longer hands a package the editor’s store', () => {
    expect(clientApi).not.toHaveProperty('useStore')
    expect(clientApi).not.toHaveProperty('canEditOpenCanvas')
    expect(clientApi).not.toHaveProperty('pageFrames')
  })

  it('reads the canvas, its pages, the page in view and its frames', () => {
    expect([getOpenCanvas(), getPages(), getCurrentPageId(), getFrames(), canEdit()]).toEqual([
      null,
      [],
      null,
      [],
      false,
    ])
    open()
    expect(getOpenCanvas()).toEqual({ id: 'c', name: 'Design' })
    expect(getPages().map((page) => page.id)).toEqual(['p1', 'p2'])
    expect(getCurrentPageId()).toBe('p1')
    expect(getFrames().map((f) => f.id)).toEqual(['home', 'card'])
    expect(getFrames('p2').map((f) => f.id)).toEqual(['card'])
    expect(getFrame('card')).toMatchObject({ id: 'card', pageId: 'p2', width: 100 })
    expect(getFrame('gone')).toBeNull()
    expect(canEdit()).toBe(true)
    useStore.getState().setActivePage('p2')
    expect(getCurrentPageId()).toBe('p2')
    useStore.getState().setRole('view')
    expect(canEdit()).toBe(false)
  })

  it('says whether a frame’s HTML is here, answers it only then, and reads its page', async () => {
    open(['p1'])
    expect(frameHtmlReady('home')).toBe(true)
    expect(frameHtmlReady('card')).toBe(false)
    expect(getFrameHtml('home')).toBe(home.html)
    expect(getFrameHtml('card')).toBeNull()
    expect(getFrameHtml('gone')).toBeNull()
    let loaded = false
    const loading = loadFramePages(['card']).then(() => (loaded = true))
    await Promise.resolve()
    expect(loaded).toBe(false)
    /* the room answers the page */
    useStore.getState().setPageFrames('p2', [card])
    await loading
    expect(frameHtmlReady('card')).toBe(true)
    expect(getFrameHtml('card')).toBe(card.html)
  })

  it('reads the selection, a picked element with its place and id', () => {
    open()
    expect(getCanvasSelection()).toEqual({ frameIds: [], element: null, elements: [] })
    useStore.setState({
      selectedIds: ['home'],
      selectedElement: { frameId: 'home', selector: 'body > h1' },
      selectedElements: ['body > p', 'body > h1'],
    })
    expect(getCanvasSelection()).toEqual({
      frameIds: ['home'],
      element: { frameId: 'home', selector: 'body > h1', elementId: 'title1' },
      elements: [
        { frameId: 'home', selector: 'body > p' },
        { frameId: 'home', selector: 'body > h1', elementId: 'title1' },
      ],
    })
    /* an invalid data-doop-id is omitted, matching ensureElementId */
    useStore.getState().patchFrameLocal('home', { html: '<body><h1 data-doop-id="bad!">Title</h1></body>' })
    expect(getCanvasSelection().element).toEqual({ frameId: 'home', selector: 'body > h1' })
  })

  it('re-renders a hook’s reader when its answer changes, and answers the same object while it does not', async () => {
    open(['p1'])
    const seen: unknown[][] = []
    function Reader(): ReactNode {
      seen.push([
        useOpenCanvas(),
        usePages(),
        useCurrentPageId(),
        useFrames('p1'),
        useCanvasSelection(),
        useCanEdit(),
        useFrameHtmlReady('card'),
      ])
      return null
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    await act(async () => root.render(<Reader />))
    const [first] = seen
    /* an unrelated change: whatever re-renders, every answer is the same object */
    await act(async () => useStore.setState({ notice: { text: 'hi', at: 0 } as never }))
    expect(seen.at(-1)!.every((answer, i) => answer === first![i])).toBe(true)

    await act(async () => useStore.getState().setPageFrames('p2', [card]))
    expect(seen.at(-1)![6]).toBe(true)
    /* a frame on another page changed: the page's frames are still the same list */
    expect(seen.at(-1)![3]).toBe(first![3])
    await act(async () => useStore.getState().patchFrameLocal('home', { name: 'Start' }))
    expect((seen.at(-1)![3] as { name: string }[]).map((f) => f.name)).toEqual(['Start'])
    await act(async () => useStore.getState().setRole('comment'))
    expect(seen.at(-1)![5]).toBe(false)
    await act(async () => root.unmount())
  })

  it('opens the Layers panel on the package’s tab', () => {
    open()
    openLayersTab('l10n', 'strings')
    expect(useStore.getState().layersOpen).toBe(true)
    expect(useStore.getState().layersTab).toBe('l10n:strings')
    useStore.getState().setLayersTab('layers')
  })
})
