import { beforeAll, expect, it, vi } from 'vitest'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import type { Frame } from '../shared/types.ts'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'

/* A frame saved moments before its canvas is deleted is waiting on its debounce. Deleting the
   canvas must drop that write as deleting the frame does: the timer holds the frame itself, not
   the store's copy, so it would otherwise insert the row of a canvas that is gone (frames have
   no foreign key to their canvas), keeping the deleted canvas's HTML in the database for good. */
vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const persist = await import('../server/db/persist.ts')

beforeAll(async () => {
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  await migrate(db as unknown as ReturnType<typeof pgliteDrizzle>, { migrationsFolder: 'server/db/migrations' })
})

const frame: Frame = {
  id: 'frame-of-deleted',
  canvasId: 'canvas-deleted',
  name: 'Hero',
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html: '<p>private</p>',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ana',
}

it('drops the debounced write of a frame whose canvas is deleted', async () => {
  persist.saveFrame(frame)
  expect(persist.frameWritePending(frame.id)).toBe(true)
  persist.deleteCanvas(frame.canvasId, [frame.id])
  expect(persist.frameWritePending(frame.id)).toBe(false)
  expect(persist.pendingWrites().frames).toBe(0)
  /* past the debounce, when the write would have run */
  await new Promise((resolve) => setTimeout(resolve, 600))
  await persist.settleWrites(() => undefined)
  expect(await db.select().from(t.frames).where(eq(t.frames.canvasId, frame.canvasId))).toEqual([])
})

it('uses monotonic generations so a stale in-flight write cannot clear a newer dirty save', async () => {
  const f: Frame = { ...frame, id: 'monotonic-frame', canvasId: 'monotonic-canvas', html: '<p>v1</p>' }
  let releaseFirst!: () => void
  const origInsert = db.insert.bind(db)
  let calls = 0
  const insertSpy = vi.spyOn(db, 'insert').mockImplementation(((table: unknown) => {
    const query = origInsert(table as never)
    if (table !== t.frames) return query
    calls++
    if (calls !== 1) return query
    const origValues = query.values.bind(query)
    return {
      values: (...args: unknown[]) => {
        const builder = origValues(...(args as Parameters<typeof origValues>))
        const origConflict = builder.onConflictDoUpdate.bind(builder)
        return {
          onConflictDoUpdate: (...cArgs: unknown[]) => {
            const p = origConflict(...(cArgs as Parameters<typeof origConflict>))
            return new Promise((resolve, reject) => {
              releaseFirst = () => void p.then(resolve, reject)
            })
          },
        }
      },
    }
  }) as unknown as typeof db.insert)
  try {
    /* Write 1 starts and blocks in flight */
    persist.saveFrame(f, true)
    await vi.waitFor(() => expect(calls).toBe(1))
    /* Write 2 runs immediately and finishes, clearing dirtyFrames */
    f.html = '<p>v2</p>'
    await persist.saveFrameNow(f)
    expect(persist.frameWritePending(f.id)).toBe(false)
    /* Save 3 marks the frame dirty again on a debounce timer */
    f.html = '<p>v3</p>'
    persist.saveFrame(f)
    let resolved = false
    const waiting = persist.frameStored(f.id).then(() => {
      resolved = true
    })
    /* Stale Write 1 now finishes: its old generation must NOT clear Save 3 or resolve frameStored */
    releaseFirst()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(persist.frameWritePending(f.id)).toBe(true)
    expect(resolved).toBe(false)
    /* Flushing Save 3 resolves frameStored */
    await persist.settleWrites((id) => (id === f.id ? f : undefined))
    await waiting
    expect(resolved).toBe(true)
    expect(persist.frameWritePending(f.id)).toBe(false)
  } finally {
    insertSpy.mockRestore()
  }
})

it('retries a failed background frame write with backoff so frameStored resolves once the DB recovers', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const f: Frame = { ...frame, id: 'retry-frame', canvasId: 'retry-canvas', html: '<p>retry</p>' }
  const origInsert = db.insert.bind(db)
  let failOnce = true
  const insertSpy = vi.spyOn(db, 'insert').mockImplementation(((table: unknown) => {
    if (table === t.frames && failOnce) {
      failOnce = false
      throw new Error('transient db outage')
    }
    return origInsert(table as never)
  }) as unknown as typeof db.insert)
  try {
    persist.saveFrame(f, true)
    const stored = persist.frameStored(f.id)
    /* still dirty right after the transient failure, with a retry timer scheduled */
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(persist.frameWritePending(f.id)).toBe(true)
    /* the 1s backoff timer retries automatically even without retryFrameWrite / eviction */
    await stored
    expect(persist.frameWritePending(f.id)).toBe(false)
    const rows = await db.select().from(t.frames).where(eq(t.frames.id, f.id))
    expect(rows[0]?.html).toBe('<p>retry</p>')
  } finally {
    insertSpy.mockRestore()
    vi.restoreAllMocks()
  }
})

it('waits for an in-flight frame write before running deleteFrame so the write cannot resurrect the row', async () => {
  const f: Frame = { ...frame, id: 'race-frame', canvasId: 'race-canvas', html: '<p>in-flight</p>' }
  let releaseWrite!: () => void
  const origInsert = db.insert.bind(db)
  let started = false
  const insertSpy = vi.spyOn(db, 'insert').mockImplementation(((table: unknown) => {
    const query = origInsert(table as never)
    if (table !== t.frames) return query
    const origValues = query.values.bind(query)
    return {
      values: (...args: unknown[]) => {
        const builder = origValues(...(args as Parameters<typeof origValues>))
        const origConflict = builder.onConflictDoUpdate.bind(builder)
        return {
          onConflictDoUpdate: (...cArgs: unknown[]) => {
            started = true
            const p = origConflict(...(cArgs as Parameters<typeof origConflict>))
            return new Promise((resolve, reject) => {
              releaseWrite = () => void p.then(resolve, reject)
            })
          },
        }
      },
    }
  }) as unknown as typeof db.insert)
  try {
    persist.saveFrame(f, true)
    await vi.waitFor(() => expect(started).toBe(true))
    persist.deleteFrame(f.id)
    const deleted = persist.frameDeleted(f.id)
    /* release the in-flight upsert: deleteFrame must wait for it and then delete the row */
    releaseWrite()
    await deleted
    await persist.settleWrites(() => undefined)
    expect(await db.select().from(t.frames).where(eq(t.frames.id, f.id))).toEqual([])
  } finally {
    insertSpy.mockRestore()
  }
})

it('retries failed deleteFrame and deleteCanvas with backoff and holds notices until deletion actually lands', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const f: Frame = { ...frame, id: 'del-retry-frame', canvasId: 'del-retry-canvas', html: '<p>keep</p>' }
  await persist.saveFrameNow(f)

  const origTransaction = db.transaction.bind(db)
  let failAttempts = 0
  const txSpy = vi.spyOn(db, 'transaction').mockImplementation(((fn: unknown, ...rest: unknown[]) => {
    failAttempts += 1
    if (failAttempts === 1 || failAttempts === 3) {
      return Promise.reject(new Error('transient delete outage'))
    }
    return (origTransaction as (...args: unknown[]) => Promise<unknown>)(fn, ...rest)
  }) as unknown as typeof db.transaction)

  try {
    persist.deleteFrame(f.id)
    let frameNoticeReleased = false
    const waitFrame = persist.frameDeleted(f.id).then(() => {
      frameNoticeReleased = true
    })
    /* immediately after the failed first attempt, the row is still on disk and notice MUST NOT release */
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(frameNoticeReleased).toBe(false)
    expect(await db.select().from(t.frames).where(eq(t.frames.id, f.id))).toHaveLength(1)
    /* after the 1s backoff retry succeeds, the row is gone and the notice releases */
    await waitFrame
    expect(frameNoticeReleased).toBe(true)
    expect(await db.select().from(t.frames).where(eq(t.frames.id, f.id))).toEqual([])

    /* same durability guarantee for deleteCanvas */
    const canvasId = 'del-retry-canvas-2'
    await db.insert(t.canvases).values({ id: canvasId, name: 'Temp', createdAt: 1, updatedAt: 1 })
    let canvasNoticeReleased = false
    let canvasDeletedPromise!: Promise<void>
    persist.deleteCanvasesThrough(() => [
      (_id, deleted) => {
        canvasDeletedPromise = deleted.then(() => {
          canvasNoticeReleased = true
        })
        return canvasDeletedPromise
      },
    ])
    persist.deleteCanvas(canvasId, [])
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(canvasNoticeReleased).toBe(false)
    expect(await db.select().from(t.canvases).where(eq(t.canvases.id, canvasId))).toHaveLength(1)
    await canvasDeletedPromise
    expect(canvasNoticeReleased).toBe(true)
    expect(await db.select().from(t.canvases).where(eq(t.canvases.id, canvasId))).toEqual([])
  } finally {
    persist.deleteCanvasesThrough(() => [])
    txSpy.mockRestore()
    vi.restoreAllMocks()
  }
})

it('deletes a canvas and records missed deletions atomically in one transaction, rolling back both on failure', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const canvasId = 'atomic-missed-canvas'
  const f: Frame = { ...frame, id: 'atomic-missed-frame', canvasId, html: '<p>atomic</p>' }
  await db.insert(t.canvases).values({ id: canvasId, name: 'Atomic', createdAt: 1, updatedAt: 1 })
  await persist.saveFrameNow(f)

  let attempts = 0
  let done!: () => void
  const deletedDone = new Promise<void>((resolve) => {
    done = resolve
  })
  persist.deleteCanvasInTxThrough(async (tx, id) => {
    if (id !== canvasId) return
    attempts += 1
    if (attempts === 1) throw new Error('missed-deletion insert failed inside tx')
    await tx.insert(t.integrationMissedDeletions).values({
      packageId: 'absent-pkg',
      kind: 'canvas',
      subjectId: id,
      at: 1,
    })
  })
  persist.deleteCanvasesThrough(() => [(_id, deleted) => deleted.finally(done)])
  try {
    persist.deleteCanvas(canvasId, [f.id])
    /* after attempt 1 fails inside the tx, Postgres must have rolled back BOTH canvas & frame deletes */
    await vi.waitFor(() => expect(attempts).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(await db.select().from(t.canvases).where(eq(t.canvases.id, canvasId))).toHaveLength(1)
    expect(await db.select().from(t.frames).where(eq(t.frames.id, f.id))).toHaveLength(1)
    expect(
      await db.select().from(t.integrationMissedDeletions).where(eq(t.integrationMissedDeletions.subjectId, canvasId)),
    ).toEqual([])

    /* on retry, canvas, frames, and missed-deletion row commit together */
    await deletedDone
    expect(attempts).toBe(2)
    expect(await db.select().from(t.canvases).where(eq(t.canvases.id, canvasId))).toEqual([])
    expect(await db.select().from(t.frames).where(eq(t.frames.id, f.id))).toEqual([])
    expect(
      await db.select().from(t.integrationMissedDeletions).where(eq(t.integrationMissedDeletions.subjectId, canvasId)),
    ).toHaveLength(1)
  } finally {
    persist.deleteCanvasInTxThrough(undefined)
    persist.deleteCanvasesThrough(() => [])
    vi.restoreAllMocks()
  }
})

it('waits for an in-flight saveCanvas upsert before deleteCanvas so it cannot resurrect the canvas', async () => {
  const canvasId = 'race-canvas'
  let releaseSave!: () => void
  let started = false
  const origInsert = db.insert.bind(db)
  const insertSpy = vi.spyOn(db, 'insert').mockImplementation(((table: unknown) => {
    const query = origInsert(table as never)
    if (table !== t.canvases) return query
    const origValues = query.values.bind(query)
    return {
      values: (...args: unknown[]) => {
        const builder = origValues(...(args as Parameters<typeof origValues>))
        const origConflict = builder.onConflictDoUpdate.bind(builder)
        return {
          onConflictDoUpdate: (...cArgs: unknown[]) => {
            started = true
            const p = origConflict(...(cArgs as Parameters<typeof origConflict>))
            return new Promise((resolve, reject) => {
              releaseSave = () => void p.then(resolve, reject)
            })
          },
        }
      },
    }
  }) as unknown as typeof db.insert)
  try {
    persist.saveCanvas({
      id: canvasId,
      name: 'Racing',
      frames: [],
      createdAt: 1,
      updatedAt: 1,
    })
    await vi.waitFor(() => expect(started).toBe(true))
    persist.deleteCanvas(canvasId, [])
    releaseSave()
    await persist.settleWrites(() => undefined)
    expect(await db.select().from(t.canvases).where(eq(t.canvases.id, canvasId))).toEqual([])
  } finally {
    insertSpy.mockRestore()
  }
})

it('rejects pending delete and write waiters on shutdown so queueNotice skips unpersisted notices without hanging', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { noticesSettled, queueNotice } = await import('../server/integrationHooks.ts')
  const f: Frame = { ...frame, id: 'shutdown-fail-frame', canvasId: 'shutdown-fail-canvas', html: '<p>stuck</p>' }
  const txSpy = vi.spyOn(db, 'transaction').mockImplementation((() => {
    return Promise.reject(new Error('db permanently offline'))
  }) as unknown as typeof db.transaction)
  const insertSpy = vi.spyOn(db, 'insert').mockImplementation((() => ({
    values: () => ({
      onConflictDoUpdate: () => Promise.reject(new Error('db permanently offline')),
    }),
  })) as unknown as typeof db.insert)
  try {
    /* queue a frame write and a frame delete that will both fail on shutdown */
    const fWrite: Frame = { ...frame, id: 'shutdown-write-frame', canvasId: 'shutdown-fail-canvas', html: '<p>w</p>' }
    persist.saveFrame(fWrite, true)
    persist.deleteFrame(f.id)

    const onWriteCalled = vi.fn()
    const onDeleteCalled = vi.fn()
    void queueNotice('test-pkg', 'onFrameWritten', onWriteCalled, persist.frameStored(fWrite.id))
    void queueNotice('test-pkg', 'onFrameWritten', onDeleteCalled, persist.frameDeleted(f.id))

    await persist.flush((id) => (id === fWrite.id ? fWrite : undefined))
    await noticesSettled()

    /* neither notice ran because neither DB operation landed, and shutdown completed without hanging */
    expect(onWriteCalled).not.toHaveBeenCalled()
    expect(onDeleteCalled).not.toHaveBeenCalled()
  } finally {
    txSpy.mockRestore()
    insertSpy.mockRestore()
    vi.restoreAllMocks()
  }
})
