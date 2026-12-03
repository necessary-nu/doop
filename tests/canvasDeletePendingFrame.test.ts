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
