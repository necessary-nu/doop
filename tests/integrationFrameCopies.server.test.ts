import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { COMPOSES_HEADER } from '../shared/frameCompose.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Where a frame came from (spec: .context/specs/integration-packages.md, `onFramesCopied`): a
 * package keeping data per frame and per element id hears which frame each new one was made from
 * when a page or a canvas is duplicated (or copied from the Community gallery), when a frame is
 * duplicated or pasted, and when the editor's undo brings a deleted frame back under a new id;
 * and it hears of every one of those frames through `onFrameWritten` too. A claim the server
 * cannot check (a frame deleted on another canvas, one on a canvas the person cannot read) makes
 * the frame all the same, as a new one.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')
const DESIGN = (text: string) =>
  `<!doctype html><html><head></head><body><h1 data-doop-id="title1">${text}</h1></body></html>`

interface Ref {
  canvasId: string
  frameId: string
}
interface Copied {
  reason: string
  frames: { from: Ref; to: Ref }[]
}
interface Calls {
  written: ({ frameId: string; name: string } | { frameId: string; deleted: true })[]
  copied: Copied[]
}

let server: Server
let packagesDir: string
let owner: Client
let stranger: Client

const calls = async (client: Client, canvasId: string): Promise<Calls> =>
  (await client.get(`/api/canvases/${canvasId}/fixture/calls`)).json()
const writtenIds = (seen: Calls) => seen.written.flatMap((call) => ('deleted' in call ? [] : [call.frameId]))
const pairs = (copied: Copied) => copied.frames.map(({ from, to }) => [from.frameId, to.frameId])
/** a list's items in one order, to compare lists whose order says nothing */
const inOrder = (list: unknown[]) => list.map((item) => JSON.stringify(item)).sort((a, b) => a.localeCompare(b))

async function canvasWith(client: Client, name: string, frames: string[]): Promise<{ canvas: Canvas; made: Frame[] }> {
  const canvas: Canvas = await (await client.post('/api/canvases', { name })).json()
  const made: Frame[] = []
  for (const frame of frames)
    made.push(
      await (await client.post(`/api/canvases/${canvas.id}/frames`, { name: frame, html: DESIGN(frame) })).json(),
    )
  return { canvas, made }
}

const create = (client: Client, canvasId: string, body: Record<string, unknown>) =>
  client.post(`/api/canvases/${canvasId}/frames`, { name: 'Made', html: DESIGN('Made'), ...body })

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  cpSync(FIXTURE, path.join(packagesDir, 'fixture'), { recursive: true })
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir })
  owner = await new Client(server).signUp('integration-copies@test.dev', 'Owner')
  stranger = await new Client(server).signUp('integration-copies-stranger@test.dev', 'Stranger')
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe('duplicating', () => {
  it('a page tells each copy’s source, then writes each copy, its element ids kept', async () => {
    const { canvas, made } = await canvasWith(owner, 'Pages', ['Home', 'About'])
    const res = await owner.post(`/api/canvases/${canvas.id}/pages/${made[0]!.pageId}/duplicate`)
    expect(res.status).toBe(200)
    const { frames } = (await res.json()) as { frames: Frame[] }
    const seen = await calls(owner, canvas.id)
    expect(seen.copied).toHaveLength(1)
    const [copied] = seen.copied
    expect(copied!.reason).toBe('page')
    const byName = new Map(frames.map((frame) => [frame.name, frame.id]))
    expect(inOrder(pairs(copied!))).toEqual(inOrder(made.map((frame) => [frame.id, byName.get(frame.name)])))
    for (const { from, to } of copied!.frames) {
      expect(from.canvasId).toBe(canvas.id)
      expect(to.canvasId).toBe(canvas.id)
    }
    expect(writtenIds(seen)).toEqual(expect.arrayContaining(frames.map((frame) => frame.id)))
    for (const frame of frames) expect(frame.html).toContain('data-doop-id="title1"')
  })

  it('a canvas tells each copy’s source on the new canvas, and writes each copy', async () => {
    const { canvas, made } = await canvasWith(owner, 'Whole', ['Home', 'About'])
    const res = await owner.post(`/api/canvases/${canvas.id}/duplicate`)
    expect(res.status).toBe(200)
    const copy = (await res.json()) as Canvas
    const seen = await calls(owner, copy.id)
    expect(seen.copied).toHaveLength(1)
    const [copied] = seen.copied
    expect(copied!.reason).toBe('canvas')
    const byName = new Map(copy.frames.map((frame) => [frame.name, frame.id]))
    expect(inOrder(pairs(copied!))).toEqual(inOrder(made.map((frame) => [frame.id, byName.get(frame.name)])))
    for (const { from, to } of copied!.frames) {
      expect(from.canvasId).toBe(canvas.id)
      expect(to.canvasId).toBe(copy.id)
    }
    expect(inOrder(writtenIds(seen))).toEqual(inOrder(copy.frames.map((frame) => frame.id)))
    const stored: Canvas = await (
      await owner.req(`/api/canvases/${copy.id}`, { headers: { [COMPOSES_HEADER]: '1' } })
    ).json()
    for (const frame of stored.frames) expect(frame.html).toContain('data-doop-id="title1"')
  })

  it('a Community listing tells its copies as such, on the copier’s canvas', async () => {
    const { canvas, made } = await canvasWith(owner, 'Listed', ['Hero'])
    const published = await owner.put(`/api/canvases/${canvas.id}/publish`, {
      description: 'A hero.',
      category: 'website',
    })
    expect(published.status).toBe(200)
    const res = await stranger.post(`/api/community/${canvas.id}/copy`)
    expect(res.status).toBe(200)
    const copy = (await res.json()) as Canvas
    const seen = await calls(stranger, copy.id)
    expect(seen.copied.map((copied) => copied.reason)).toEqual(['community'])
    expect(pairs(seen.copied[0]!)).toEqual([[made[0]!.id, copy.frames[0]!.id]])
    expect(writtenIds(seen)).toEqual([copy.frames[0]!.id])
  })
})

describe('a frame made from another', () => {
  it('brought back by undo is told as that frame restored, once', async () => {
    const { canvas, made } = await canvasWith(owner, 'Undo', ['Doomed'])
    const [doomed] = made
    expect((await owner.delete(`/api/frames/${doomed!.id}`)).status).toBe(200)
    const restored: Frame = await (
      await create(owner, canvas.id, { copiedFrom: { frameId: doomed!.id, reason: 'restore' } })
    ).json()
    let seen = await calls(owner, canvas.id)
    expect(seen.copied).toEqual([
      {
        reason: 'restore',
        frames: [
          { from: { canvasId: canvas.id, frameId: doomed!.id }, to: { canvasId: canvas.id, frameId: restored.id } },
        ],
      },
    ])
    expect(writtenIds(seen)).toContain(restored.id)
    expect(restored.html).toContain('data-doop-id="title1"')

    /* a deletion is brought back once: a second claim makes a new frame */
    const again: Frame = await (
      await create(owner, canvas.id, { copiedFrom: { frameId: doomed!.id, reason: 'restore' } })
    ).json()
    seen = await calls(owner, canvas.id)
    expect(seen.copied).toHaveLength(1)
    expect(writtenIds(seen)).toContain(again.id)
  })

  it('duplicated or pasted from a canvas the person can read is told as a copy', async () => {
    const { canvas: source, made } = await canvasWith(owner, 'Source', ['Card'])
    const { canvas: target } = await canvasWith(owner, 'Target', [])
    const pasted: Frame = await (
      await create(owner, target.id, { copiedFrom: { frameId: made[0]!.id, reason: 'frame' } })
    ).json()
    expect((await calls(owner, target.id)).copied).toEqual([
      {
        reason: 'frame',
        frames: [
          { from: { canvasId: source.id, frameId: made[0]!.id }, to: { canvasId: target.id, frameId: pasted.id } },
        ],
      },
    ])
  })

  it('claimed from what the person cannot reach is made as a new frame', async () => {
    const { canvas: theirs, made } = await canvasWith(stranger, 'Theirs', ['Private', 'Gone'])
    expect((await stranger.delete(`/api/frames/${made[1]!.id}`)).status).toBe(200)
    const { canvas: mine } = await canvasWith(owner, 'Mine', [])
    const claims = [
      { frameId: made[0]!.id, reason: 'frame' },
      { frameId: made[1]!.id, reason: 'restore' },
      { frameId: made[0]!.id, reason: 'restore' },
      { frameId: 'never-was', reason: 'frame' },
    ]
    const ids: string[] = []
    for (const copiedFrom of claims) {
      const res = await create(owner, mine.id, { copiedFrom })
      expect(res.status, JSON.stringify(copiedFrom)).toBe(200)
      ids.push(((await res.json()) as Frame).id)
    }
    const seen = await calls(owner, mine.id)
    expect(seen.copied).toEqual([])
    expect(writtenIds(seen)).toEqual(expect.arrayContaining(ids))
    expect((await calls(stranger, theirs.id)).copied).toEqual([])
  })
})
