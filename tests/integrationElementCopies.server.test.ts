import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'
import { mountPackage } from './integrationFixtures.ts'

/**
 * Where a stamped element came from (spec: .context/specs/integration-packages.md, `onElementsCopied`):
 * `PATCH /api/frames/:id` and `POST /api/canvases/:id/frames` carry an optional `copiedElements` claim
 * naming the source frame and element ids (`duplicate`, `paste`, `move`). The server verifies that each
 * `fromFrameId` names a live frame on a canvas the caller can read, both element ids pass `isElementId`,
 * and `toElementId` exists in the written frame's stored HTML; invalid or unauthorized entries are dropped
 * without failing the write. Surviving entries fire `onElementsCopied` after the destination frame is
 * stored and strictly before `onFrameWritten` tells of that write.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')

interface ElementRef {
  canvasId: string
  frameId: string
  elementId: string
}
interface ElementsCopied {
  reason: 'duplicate' | 'paste' | 'move'
  elements: { from: ElementRef; to: ElementRef }[]
}
interface RecordedElementCopy {
  reason: 'duplicate' | 'paste' | 'move'
  from: ElementRef
  to: ElementRef
  stored: boolean
}
interface Calls {
  written: (
    { frameId: string; name: string; copiedElements?: RecordedElementCopy[] } | { frameId: string; deleted: true }
  )[]
  elementsCopied: ElementsCopied[]
}

let server: Server
let packagesDir: string
let owner: Client
let stranger: Client

async function calls(client: Client, canvasId: string): Promise<Calls> {
  await server.settleWrites()
  return (await client.get(`/api/canvases/${canvasId}/fixture/calls`)).json()
}

const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

async function canvasWith(
  client: Client,
  name: string,
  frames: { name: string; html: string }[],
): Promise<{ canvas: Canvas; made: Frame[] }> {
  const canvas: Canvas = await (await client.post('/api/canvases', { name })).json()
  const made: Frame[] = []
  for (const frame of frames) made.push(await (await client.post(`/api/canvases/${canvas.id}/frames`, frame)).json())
  return { canvas, made }
}

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir })
  owner = await new Client(server).signUp('element-copies@test.dev', 'Owner')
  stranger = await new Client(server).signUp('element-copies-stranger@test.dev', 'Stranger')
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

describe('PATCH /api/frames/:id with copiedElements', () => {
  it('reports duplicate, paste and move after storage and strictly before onFrameWritten', async () => {
    const { canvas, made } = await canvasWith(owner, 'PatchCopies', [
      { name: 'Source', html: page('<h1 data-doop-id="aaa111">Title</h1><p data-doop-id="bbb222">Body</p>') },
      { name: 'Target', html: page('<div data-doop-id="ccc333">Base</div>') },
    ])
    const [source, target] = made

    /* duplicate inside the same frame */
    const dupRes = await owner.patch(`/api/frames/${source!.id}`, {
      html: page(
        '<h1 data-doop-id="aaa111">Title</h1><h1 data-doop-id="ddd444">Title</h1><p data-doop-id="bbb222">Body</p>',
      ),
      copiedElements: {
        reason: 'duplicate',
        elements: [
          { fromFrameId: source!.id, fromElementId: 'aaa111', toElementId: 'ddd444' },
          /* identical duplicate entry is deduplicated */
          { fromFrameId: source!.id, fromElementId: 'aaa111', toElementId: 'ddd444' },
        ],
      },
    })
    expect(dupRes.status).toBe(200)

    /* paste from source into target */
    const pasteRes = await owner.patch(`/api/frames/${target!.id}`, {
      html: page('<div data-doop-id="ccc333">Base</div><p data-doop-id="eee555">Body</p>'),
      copiedElements: {
        reason: 'paste',
        elements: [{ fromFrameId: source!.id, fromElementId: 'bbb222', toElementId: 'eee555' }],
      },
    })
    expect(pasteRes.status).toBe(200)

    /* cross-frame move keeping id */
    const moveRes = await owner.patch(`/api/frames/${target!.id}`, {
      html: page(
        '<div data-doop-id="ccc333">Base</div><p data-doop-id="eee555">Body</p><h1 data-doop-id="aaa111">Title</h1>',
      ),
      copiedElements: {
        reason: 'move',
        elements: [{ fromFrameId: source!.id, fromElementId: 'aaa111', toElementId: 'aaa111' }],
      },
    })
    expect(moveRes.status).toBe(200)

    const seen = await calls(owner, canvas.id)
    expect(seen.elementsCopied).toEqual([
      {
        reason: 'duplicate',
        elements: [
          {
            from: { canvasId: canvas.id, frameId: source!.id, elementId: 'aaa111' },
            to: { canvasId: canvas.id, frameId: source!.id, elementId: 'ddd444' },
          },
        ],
      },
      {
        reason: 'paste',
        elements: [
          {
            from: { canvasId: canvas.id, frameId: source!.id, elementId: 'bbb222' },
            to: { canvasId: canvas.id, frameId: target!.id, elementId: 'eee555' },
          },
        ],
      },
      {
        reason: 'move',
        elements: [
          {
            from: { canvasId: canvas.id, frameId: source!.id, elementId: 'aaa111' },
            to: { canvasId: canvas.id, frameId: target!.id, elementId: 'aaa111' },
          },
        ],
      },
    ])

    /* onElementsCopied slept COPY_DELAY_MS before recording its copy, yet onFrameWritten already saw it —
       proving onElementsCopied settled strictly before onFrameWritten, and the DB row already carried toElementId */
    const sourceWrite = seen.written
      .filter((entry) => !('deleted' in entry) && entry.frameId === source!.id && entry.copiedElements?.length)
      .at(-1)
    expect(sourceWrite && !('deleted' in sourceWrite) ? sourceWrite.copiedElements : []).toEqual([
      {
        reason: 'duplicate',
        from: { canvasId: canvas.id, frameId: source!.id, elementId: 'aaa111' },
        to: { canvasId: canvas.id, frameId: source!.id, elementId: 'ddd444' },
        stored: true,
      },
    ])

    const targetWrites = seen.written.filter(
      (entry): entry is { frameId: string; name: string; copiedElements?: RecordedElementCopy[] } =>
        !('deleted' in entry) && entry.frameId === target!.id && !!entry.copiedElements?.length,
    )
    expect(targetWrites).toHaveLength(2)
    expect(targetWrites[0]!.copiedElements).toEqual([
      {
        reason: 'paste',
        from: { canvasId: canvas.id, frameId: source!.id, elementId: 'bbb222' },
        to: { canvasId: canvas.id, frameId: target!.id, elementId: 'eee555' },
        stored: true,
      },
    ])
    expect(targetWrites[1]!.copiedElements?.at(-1)).toEqual({
      reason: 'move',
      from: { canvasId: canvas.id, frameId: source!.id, elementId: 'aaa111' },
      to: { canvasId: canvas.id, frameId: target!.id, elementId: 'aaa111' },
      stored: true,
    })
  })

  it('accepts provenance-only copiedElements PATCH without modifying html or updatedAt, strictly before destination rollback', async () => {
    const { canvas, made } = await canvasWith(owner, 'RollbackMove', [
      { name: 'Origin', html: page('<div data-doop-id="org111">Origin</div>') },
      { name: 'Copy', html: page('<div data-doop-id="org111">Copied</div>') },
    ])
    const [origin, copy] = made

    /* reverse move back onto origin without sending html, then delete copy */
    const res = await owner.patch(`/api/frames/${origin!.id}`, {
      copiedElements: {
        reason: 'move',
        elements: [
          { fromFrameId: copy!.id, fromElementId: 'org111', toElementId: 'org111' },
          /* absent from origin's stored HTML: dropped */
          { fromFrameId: copy!.id, fromElementId: 'org111', toElementId: 'miss99' },
        ],
      },
    })
    expect(res.status).toBe(200)
    const returned: Frame = await res.json()
    expect(returned.html).toBe(origin!.html)
    expect(returned.updatedAt).toBe(origin!.updatedAt)

    expect((await owner.delete(`/api/frames/${copy!.id}`)).status).toBe(200)

    const seen = await calls(owner, canvas.id)
    expect(seen.elementsCopied).toEqual([
      {
        reason: 'move',
        elements: [
          {
            from: { canvasId: canvas.id, frameId: copy!.id, elementId: 'org111' },
            to: { canvasId: canvas.id, frameId: origin!.id, elementId: 'org111' },
          },
        ],
      },
    ])
    /* no spurious onFrameWritten for the provenance-only PATCH on origin; delete of copy ran after */
    expect(seen.written.filter((entry) => !('deleted' in entry) && entry.frameId === origin!.id)).toHaveLength(1)
    expect(seen.written.some((entry) => 'deleted' in entry && entry.frameId === copy!.id)).toBe(true)
  })
})

describe('POST /api/canvases/:id/frames with copiedElements', () => {
  it('reports duplicate and move into a newly created frame strictly before onFrameWritten', async () => {
    const { canvas: srcCanvas, made } = await canvasWith(owner, 'CreateSource', [
      { name: 'Origin', html: page('<button data-doop-id="btn111">Buy</button>') },
    ])
    const { canvas: dstCanvas } = await canvasWith(owner, 'CreateDest', [])
    const [origin] = made

    const dupCreated: Frame = await (
      await owner.post(`/api/canvases/${dstCanvas.id}/frames`, {
        name: 'DetachedCopy',
        html: page('<button data-doop-id="btn222">Buy</button>'),
        copiedElements: {
          reason: 'duplicate',
          elements: [{ fromFrameId: origin!.id, fromElementId: 'btn111', toElementId: 'btn222' }],
        },
      })
    ).json()

    const movedCreated: Frame = await (
      await owner.post(`/api/canvases/${dstCanvas.id}/frames`, {
        name: 'DetachedMove',
        html: page('<button data-doop-id="btn111">Buy</button>'),
        copiedElements: {
          reason: 'move',
          elements: [{ fromFrameId: origin!.id, fromElementId: 'btn111', toElementId: 'btn111' }],
        },
      })
    ).json()

    const seen = await calls(owner, dstCanvas.id)
    expect(seen.elementsCopied).toEqual([
      {
        reason: 'duplicate',
        elements: [
          {
            from: { canvasId: srcCanvas.id, frameId: origin!.id, elementId: 'btn111' },
            to: { canvasId: dstCanvas.id, frameId: dupCreated.id, elementId: 'btn222' },
          },
        ],
      },
      {
        reason: 'move',
        elements: [
          {
            from: { canvasId: srcCanvas.id, frameId: origin!.id, elementId: 'btn111' },
            to: { canvasId: dstCanvas.id, frameId: movedCreated.id, elementId: 'btn111' },
          },
        ],
      },
    ])

    for (const [frameId, expectedId] of [
      [dupCreated.id, 'btn222'],
      [movedCreated.id, 'btn111'],
    ] as const) {
      const write = seen.written.find((entry) => !('deleted' in entry) && entry.frameId === frameId)
      expect(write && !('deleted' in write) ? write.copiedElements : []).toEqual([
        expect.objectContaining({
          to: { canvasId: dstCanvas.id, frameId, elementId: expectedId },
          stored: true,
        }),
      ])
    }
  })
})

describe('verification of copiedElements claims', () => {
  it('silently drops unauthorized, invalid, missing-source or absent-in-HTML entries without failing the write', async () => {
    const { canvas: theirs, made: theirFrames } = await canvasWith(stranger, 'StrangerPrivate', [
      { name: 'Secret', html: page('<p data-doop-id="sec111">Private</p>') },
    ])
    const { canvas: mine, made: myFrames } = await canvasWith(owner, 'OwnerVerify', [
      { name: 'Mine', html: page('<p data-doop-id="ok1111">Mine</p>') },
    ])
    const [secret] = theirFrames
    const [myFrame] = myFrames

    /* all invalid/unauthorized: write succeeds and onElementsCopied is not called */
    const allBad = await owner.patch(`/api/frames/${myFrame!.id}`, {
      html: page('<p data-doop-id="ok1111">Mine</p><p data-doop-id="ok2222">Added</p><!-- data-doop-id="cmt999" -->'),
      copiedElements: {
        reason: 'paste',
        elements: [
          /* unreadable private canvas */
          { fromFrameId: secret!.id, fromElementId: 'sec111', toElementId: 'ok2222' },
          /* nonexistent source frame */
          { fromFrameId: 'does-not-exist', fromElementId: 'ok1111', toElementId: 'ok2222' },
          /* invalid element id format */
          { fromFrameId: myFrame!.id, fromElementId: 'NOT_VALID!', toElementId: 'ok2222' },
          { fromFrameId: myFrame!.id, fromElementId: 'ok1111', toElementId: 'bad-id' },
          /* valid format, but not present as an element attribute in saved HTML (only in a comment or absent) */
          { fromFrameId: myFrame!.id, fromElementId: 'ok1111', toElementId: 'absent' },
          { fromFrameId: myFrame!.id, fromElementId: 'ok1111', toElementId: 'cmt999' },
        ],
      },
    })
    expect(allBad.status).toBe(200)
    expect((await calls(owner, mine.id)).elementsCopied).toEqual([])
    expect((await calls(stranger, theirs.id)).elementsCopied).toEqual([])

    /* mix of invalid and one valid entry: only the valid entry is delivered */
    const mixed = await owner.patch(`/api/frames/${myFrame!.id}`, {
      html: page('<p data-doop-id="ok1111">Mine</p><p data-doop-id="ok3333">Valid copy</p>'),
      copiedElements: {
        reason: 'duplicate',
        elements: [
          { fromFrameId: secret!.id, fromElementId: 'sec111', toElementId: 'ok3333' },
          { fromFrameId: myFrame!.id, fromElementId: 'ok1111', toElementId: 'absent' },
          { fromFrameId: myFrame!.id, fromElementId: 'ok1111', toElementId: 'ok3333' },
        ],
      },
    })
    expect(mixed.status).toBe(200)
    expect((await calls(owner, mine.id)).elementsCopied).toEqual([
      {
        reason: 'duplicate',
        elements: [
          {
            from: { canvasId: mine.id, frameId: myFrame!.id, elementId: 'ok1111' },
            to: { canvasId: mine.id, frameId: myFrame!.id, elementId: 'ok3333' },
          },
        ],
      },
    ])
  })

  it('requires edit access on the source canvas for move claims while allowing read-only paste/duplicate', async () => {
    const { canvas: shared, made: sharedFrames } = await canvasWith(owner, 'SharedSource', [
      { name: 'Shared', html: page('<p data-doop-id="shr111">Shared</p>') },
    ])
    const { canvas: dest, made: destFrames } = await canvasWith(stranger, 'StrangerDest', [
      { name: 'Dest', html: page('<p data-doop-id="dst111">Dest</p>') },
    ])
    const [sharedFrame] = sharedFrames
    const [destFrame] = destFrames

    /* share read-only ('view') */
    expect((await owner.patch(`/api/canvases/${shared.id}`, { linkAccess: 'view' })).status).toBe(200)

    /* viewer cannot claim a move via PATCH or POST, but writes still succeed */
    expect(
      (
        await stranger.patch(`/api/frames/${destFrame!.id}`, {
          html: page('<p data-doop-id="dst111">Dest</p><p data-doop-id="shr111">Stolen?</p>'),
          copiedElements: {
            reason: 'move',
            elements: [{ fromFrameId: sharedFrame!.id, fromElementId: 'shr111', toElementId: 'shr111' }],
          },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await stranger.post(`/api/canvases/${dest.id}/frames`, {
          name: 'ViewerMoveCreate',
          html: page('<p data-doop-id="shr111">Stolen?</p>'),
          copiedElements: {
            reason: 'move',
            elements: [{ fromFrameId: sharedFrame!.id, fromElementId: 'shr111', toElementId: 'shr111' }],
          },
        })
      ).status,
    ).toBe(200)
    expect((await calls(stranger, dest.id)).elementsCopied).toEqual([])

    /* viewer CAN still paste from a readable canvas */
    expect(
      (
        await stranger.patch(`/api/frames/${destFrame!.id}`, {
          html: page('<p data-doop-id="dst111">Dest</p><p data-doop-id="cpy222">Pasted</p>'),
          copiedElements: {
            reason: 'paste',
            elements: [{ fromFrameId: sharedFrame!.id, fromElementId: 'shr111', toElementId: 'cpy222' }],
          },
        })
      ).status,
    ).toBe(200)

    /* comment-only access still cannot claim a move */
    expect((await owner.patch(`/api/canvases/${shared.id}`, { linkAccess: 'comment' })).status).toBe(200)
    expect(
      (
        await stranger.patch(`/api/frames/${destFrame!.id}`, {
          html: page('<p data-doop-id="dst111">Dest</p><p data-doop-id="shr111">CommentMove</p>'),
          copiedElements: {
            reason: 'move',
            elements: [{ fromFrameId: sharedFrame!.id, fromElementId: 'shr111', toElementId: 'shr111' }],
          },
        })
      ).status,
    ).toBe(200)

    /* once granted edit access, move claims via PATCH and POST both succeed */
    expect((await owner.patch(`/api/canvases/${shared.id}`, { linkAccess: 'edit' })).status).toBe(200)
    expect(
      (
        await stranger.patch(`/api/frames/${destFrame!.id}`, {
          html: page('<p data-doop-id="dst111">Dest</p><p data-doop-id="shr111">EditorMove</p>'),
          copiedElements: {
            reason: 'move',
            elements: [{ fromFrameId: sharedFrame!.id, fromElementId: 'shr111', toElementId: 'shr111' }],
          },
        })
      ).status,
    ).toBe(200)
    const createdMove: Frame = await (
      await stranger.post(`/api/canvases/${dest.id}/frames`, {
        name: 'EditorMoveCreate',
        html: page('<p data-doop-id="mov333">EditorMoveCreate</p>'),
        copiedElements: {
          reason: 'move',
          elements: [{ fromFrameId: sharedFrame!.id, fromElementId: 'shr111', toElementId: 'mov333' }],
        },
      })
    ).json()

    expect((await calls(stranger, dest.id)).elementsCopied).toEqual([
      {
        reason: 'paste',
        elements: [
          {
            from: { canvasId: shared.id, frameId: sharedFrame!.id, elementId: 'shr111' },
            to: { canvasId: dest.id, frameId: destFrame!.id, elementId: 'cpy222' },
          },
        ],
      },
      {
        reason: 'move',
        elements: [
          {
            from: { canvasId: shared.id, frameId: sharedFrame!.id, elementId: 'shr111' },
            to: { canvasId: dest.id, frameId: destFrame!.id, elementId: 'shr111' },
          },
        ],
      },
      {
        reason: 'move',
        elements: [
          {
            from: { canvasId: shared.id, frameId: sharedFrame!.id, elementId: 'shr111' },
            to: { canvasId: dest.id, frameId: createdMove.id, elementId: 'mov333' },
          },
        ],
      },
    ])
  })

  it('delivers > 500 copiedElements atomically in one notice before onFrameWritten and deduplicates per toElementId', async () => {
    const count = 600
    const srcItems = Array.from(
      { length: count },
      (_, i) => `<p data-doop-id="s${String(i).padStart(5, '0')}">S${i}</p>`,
    ).join('')
    const dstItems = Array.from(
      { length: count },
      (_, i) => `<p data-doop-id="d${String(i).padStart(5, '0')}">D${i}</p>`,
    ).join('')
    const { canvas, made } = await canvasWith(owner, 'LargeCopy', [{ name: 'Big', html: page(srcItems) }])
    const [frame] = made

    const entries = Array.from({ length: count }, (_, i) => ({
      fromFrameId: frame!.id,
      fromElementId: `s${String(i).padStart(5, '0')}`,
      toElementId: `d${String(i).padStart(5, '0')}`,
    }))
    /* include a duplicate claim targeting the same destination element — only the first must stand */
    const res = await owner.patch(`/api/frames/${frame!.id}`, {
      html: page(srcItems + dstItems),
      copiedElements: {
        reason: 'duplicate',
        elements: [...entries, { fromFrameId: frame!.id, fromElementId: 's00001', toElementId: 'd00000' }],
      },
    })
    expect(res.status).toBe(200)

    const recorded = await calls(owner, canvas.id)
    expect(recorded.elementsCopied).toHaveLength(1)
    expect(recorded.elementsCopied[0]!.reason).toBe('duplicate')
    expect(recorded.elementsCopied[0]!.elements).toHaveLength(count)
    expect(recorded.elementsCopied[0]!.elements[0]!.from.elementId).toBe('s00000')
    expect(recorded.elementsCopied[0]!.elements[count - 1]!.to.elementId).toBe('d00599')
    /* every single one of the 600 copied elements was already in place when onFrameWritten ran */
    const write = recorded.written.find(
      (entry) => !('deleted' in entry) && entry.frameId === frame!.id && entry.copiedElements?.length,
    )
    expect(write && !('deleted' in write) ? write.copiedElements : []).toHaveLength(count)
  })
})
