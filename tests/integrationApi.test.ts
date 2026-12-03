// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types'
import {
  ApiError,
  canvasIntegrationFetch,
  canvasIntegrationFetchResponse,
  COMPOSES_HEADER,
  ensureElementId,
  integrationFetch,
  integrationFetchResponse,
  showToast,
  useStore,
} from '../src/integrationApi'

/* The client API's requests (spec: integration packages, Client API): a
   package's own routes, sent as the editor sends its own, and the element id
   an outside reference names an element by. */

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
