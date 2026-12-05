import { asc, eq, inArray, sql } from 'drizzle-orm'
import { db, type Db } from './db/index.ts'
import { integrationMissedDeletions as missed, integrationPackages as packages } from './db/schema.ts'
import type { ServerExtension } from './extensions.ts'
import { hookFailed, withinHookBound } from './integrationHooks.ts'
import { resealColumns } from './secretBackfill.ts'
import { encryptionConfigured } from './secretBox.ts'

/**
 * What an integration package misses while it is not loaded (spec: .context/specs/integration-packages.md,
 * A package that is not loaded): its folder removed, refused as it loads, or failing a boot. Doop keeps
 * durably the packages that have ever loaded, with the hooks they had (`integration_packages`), and, for
 * one that is not loaded now, every account and canvas deleted that it would have been told of
 * (`integration_missed_deletions`). When it loads again, those deletions are told to it in the order they
 * happened, before the server serves anything, and its sealed columns are resealed if a boot resealed
 * credentials without it. Doop runs one process (spec: One process), so what is loaded now is known here.
 */

/** How long a boot spends telling the packages back what they missed, all of them together: what is left
 *  is kept for the next boot, so a package with a long backlog cannot hold the server's start for good. */
const CATCH_UP_MS = 60_000

type Kind = 'user' | 'canvas'

const HOOK_OF: Record<Kind, 'onUserDeleted' | 'onCanvasDeleted'> = { user: 'onUserDeleted', canvas: 'onCanvasDeleted' }

/** Every package that has loaded on this instance, as of its last load. */
let known: (typeof packages.$inferSelect)[] = []
/** The packages that loaded at this boot. */
let loadedNow: ServerExtension[] = []

/** Note the packages that loaded at this boot (`loaded`, their extensions), with the hooks each has now, and
 *  for each package that has loaded before and did not now, that its sealed columns are not resealed this
 *  boot. Called once the loader is done, before anything can be deleted. */
export async function rememberPackages(loaded: ServerExtension[]): Promise<void> {
  const now = Date.now()
  const { rows, absent, unsealedIds } = await db.transaction(async (tx) => {
    for (const extension of loaded) {
      const hooks = {
        onUserDeleted: !!extension.onUserDeleted,
        onCanvasDeleted: !!extension.onCanvasDeleted,
        sealedColumns: !!extension.sealedColumns?.length,
        lastLoadedAt: now,
      }
      await tx
        .insert(packages)
        .values({ id: extension.id, ...hooks, firstLoadedAt: now })
        .onConflictDoUpdate({ target: packages.id, set: hooks })
    }
    const all = await tx.select().from(packages)
    const loadedIds = new Set(loaded.map((extension) => extension.id))
    const missing = all.filter((row) => !loadedIds.has(row.id))
    const unsealed = missing.filter((row) => row.sealedColumns)
    const ids = unsealed.length && encryptionConfigured() ? unsealed.map((row) => row.id) : []
    if (ids.length) {
      await tx.update(packages).set({ resealPending: true }).where(inArray(packages.id, ids))
      for (const row of unsealed) row.resealPending = true
    }
    return { rows: all, absent: missing, unsealedIds: ids }
  })
  if (unsealedIds.length) {
    console.log(
      `[secrets] not resealed while their integration package is not loaded: ${unsealedIds.join(', ')}; keep every key in SECRETS_ENCRYPTION_KEYS their rows may be sealed under until they load again`,
    )
  }
  loadedNow = loaded
  known = rows
  if (!absent.length) return
  const kept = await db
    .select({ packageId: missed.packageId, count: sql<number>`count(*)::int` })
    .from(missed)
    .groupBy(missed.packageId)
  const waiting = new Map(kept.map((row) => [row.packageId, row.count]))
  for (const { id } of absent)
    console.log(
      `[integrations] ${id} has loaded before and is not loaded now: ${waiting.get(id) ?? 0} deletion(s) are kept to tell it once it is back (delete its row in integration_packages if it is gone for good)`,
    )
}

function absentPackages() {
  const loadedIds = new Set(loadedNow.map((extension) => extension.id))
  return known.filter((row) => !loadedIds.has(row.id))
}

/** Keep the deletion of an account or a canvas for every package that has loaded with the hook it would be
 *  told by and is not loaded now. Nothing when there is none. Accepts an optional transaction executor so
 *  canvas deletions can record their missed-deletion rows atomically in the same transaction. */
export async function recordMissedDeletion(
  kind: Kind,
  subjectId: string,
  executor: Pick<Db, 'insert'> = db,
): Promise<void> {
  const hook = HOOK_OF[kind]
  const absent = absentPackages().filter((row) => row[hook])
  if (!absent.length) return
  const at = Date.now()
  await executor.insert(missed).values(absent.map((row) => ({ packageId: row.id, kind, subjectId, at })))
}

/** Tell each package that loaded at this boot the deletions it missed, in the order they happened, and
 *  reseal its sealed columns if a boot resealed credentials without it. Called after the store is read and
 *  before the server listens, so the package hears of them before it serves anything, and with the canvases
 *  as they are (a deleted one is gone). Each deletion is bounded by DOOP_INTEGRATIONS_HOOK_MS; one that fails
 *  is logged and kept for the next boot, and the ones after it still go. Never rejects. */
export async function catchUpPackages(): Promise<void> {
  const deadline = Date.now() + CATCH_UP_MS
  for (const extension of loadedNow) {
    try {
      await tellMissed(extension, deadline)
    } catch (error) {
      console.error(`[integrations] ${extension.id} could not be told of missed deletions:`, error)
    }
    try {
      await resealIfPending(extension)
    } catch (error) {
      console.error(`[secrets] ${extension.id} could not be resealed at boot:`, error)
    }
  }
}

async function tellMissed(extension: ServerExtension, deadline: number): Promise<void> {
  const rows = await db.select().from(missed).where(eq(missed.packageId, extension.id)).orderBy(asc(missed.seq))
  let told = 0
  let failed = 0
  let dropped = 0
  for (const row of rows) {
    if (Date.now() > deadline) break
    const hook = HOOK_OF[row.kind]
    const tell = extension[hook]
    if (tell) {
      try {
        await withinHookBound(tell.call(extension, row.subjectId), hook)
        told++
      } catch (error) {
        hookFailed(extension.id, hook, error)
        failed++
        continue
      }
    } else dropped++
    await db.delete(missed).where(eq(missed.seq, row.seq))
  }
  const left = rows.length - told - failed - dropped
  if (!rows.length) return
  console.log(
    [
      `[integrations] ${extension.id} told of ${told} deletion(s) made while it was not loaded`,
      ...(failed ? [`${failed} failed and are kept for the next boot`] : []),
      ...(dropped ? [`${dropped} dropped, since it no longer has the hook`] : []),
      ...(left ? [`${left} left for the next boot, past the time a boot gives this`] : []),
    ].join('; '),
  )
}

async function resealIfPending(extension: ServerExtension): Promise<void> {
  const row = known.find((entry) => entry.id === extension.id)
  if (!row?.resealPending || !encryptionConfigured()) return
  const { resealed, failed } = await resealColumns(db, extension.sealedColumns ?? [])
  if (failed) {
    console.log(`[secrets] ${extension.id}: ${resealed} credential(s) sealed, ${failed} left for the next boot`)
    return
  }
  await db.update(packages).set({ resealPending: false }).where(eq(packages.id, extension.id))
  row.resealPending = false
  console.log(`[secrets] ${extension.id} is back: ${resealed} credential(s) of it sealed under the active key`)
}
