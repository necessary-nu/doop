import { mkdtempSync, rmSync } from 'node:fs'
import { mountPackage } from './integrationFixtures.ts'
import { tmpdir } from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { COMPOSES_HEADER, COMPOSES_INTEGRATIONS_HEADER, sourceOf } from '../shared/frameCompose.ts'
import { findBrowserPath } from '../server/screenshot.ts'
import type { Canvas, Frame, ServerMessage, WireFrame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * The frame pipeline on the server (spec: .context/specs/integration-packages.md, Frame pipeline):
 * the fixture package composes into frames by upper-casing the text of the elements its data
 * names. Every server render, the version preview and the answers to clients that do not compose
 * the package's part themselves (the native apps, a browser where the package's client did not
 * load or does not compose, a signed-out guest) carry its part; what such a client sends back is
 * stored without it; `doop.bumpRender` retires a cached render and `doop.restyle` sends those
 * clients the frame again; a page load waits for the package's data; and the package hears of
 * every frame write once it is committed.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')
/* the title in the canvas's ink: a client that composes is sent it without the token's value */
const DESIGN =
  '<!doctype html><html><head></head><body><h1 data-doop-id="title" style="color:var(--ink)">Hello world</h1><p data-doop-id="note">quiet note</p></body></html>'

interface Calls {
  loads: { pageIds: string[]; frameIds: string[] }[]
  evictions: { pageIds: string[] }[]
  written: ({ frameId: string; name: string } | { frameId: string; deleted: true })[]
  renderKeys: Record<string, number>
}

let server: Server
let packagesDir: string
let owner: Client
let canvas: Canvas
let page: Frame
let plain: Frame

const fixture = (route: string) => `/api/canvases/${canvas.id}/fixture${route}`
const upper = async (frameId: string, elementIds: string[]) =>
  expect((await owner.put(fixture('/upper'), { frameId, elementIds })).status).toBe(204)
const calls = async (): Promise<Calls> => (await owner.get(fixture('/calls'))).json()
/* a browser that composes the canvas's part and the fixture's itself */
const composing = (pathname: string, init: RequestInit = {}) =>
  owner.req(pathname, { ...init, headers: { [COMPOSES_HEADER]: '1', [COMPOSES_INTEGRATIONS_HEADER]: 'fixture' } })
const frameOf = async (frameId: string, read = owner.get.bind(owner)): Promise<Frame> =>
  ((await (await read(`/api/canvases/${canvas.id}`)).json()) as Canvas).frames.find((f) => f.id === frameId)!
const stored = (frameId: string) => frameOf(frameId, composing)

/** How a room client joins. A native app composes nothing; the web client composes the canvas's
 *  part, and the parts of the packages whose client composes in it, which it lists. */
interface Joining {
  composes: boolean
  integrations?: string[]
  /** signed out, on a canvas shared by link */
  guest?: boolean
  /** another canvas than the suite's */
  canvasId?: string
}

/** One client in the canvas's room: what the server sent it, in order. */
class Room {
  messages: ServerMessage[] = []
  private socket: WebSocket
  private waiters: (() => void)[] = []

  constructor({ composes, integrations, guest = false, canvasId = canvas.id }: Joining) {
    this.socket = new WebSocket(`ws://localhost:${server.port}/ws`, {
      headers: guest ? {} : { Cookie: owner.header() },
    })
    this.socket.on('open', () =>
      this.socket.send(
        JSON.stringify({
          type: 'join',
          canvasId,
          clientId: `c-${Math.random()}`,
          name: 'Owner',
          kind: 'user',
          ...(composes ? { pagesOnDemand: true, composesFrames: true } : {}),
          ...(integrations ? { composesIntegrations: integrations } : {}),
        }),
      ),
    )
    this.socket.on('message', (data) => {
      this.messages.push(JSON.parse(String(data)) as ServerMessage)
      for (const wake of this.waiters.splice(0)) wake()
    })
  }

  async next<T extends ServerMessage['type']>(
    type: T,
    matches: (message: Extract<ServerMessage, { type: T }>) => boolean = () => true,
    from = 0,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const deadline = Date.now() + 8000
    for (;;) {
      const found = this.messages
        .slice(from)
        .find(
          (message): message is Extract<ServerMessage, { type: T }> =>
            message.type === type && matches(message as Extract<ServerMessage, { type: T }>),
        )
      if (found) return found
      if (Date.now() > deadline) throw new Error(`no ${type} message`)
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
        setTimeout(resolve, 200)
      })
    }
  }

  updatesOf(frameId: string, from: number): WireFrame[] {
    return this.messages
      .slice(from)
      .flatMap((message) => (message.type === 'frame:updated' && message.frame.id === frameId ? [message.frame] : []))
  }

  send(message: unknown) {
    this.socket.send(JSON.stringify(message))
  }

  close() {
    this.socket.close()
  }
}

/** A composed document without the canvas's part: how a browser that composes that part is sent it. */
const withoutCanvasPart = (html: string) => sourceOf(html, [])

/** A write every room hears of after everything sent so far, so what they were sent is settled. */
async function settle(rooms: Room[]) {
  const marker = `settled-${Math.random()}`
  await owner.patch(`/api/frames/${plain.id}`, { name: marker })
  await Promise.all(rooms.map((room) => room.next('frame:updated', (message) => message.frame.name === marker)))
}

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir })
  owner = await new Client(server).signUp('integration-compose@test.dev', 'Owner')
  canvas = await (await owner.post('/api/canvases', { name: 'Composed' })).json()
  const ink = { name: '--ink', type: 'color', value: '#ff0000' }
  expect((await owner.post(`/api/canvases/${canvas.id}/tokens`, { tokens: [ink] })).status).toBe(200)
  page = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Page', html: DESIGN })).json()
  plain = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Plain', html: '<p>plain</p>' })).json()
  await upper(page.id, ['title'])
}, 120_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe('composing a package’s part into frames', () => {
  it('answers a client that cannot compose with the part composed in, and one that composes with the source', async () => {
    const legacy = (await frameOf(page.id)).html
    expect(legacy).toContain('>HELLO WORLD</h1>')
    expect(legacy).toContain('>quiet note</p>')
    const source = (await stored(page.id)).html
    expect(source).toContain('>Hello world</h1>')
    expect(source).not.toContain('data-fixture-upper')
    expect(source).not.toContain('data-doop-tokens')
  })

  it('answers a browser that composes the canvas’s part but not the package’s with the package’s part alone', async () => {
    const canvasOnly = { [COMPOSES_HEADER]: '1' }
    const otherPackage = { ...canvasOnly, [COMPOSES_INTEGRATIONS_HEADER]: 'other' }
    for (const headers of [canvasOnly, otherPackage]) {
      const sent = (await frameOf(page.id, (pathname) => owner.req(pathname, { headers }))).html
      expect(sent).toContain('>HELLO WORLD</h1>')
      expect(sent).toBe(withoutCanvasPart((await frameOf(page.id)).html))
      expect(sent).not.toContain('data-doop-tokens')
    }
    /* what it sends back, edited, is stored without the package's part */
    const sent = (await frameOf(page.id, (pathname) => owner.req(pathname, { headers: canvasOnly }))).html
    const edit = {
      method: 'PATCH',
      headers: canvasOnly,
      body: JSON.stringify({ html: sent.replace('quiet', 'quieter') }),
    }
    const answer = (await (await owner.req(`/api/frames/${page.id}`, edit)).json()) as Frame
    expect(answer.html).toContain('>HELLO WORLD</h1>')
    const source = (await stored(page.id)).html
    expect(source).toContain('>Hello world</h1>')
    expect(source).toContain('>quieter note</p>')
    expect(source).not.toContain('data-fixture-upper')
  })

  it('waits for the package’s loadPages before answering a read', async () => {
    expect((await owner.post(fixture('/forget'))).status).toBe(204)
    const before = (await calls()).loads.length
    /* the fixture reads its data back 200ms into its loadPages: answered sooner, it would be missing */
    expect((await frameOf(page.id)).html).toContain('>HELLO WORLD</h1>')
    const loads = (await calls()).loads.slice(before)
    expect(loads.some((load) => load.pageIds.includes(page.pageId!))).toBe(true)
  })

  it('stores what a client that cannot compose sends back without the package’s part', async () => {
    const composed = (await frameOf(page.id)).html
    const edited = composed.replace('quieter note', 'louder note')
    const answer = (await (await owner.patch(`/api/frames/${page.id}`, { html: edited })).json()) as Frame
    /* the answer to it is composed again */
    expect(answer.html).toContain('>HELLO WORLD</h1>')
    const source = (await stored(page.id)).html
    expect(source).toContain('>Hello world</h1>')
    expect(source).toContain('>louder note</p>')
    expect(source).not.toContain('data-fixture-upper')
  })

  it('always strips package additions on POST /api/canvases/:id/frames, even when the caller advertises composing the package', async () => {
    const composed = (await frameOf(page.id)).html
    /* non-composing client sending composed HTML: server strips the package's part */
    const fromLegacy = (await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, {
        name: 'CopyFromLegacy',
        html: composed,
        copiedFrom: { frameId: page.id, reason: 'frame' },
      })
    ).json()) as Frame
    expect((await stored(fromLegacy.id)).html).not.toContain('data-fixture-upper')
    expect((await stored(fromLegacy.id)).html).toContain('>Hello world</h1>')

    /* composing browser pasting clipboard HTML copied while the package was unavailable:
       `api.createFrame` only strips canvas blocks, so the server MUST still strip every package */
    const fromBrowser = (await (
      await owner.req(`/api/canvases/${canvas.id}/frames`, {
        method: 'POST',
        headers: { [COMPOSES_HEADER]: '1', [COMPOSES_INTEGRATIONS_HEADER]: 'fixture' },
        body: JSON.stringify({
          name: 'CopyFromBrowser',
          html: composed,
          copiedFrom: { frameId: page.id, reason: 'frame' },
        }),
      })
    ).json()) as Frame
    expect((await stored(fromBrowser.id)).html).not.toContain('data-fixture-upper')
    expect((await stored(fromBrowser.id)).html).toContain('>Hello world</h1>')
  })

  it('sends a room client that does not compose the package’s part the frame with it, and again when the package restyles it', async () => {
    const legacy = new Room({ composes: false })
    /* a browser where the fixture's client composes, and one where it did not load */
    const web = new Room({ composes: true, integrations: ['fixture'] })
    const without = new Room({ composes: true, integrations: [] })
    const rooms = [legacy, web, without]
    try {
      const framed = async (room: Room) =>
        (await room.next('init')).canvas.frames.find((frame) => frame.id === page.id)!.html ?? ''
      expect(await framed(legacy)).toContain('>HELLO WORLD</h1>')
      expect(await framed(web)).toContain('>Hello world</h1>')
      expect(await framed(web)).not.toContain('data-fixture-upper')
      /* the package's part alone: the canvas's is the browser's to compose */
      expect(await framed(without)).toContain('>HELLO WORLD</h1>')
      expect(await framed(without)).toBe(withoutCanvasPart(await framed(legacy)))

      const from = new Map(rooms.map((room) => [room, room.messages.length]))
      await upper(page.id, ['title', 'note'])
      await settle(rooms)
      /* the package's data is not the frame: nothing is sent until it restyles */
      for (const room of rooms) expect(room.updatesOf(page.id, from.get(room)!)).toEqual([])

      expect((await owner.post(fixture('/restyle'), { frameIds: [page.id] })).status).toBe(204)
      await settle(rooms)
      for (const room of [legacy, without]) {
        const restyled = room.updatesOf(page.id, from.get(room)!)
        expect(restyled).toHaveLength(1)
        expect(restyled[0]!.html).toContain('>LOUDER NOTE</p>')
      }
      expect(without.updatesOf(page.id, from.get(without)!)[0]!.html).not.toContain('data-doop-tokens')
      expect(web.updatesOf(page.id, from.get(web)!)).toEqual([])

      /* a restyle that changes nothing it was sent sends nothing */
      const again = new Map(rooms.map((room) => [room, room.messages.length]))
      expect((await owner.post(fixture('/restyle'), { frameIds: [page.id] })).status).toBe(204)
      await settle(rooms)
      for (const room of rooms) expect(room.updatesOf(page.id, again.get(room)!)).toEqual([])

      /* a write is sent composed to them, as the source to the browser that composes it all */
      const renamed = new Map(rooms.map((room) => [room, room.messages.length]))
      expect((await owner.patch(`/api/frames/${page.id}`, { name: 'Page renamed' })).status).toBe(200)
      const update = async (room: Room) =>
        (await room.next('frame:updated', (m) => m.frame.id === page.id, renamed.get(room))).frame.html
      expect(await update(legacy)).toContain('>HELLO WORLD</h1>')
      expect(await update(without)).toContain('>HELLO WORLD</h1>')
      expect(await update(web)).not.toContain('data-fixture-upper')

      /* and so is a page the browser reads */
      const pageId = page.pageId!
      for (const room of [web, without]) room.send({ type: 'page:load', pageId })
      const read = async (room: Room) =>
        (await room.next('page:frames', (m) => m.pageId === pageId)).frames.find((f) => f.id === page.id)!.html
      expect(await read(without)).toContain('>HELLO WORLD</h1>')
      expect(await read(web)).not.toContain('data-fixture-upper')
    } finally {
      for (const room of rooms) room.close()
    }
  })

  it('sends a signed-out guest the package’s part, whatever its browser says it composes', async () => {
    expect((await owner.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'view' })).status).toBe(200)
    /* a guest gets no room data, so no package's client has anything to compose with */
    const guest = new Room({ composes: true, integrations: ['fixture'], guest: true })
    try {
      const init = await guest.next('init')
      expect(init.integrations).toBeUndefined()
      const html = init.canvas.frames.find((frame) => frame.id === page.id)!.html
      expect(html).toContain('>HELLO WORLD</h1>')
      expect(html).not.toContain('data-doop-tokens')

      const from = guest.messages.length
      expect((await owner.patch(`/api/frames/${page.id}`, { name: 'Page seen by a guest' })).status).toBe(200)
      const updated = await guest.next('frame:updated', (m) => m.frame.id === page.id, from)
      expect(updated.frame.html).toContain('>HELLO WORLD</h1>')
    } finally {
      guest.close()
      expect((await owner.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'none' })).status).toBe(200)
    }
  })

  it('composes the part for a browser that names the package when its room data could not be read', async () => {
    const elsewhere = (await (await owner.post('/api/canvases', { name: 'initData throws' })).json()) as Canvas
    const shown = (await (
      await owner.post(`/api/canvases/${elsewhere.id}/frames`, { name: 'Page', html: DESIGN })
    ).json()) as Frame
    const named = await owner.put(`/api/canvases/${elsewhere.id}/fixture/upper`, {
      frameId: shown.id,
      elementIds: ['title'],
    })
    expect(named.status).toBe(204)
    /* its client is there, but has no data to compose with: the server composes for it, and says so */
    const web = new Room({ composes: true, integrations: ['fixture'], canvasId: elsewhere.id })
    try {
      const init = await web.next('init')
      expect(init.integrationsComposed).toEqual(['fixture'])
      const html = init.canvas.frames.find((frame) => frame.id === shown.id)!.html
      expect(html).toContain('>HELLO WORLD</h1>')
      expect(html).not.toContain('data-doop-tokens')

      const from = web.messages.length
      expect((await owner.patch(`/api/frames/${shown.id}`, { name: 'Renamed' })).status).toBe(200)
      const updated = await web.next('frame:updated', (m) => m.frame.id === shown.id, from)
      expect(updated.frame.html).toContain('>HELLO WORLD</h1>')
    } finally {
      web.close()
    }
    /* where its room data was read, the browser composes the part itself */
    const fine = new Room({ composes: true, integrations: ['fixture'] })
    try {
      expect((await fine.next('init')).integrationsComposed).toBeUndefined()
    } finally {
      fine.close()
    }
  })

  it('previews a version with the package’s part', async () => {
    const versioned = (await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Versioned', html: DESIGN })
    ).json()) as Frame
    await upper(versioned.id, ['title'])
    /* a replace files the design it overwrote */
    const replaced = await owner.patch(`/api/frames/${versioned.id}`, {
      html: '<!doctype html><html><body><main><section><h2>Another design altogether</h2></section></main></body></html>',
    })
    expect(replaced.status).toBe(200)
    const versions = await vi.waitFor(async () => {
      const filed = (await (await owner.get(`/api/frames/${versioned.id}/versions`)).json()) as { id: string }[]
      expect(filed.length).toBeGreaterThan(0)
      return filed
    })
    const version = (await (await composing(`/api/frames/${versioned.id}/versions/${versions[0]!.id}`)).json()) as {
      html: string
    }
    expect(version.html).toContain('>HELLO WORLD</h1>')
    /* a client that composes only the canvas's part (not the package's) still receives the composed version preview intact */
    const canvasOnly = (await (
      await owner.req(`/api/frames/${versioned.id}/versions/${versions[0]!.id}`, {
        headers: { [COMPOSES_HEADER]: '1' },
      })
    ).json()) as { html: string }
    expect(canvasOnly.html).toContain('>HELLO WORLD</h1>')
    expect(canvasOnly.html).toContain('data-doop-tokens')

    /* while an agent is mid-stream into the live frame, live reads skip packages,
       but a stored version preview still composes every package's part */
    const started = await owner.post(`/api/frames/${versioned.id}/append`, {
      html_chunk: '<!doctype html><html><body><h1 data-doop-id="title">Halfway',
      start: true,
      done: false,
    })
    expect(started.status).toBe(200)
    try {
      const live = await frameOf(versioned.id)
      expect(live.html).toContain('>Halfway')
      expect(live.html).not.toContain('data-fixture-upper')
      const midStreamPreview = (await (
        await composing(`/api/frames/${versioned.id}/versions/${versions[0]!.id}`)
      ).json()) as { html: string }
      expect(midStreamPreview.html).toContain('>HELLO WORLD</h1>')
    } finally {
      await owner.post(`/api/frames/${versioned.id}/append`, { html_chunk: '</h1></body></html>', done: true })
    }
  })

  it('answers GET /api/frames/:id/source with raw source HTML and composed status for non-composing clients', async () => {
    /* a non-composing client (no x-doop-composes-* headers, like iOS/Android) gets composed HTML on normal frame reads */
    const composed = await frameOf(page.id)
    expect(composed.html).toContain('>HELLO WORLD</h1>')
    expect(composed.html).toContain('data-doop-tokens')

    /* GET /api/frames/:id/source bypasses composition and returns the raw stored source HTML */
    const res = await owner.get(`/api/frames/${page.id}/source`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { html: string; updatedAt: number; composed: boolean }
    const storedPage = await stored(page.id)
    expect(body).toEqual({ html: storedPage.html, updatedAt: storedPage.updatedAt, composed: true })
    expect(body.html).toContain('>Hello world</h1>')
    expect(body.html).not.toContain('>HELLO WORLD</h1>')
    expect(body.html).not.toContain('data-fixture-upper')
    expect(body.html).not.toContain('data-doop-tokens')

    /* a frame with no package data composing into it reports composed: false */
    const plainRes = await owner.get(`/api/frames/${plain.id}/source`)
    expect(plainRes.status).toBe(200)
    const plainBody = (await plainRes.json()) as { html: string; updatedAt: number; composed: boolean }
    const storedPlain = await stored(plain.id)
    expect(plainBody).toEqual({ html: storedPlain.html, updatedAt: storedPlain.updatedAt, composed: false })
    expect(plainBody.html).not.toContain('data-doop-tokens')

    /* enforces view access control and 404 on unknown frames */
    const stranger = await new Client(server).signUp('integration-compose-stranger@test.dev', 'Stranger')
    expect((await stranger.get(`/api/frames/${page.id}/source`)).status).toBe(403)
    expect((await owner.get('/api/frames/nonexistent-frame-id/source')).status).toBe(404)
  })

  describe.skipIf(!findBrowserPath())('with a renderer', () => {
    /** a render of the page, and how many renders have read the fixture's render keys */
    async function render(): Promise<number> {
      const response = await owner.get(`/i/${page.id}.png?scale=1`)
      expect(response.status).toBe(200)
      await response.arrayBuffer()
      return (await calls()).renderKeys[page.id] ?? 0
    }

    it('keeps a render until the package bumps a key it read', async () => {
      const first = await render()
      expect(first).toBeGreaterThan(0)
      /* cached: the image cache serves it without rendering */
      expect(await render()).toBe(first)
      expect((await owner.post(fixture('/bump'), { key: 'another-frame' })).status).toBe(204)
      expect(await render()).toBe(first)
      expect((await owner.post(fixture('/bump'), { key: page.id })).status).toBe(204)
      expect(await render()).toBe(first + 1)
      /* the render read the package's data for its one frame, as a page load would */
      expect((await calls()).loads).toContainEqual(expect.objectContaining({ pageIds: [], frameIds: [page.id] }))
    }, 60_000)
  })
})

describe('a frame an agent writes whole, played back to the room', () => {
  it('reaches a client that does not compose the package’s part with it once the playback ends, a restyle meanwhile included', async () => {
    const key = ((await (await owner.post('/api/agent-keys', { name: 'playback' })).json()) as { secret: string })
      .secret
    const agentWrite = (frameId: string, html: string) =>
      fetch(`${server.base}/api/v1/frames/${frameId}/html`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${key}`, 'Doop-Agent': 'Player', 'Content-Type': 'text/html' },
        body: html,
      })
    const played = (await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Played', html: '<p>before</p>' })
    ).json()) as Frame
    await upper(played.id, ['title'])
    const legacy = new Room({ composes: false })
    const without = new Room({ composes: true, integrations: [] })
    const rooms = [legacy, without]
    try {
      await Promise.all(rooms.map((room) => room.next('init')))
      const from = new Map(rooms.map((room) => [room, room.messages.length]))
      /* a rewrite of the whole design: an agent's write plays back as a reveal */
      expect((await agentWrite(played.id, DESIGN)).status).toBe(200)
      await legacy.next('frame:streaming', (m) => m.frameId === played.id && m.active, from.get(legacy))
      /* mid-playback the package's data changes and it restyles the frame */
      await upper(played.id, ['title', 'note'])
      expect((await owner.post(fixture('/restyle'), { frameIds: [played.id] })).status).toBe(204)
      for (const room of rooms)
        await room.next('frame:streaming', (m) => m.frameId === played.id && !m.active, from.get(room))
      await settle(rooms)
      for (const room of rooms) {
        const last = room.updatesOf(played.id, from.get(room)!).at(-1)!
        expect(last.html).toContain('>HELLO WORLD</h1>')
        expect(last.html).toContain('>QUIET NOTE</p>')
      }
    } finally {
      for (const room of rooms) room.close()
    }
  }, 30_000)
})

describe('telling the package of frame writes', () => {
  it('reports a create, an update and a delete once each is committed and stored', async () => {
    const frame = (await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Watched', html: '<p>watched</p>' })
    ).json()) as Frame
    expect((await owner.patch(`/api/frames/${frame.id}`, { name: 'Watched again' })).status).toBe(200)
    expect((await owner.delete(`/api/frames/${frame.id}`)).status).toBe(200)
    await vi.waitFor(async () => {
      const written = (await calls()).written.filter((change) => change.frameId === frame.id)
      expect(written).toEqual([
        { canvasId: canvas.id, frameId: frame.id, name: 'Watched' },
        { canvasId: canvas.id, frameId: frame.id, name: 'Watched again' },
        { canvasId: canvas.id, frameId: frame.id, deleted: true },
      ])
    })
  })

  it('reports nothing for a write that was refused', async () => {
    const name = (await stored(plain.id)).name
    const refused = await owner.post(fixture('/refused-write'), { frameId: plain.id, name: 'Refused' })
    expect(refused.status).toBe(409)
    expect((await stored(plain.id)).name).toBe(name)
    /* a write after it is reported, so one before it would have been by then */
    expect((await owner.patch(`/api/frames/${plain.id}`, { name: 'After the refusal' })).status).toBe(200)
    await vi.waitFor(async () => {
      expect((await calls()).written.map((change) => 'name' in change && change.name)).toContain('After the refusal')
    })
    expect((await calls()).written.map((change) => 'name' in change && change.name)).not.toContain('Refused')
  })
})
