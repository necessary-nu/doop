import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'

vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const { loadIntegrationPackages } = await import('../server/integrationLoader.ts')
const { catchUpPackages, recordMissedDeletion, rememberPackages } = await import('../server/integrationAbsence.ts')

beforeAll(async () => {
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  await migrate(db as unknown as ReturnType<typeof pgliteDrizzle>, { migrationsFolder: 'server/db/migrations' })
})

describe('integration absence ledger durability', () => {
  it('fails startup when loadIntegrationPackages cannot read integration_packages instead of running blind', async () => {
    const txSpy = vi.spyOn(db, 'transaction').mockImplementationOnce((() => {
      return Promise.reject(new Error('db unavailable at boot'))
    }) as unknown as typeof db.transaction)
    try {
      await expect(loadIntegrationPackages([])).rejects.toThrow('db unavailable at boot')
    } finally {
      txSpy.mockRestore()
    }
  })

  it('keeps prior in-memory ledger state if rememberPackages fails, and records missed deletions once read', async () => {
    await rememberPackages([{ id: 'pkg-a', onCanvasDeleted: () => {}, onUserDeleted: async () => {} }])
    /* pkg-a is now absent */
    await rememberPackages([])

    /* a failing rememberPackages call must not wipe `known` */
    const txSpy = vi.spyOn(db, 'transaction').mockImplementationOnce((() => {
      return Promise.reject(new Error('transient select failure'))
    }) as unknown as typeof db.transaction)
    try {
      await expect(rememberPackages([])).rejects.toThrow('transient select failure')
    } finally {
      txSpy.mockRestore()
    }

    await recordMissedDeletion('canvas', 'canvas-while-absent')
    const rows = await db
      .select()
      .from(t.integrationMissedDeletions)
      .where(eq(t.integrationMissedDeletions.packageId, 'pkg-a'))
    expect(rows.map((r) => ({ kind: r.kind, subjectId: r.subjectId }))).toEqual([
      { kind: 'canvas', subjectId: 'canvas-while-absent' },
    ])
  })

  it('still clears resealPending during catchUpPackages even if reading missed deletions throws', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const prevKeys = process.env.SECRETS_ENCRYPTION_KEYS
    process.env.SECRETS_ENCRYPTION_KEYS = 'v1:' + Buffer.alloc(32, 7).toString('base64')
    try {
      await db
        .insert(t.integrationPackages)
        .values({
          id: 'pkg-reseal',
          onUserDeleted: false,
          onCanvasDeleted: true,
          sealedColumns: true,
          resealPending: true,
          firstLoadedAt: 1,
          lastLoadedAt: 1,
        })
        .onConflictDoUpdate({ target: t.integrationPackages.id, set: { resealPending: true } })
      await rememberPackages([{ id: 'pkg-reseal', onCanvasDeleted: () => {}, sealedColumns: [] }])

      /* fail the missed-deletions read inside tellMissed, while letting resealIfPending run */
      const origSelect = db.select.bind(db)
      let failMissedOnce = true
      const selectSpy = vi.spyOn(db, 'select').mockImplementation((() => ({
        from: (table: unknown) => {
          if (table === t.integrationMissedDeletions && failMissedOnce) {
            failMissedOnce = false
            return { where: () => ({ orderBy: () => Promise.reject(new Error('missed table blip')) }) }
          }
          return origSelect().from(table as never)
        },
      })) as unknown as typeof db.select)
      try {
        await catchUpPackages()
      } finally {
        selectSpy.mockRestore()
      }

      const [row] = await db.select().from(t.integrationPackages).where(eq(t.integrationPackages.id, 'pkg-reseal'))
      expect(row?.resealPending).toBe(false)
    } finally {
      if (prevKeys === undefined) delete process.env.SECRETS_ENCRYPTION_KEYS
      else process.env.SECRETS_ENCRYPTION_KEYS = prevKeys
      errSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})
