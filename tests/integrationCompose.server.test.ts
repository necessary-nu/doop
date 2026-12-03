import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { COMPOSES_HEADER } from '../shared/frameCompose.ts'
import { findBrowserPath } from '../server/screenshot.ts'
import type { Canvas, Frame, ServerMessage, WireFrame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * The frame pipeline on the server (spec: .context/specs/integration-packages.md, Frame pipeline):
 * the fixture package composes into frames by upper-casing the text of the elements its data
 * names. Every server render, the version preview and the answers to clients that cannot compose
 * carry its part; what such a client sends back is stored without it; `doop.bumpRender` retires a
 * cached render and `doop.restyle` sends those clients the frame again; a page load waits for the
 * package's data; and the package hears of every frame write once it is committed.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')
const DESIGN =
  '<!doctype html><html><head></head><body><h1 data-doop-id="title">Hello world</h1><p data-doop-id="note">quiet note</p></body></html>'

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
const composing = (pathname: string, init: RequestInit = {}) =>
  owner.req(pathname, { ...init, headers: { [COMPOSES_HEADER]: '1' } })
const frameOf = async (frameId: string, read = owner.get.bind(owner)): Promise<Frame> =>
  ((await (await read(`/api/canvases/${canvas.id}`)).json()) as Canvas).frames.find((f) => f.id === frameId)!
const stored = (frameId: string) => frameOf(frameId, composing)

/** One client in the canvas's room: what the server sent it, in order. */
class Room {
  messages: ServerMessage[] = []
  private socket: WebSocket
  private waiters: (() => void)[] = []

  constructor(composes: boolean) {
    this.socket = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    this.socket.on('open', () =>
      this.socket.send(
        JSON.stringify({
          type: 'join',
          canvasId: canvas.id,
          clientId: `c-${Math.random()}`,
          name: 'Owner',
          kind: 'user',
          /* the web client composes; a native app does not */
          ...(composes ? { pagesOnDemand: true, composesFrames: true } : {}),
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

  close() {
    this.socket.close()
  }
}

/** A write every room hears of after everything sent so far, so what they were sent is settled. */
async function settle(rooms: Room[]) {
  const marker = `settled-${Math.random()}`
  await owner.patch(`/api/frames/${plain.id}`, { name: marker })
  await Promise.all(rooms.map((room) => room.next('frame:updated', (message) => message.frame.name === marker)))
}

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  cpSync(FIXTURE, path.join(packagesDir, 'fixture'), { recursive: true })
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir })
  owner = await new Client(server).signUp('integration-compose@test.dev', 'Owner')
  canvas = await (await owner.post('/api/canvases', { name: 'Composed' })).json()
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
    const edited = composed.replace('quiet note', 'louder note')
    const answer = (await (await owner.patch(`/api/frames/${page.id}`, { html: edited })).json()) as Frame
    /* the answer to it is composed again */
    expect(answer.html).toContain('>HELLO WORLD</h1>')
    const source = (await stored(page.id)).html
    expect(source).toContain('>Hello world</h1>')
    expect(source).toContain('>louder note</p>')
    expect(source).not.toContain('data-fixture-upper')
  })

  it('sends a room that cannot compose the frame composed, and again when the package restyles it', async () => {
    const legacy = new Room(false)
    const web = new Room(true)
    try {
      const framed = (init: Extract<ServerMessage, { type: 'init' }>) =>
        init.canvas.frames.find((frame) => frame.id === page.id)!.html
      expect(framed(await legacy.next('init'))).toContain('>HELLO WORLD</h1>')
      expect(framed(await web.next('init'))).toContain('>Hello world</h1>')

      const from = { legacy: legacy.messages.length, web: web.messages.length }
      await upper(page.id, ['title', 'note'])
      await settle([legacy, web])
      /* the package's data is not the frame: nothing is sent until it restyles */
      expect(legacy.updatesOf(page.id, from.legacy)).toEqual([])

      expect((await owner.post(fixture('/restyle'), { frameIds: [page.id] })).status).toBe(204)
      await settle([legacy, web])
      const restyled = legacy.updatesOf(page.id, from.legacy)
      expect(restyled).toHaveLength(1)
      expect(restyled[0]!.html).toContain('>LOUDER NOTE</p>')
      expect(web.updatesOf(page.id, from.web)).toEqual([])

      /* a restyle that changes nothing it was sent sends nothing */
      const again = legacy.messages.length
      expect((await owner.post(fixture('/restyle'), { frameIds: [page.id] })).status).toBe(204)
      await settle([legacy, web])
      expect(legacy.updatesOf(page.id, again)).toEqual([])

      /* a write is sent composed to it, as the source to the browser that composes */
      const renamed = { legacy: legacy.messages.length, web: web.messages.length }
      expect((await owner.patch(`/api/frames/${page.id}`, { name: 'Page renamed' })).status).toBe(200)
      const toLegacy = await legacy.next('frame:updated', (m) => m.frame.id === page.id, renamed.legacy)
      expect(toLegacy.frame.html).toContain('>HELLO WORLD</h1>')
      const toWeb = await web.next('frame:updated', (m) => m.frame.id === page.id, renamed.web)
      expect(toWeb.frame.html).not.toContain('data-fixture-upper')
    } finally {
      legacy.close()
      web.close()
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

describe('telling the package of frame writes', () => {
  it('reports a create, an update and a delete once each is committed', async () => {
    const before = (await calls()).written.length
    const frame = (await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Watched', html: '<p>watched</p>' })
    ).json()) as Frame
    expect((await owner.patch(`/api/frames/${frame.id}`, { name: 'Watched again' })).status).toBe(200)
    expect((await owner.delete(`/api/frames/${frame.id}`)).status).toBe(200)
    await vi.waitFor(async () => {
      expect((await calls()).written.slice(before)).toEqual([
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
