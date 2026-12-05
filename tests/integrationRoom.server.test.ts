import { mkdtempSync, rmSync } from 'node:fs'
import { mountPackage } from './integrationFixtures.ts'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, type Server } from './harness.ts'
import { until } from './support/until.ts'

/**
 * An integration package's room data (spec: .context/specs/integration-packages.md, Room data),
 * against a real server with the fixture package mounted: the room's `init` carries what the
 * fixture's `initData` answers for the person joining, and `doop.broadcast` reaches the room as
 * an `integration` message once the request it was called in commits, in order with the
 * request's own writes, and never when the request is refused. Signed-out guests get neither.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')

type RoomMessage = { type: string; [key: string]: unknown }

let server: Server
let packagesDir: string
let owner: Client
let visitor: Client
let ownerId: string
let visitorId: string
let canvasId: string
let frameId: string

/** A room connection, with every message it was sent; signed out when no client is given. */
class Room {
  readonly messages: RoomMessage[] = []
  private closedWith: number | null = null
  private ws: WebSocket

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (raw) => this.messages.push(JSON.parse(String(raw)) as RoomMessage))
    ws.on('close', (code) => (this.closedWith = code))
    ws.on('error', () => {}) // the close code carries the verdict
  }

  static async join(id: string, client?: Client): Promise<Room> {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, {
      headers: client ? { Cookie: client.header() } : {},
    })
    const room = new Room(ws)
    const clientId = `t-${Math.random()}`
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId: id, clientId, name: 't', kind: 'user' })))
    await room.waitFor((message) => message.type === 'init')
    return room
  }

  get init(): RoomMessage {
    const init = this.messages.find((message) => message.type === 'init')
    if (!init) throw new Error('no init yet')
    return init
  }

  /** the `integration` messages and this test frame's `frame:updated`, in the order they came */
  get told(): unknown[] {
    return this.messages.flatMap((message): unknown[] => {
      if (message.type === 'integration') return [{ id: message.id, payload: message.payload }]
      if (message.type === 'frame:updated' && (message.frame as { id: string }).id === frameId)
        return [{ renamed: (message.frame as { name: string }).name }]
      return []
    })
  }

  waitFor(match: (message: RoomMessage) => boolean): Promise<RoomMessage> {
    return until(
      () => {
        if (this.closedWith !== null) throw new Error(`room closed with ${this.closedWith}`)
        return this.messages.find(match)
      },
      { what: String(match) },
    )
  }

  close() {
    this.ws.close()
  }
}

const said = (what: string, at: string) => (message: RoomMessage) =>
  message.type === 'integration' && JSON.stringify(message.payload) === JSON.stringify({ said: what, at })

function rename(name: string, what: string, ifUpdatedAt?: number): Promise<Response> {
  return owner.post(`/api/canvases/${canvasId}/fixture/rename`, { frameId, name, said: what, ifUpdatedAt })
}

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integration-room-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  /* a short bound on initData, so the package that never answers costs the test little */
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir, DOOP_INTEGRATIONS_HOOK_MS: '200' })
  owner = await new Client(server).signUp('room-owner@test.dev', 'Owner')
  visitor = await new Client(server).signUp('room-visitor@test.dev', 'Visitor')
  ownerId = (await (await owner.get('/api/me')).json()).id
  visitorId = (await (await visitor.get('/api/me')).json()).id
  canvasId = (await (await owner.post('/api/canvases', { name: 'Room data' })).json()).id
  frameId = (await (await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Hero' })).json()).id
  /* a signed-in visitor edits through the link; a signed-out one watches as a guest */
  expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'edit' })).status).toBe(200)
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe("the room's init", () => {
  it("carries the fixture's initData for the person joining", async () => {
    const ownerRoom = await Room.join(canvasId, owner)
    const visitorRoom = await Room.join(canvasId, visitor)
    expect(ownerRoom.init.integrations).toEqual({ fixture: { canvasId, userId: ownerId } })
    expect(visitorRoom.init.integrations).toEqual({ fixture: { canvasId, userId: visitorId } })
    ownerRoom.close()
    visitorRoom.close()
  })

  it('opens the room without the data of a package whose initData fails, answers nothing or never answers', async () => {
    for (const name of ['initData throws', 'initData answers nothing', 'initData never settles']) {
      const id = (await (await owner.post('/api/canvases', { name })).json()).id
      const room = await Room.join(id, owner)
      expect(room.init.integrations, name).toEqual({})
      room.close()
    }
  })

  it('opens, and the canvas reads, while a package’s loadPages never answers', async () => {
    const id = (await (await owner.post('/api/canvases', { name: 'loadPages never settles' })).json()).id
    const created = await owner.post(`/api/canvases/${id}/frames`, { name: 'Stalled', html: '<p>stalled</p>' })
    expect(created.status).toBe(200)
    const room = await Room.join(id, owner)
    const framesOf = (canvas: unknown) => (canvas as { frames: { html?: string }[] }).frames
    expect(framesOf(room.init.canvas).map((frame) => frame.html)).toEqual(['<p>stalled</p>'])
    room.close()
    const read = await owner.get(`/api/canvases/${id}`)
    expect(read.status).toBe(200)
    expect(framesOf(await read.json()).map((frame) => frame.html)).toEqual(['<p>stalled</p>'])
  })

  it('carries no room data for a signed-out guest', async () => {
    const guest = await Room.join(canvasId)
    expect((guest.init.canvas as { role: string }).role).toBe('view')
    expect(guest.init.integrations).toBeUndefined()
    guest.close()
  })
})

describe('doop.broadcast', () => {
  it("reaches the room once the request's writes commit, in order with them", async () => {
    const room = await Room.join(canvasId, visitor)
    expect((await rename('Committed', 'committed')).status).toBe(200)
    await room.waitFor(said('committed', 'after'))
    /* sent at once, both would have come before the rename, which waits for the commit */
    expect(room.told).toEqual([
      { id: 'fixture', payload: { said: 'committed', at: 'before' } },
      { renamed: 'Committed' },
      { id: 'fixture', payload: { said: 'committed', at: 'after' } },
    ])
    room.close()
  })

  it('never reaches the room when the write it was called in is refused', async () => {
    const room = await Room.join(canvasId, visitor)
    /* a stale version: the rename is refused after the first broadcast, and the request undone */
    expect((await rename('Refused', 'refused', 0)).status).toBe(409)
    expect((await rename('Landed', 'landed')).status).toBe(200)
    await room.waitFor(said('landed', 'after'))
    /* the room sends in order: anything of the refused request would have come first */
    expect(room.told).toEqual([
      { id: 'fixture', payload: { said: 'landed', at: 'before' } },
      { renamed: 'Landed' },
      { id: 'fixture', payload: { said: 'landed', at: 'after' } },
    ])
    room.close()
  })

  it('is sent at once outside any operation', async () => {
    const room = await Room.join(canvasId, visitor)
    expect((await owner.post(`/api/canvases/${canvasId}/fixture/later`, { said: 'later' })).status).toBe(202)
    await room.waitFor(said('later', 'later'))
    room.close()
  })

  it('is not sent to a signed-out guest', async () => {
    const member = await Room.join(canvasId, visitor)
    const guest = await Room.join(canvasId)
    expect((await rename('Members only', 'members')).status).toBe(200)
    await member.waitFor(said('members', 'after'))
    await guest.waitFor((message) => message.type === 'frame:updated')
    expect(guest.told).toEqual([{ renamed: 'Members only' }])
    member.close()
    guest.close()
  })
})

describe('a package that tells the room something while a person joins', () => {
  it('reaches the joiner after its init, never lost between the two', async () => {
    const id = (await (await owner.post('/api/canvases', { name: 'told while joining' })).json()).id
    const room = await Room.join(id, owner)
    expect(room.init.integrations).toEqual({ fixture: { canvasId: id, userId: ownerId, version: 1 } })
    await room.waitFor((message) => message.type === 'integration')
    const order = room.messages.flatMap((message) =>
      message.type === 'init' ? ['init'] : message.type === 'integration' ? [message.payload] : [],
    )
    expect(order).toEqual(['init', { version: 2 }])
    room.close()
  })
})

describe('a frame a package stamps an element id into', () => {
  it('reaches the room at the stamp, while the request that stamped it is still open', async () => {
    const room = await Room.join(canvasId, owner)
    const stamped = (await (
      await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Stamped', html: '<p>Stamp me</p>' })
    ).json()) as { id: string }
    const route = (name: string) => `/api/canvases/${canvasId}/fixture/${name}`
    const request = owner.post(route('stamp-then-hold'), { frameId: stamped.id, selector: 'body > p', key: 'stamp' })
    try {
      const shown = await until(
        () =>
          room.messages.find((message) => {
            const frame = message.frame as { id?: string; html?: string } | undefined
            return (
              message.type === 'frame:updated' && frame?.id === stamped.id && !!frame.html?.includes('data-doop-id')
            )
          }),
        { timeout: 5000, what: 'the stamped frame, while the request is held open' },
      )
      await owner.post(route('release'), { key: 'stamp' })
      const { id } = (await (await request).json()) as { id: string }
      expect((shown.frame as { html: string }).html).toContain(`data-doop-id="${id}"`)
    } finally {
      await owner.post(route('release'), { key: 'stamp' })
      room.close()
    }
  })
})
