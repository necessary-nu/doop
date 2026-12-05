import { eq } from 'drizzle-orm'
import { db } from './db/index.ts'
import { liveActivities, liveActivityStarters } from './db/schema.ts'
import { forgetLibrary } from './componentLibrary.ts'
import { disconnectAllUserAcp } from './acpConnections.ts'
import { dropPersonalAgents } from './customAgents.ts'
import { dropPersonalSkills } from './skills.ts'
import { store } from './store.ts'
import { dropUserWebhooks } from './webhooks.ts'
import { handleMemberAccountDeleted, workspaceIdsFor } from './workspaces.ts'
import { recordMissedDeletion } from './integrationAbsence.ts'
import { hookFailed, withinHookBound } from './integrationHooks.ts'

/** An account's deletion stopped before anything of Doop's went, because integrations could not delete
 *  what they keep for it: what was asked of them must happen before the account is gone, since nothing
 *  would ask again. The message names them, for the person and the log. */
export class AccountDeletionRefused extends Error {
  readonly integrations: readonly string[]
  constructor(integrations: readonly string[]) {
    const names =
      integrations.length === 1 ? integrations[0] : `${integrations.slice(0, -1).join(', ')} and ${integrations.at(-1)}`
    const which =
      integrations.length === 1
        ? 'integration could not delete what it keeps'
        : 'integrations could not delete what they keep'
    super(`The account was not deleted: the ${names} ${which} for it. Try again later.`)
    this.integrations = integrations
    this.name = 'AccountDeletionRefused'
  }
}

/** Ask every integration to delete what it keeps for `userId`, all at once, each within
 *  DOOP_INTEGRATIONS_HOOK_MS; throws AccountDeletionRefused naming each one that failed or ran past the
 *  bound (logged), once all have answered or been cut off. */
async function forgetInIntegrations(userId: string): Promise<void> {
  /* the integrations import auth.ts, which imports this module — hence lazy */
  const { extensions } = await import('./extensions.ts')
  const failed = await Promise.all(
    extensions.flatMap(({ id, onUserDeleted }) => {
      if (!onUserDeleted) return []
      const asked = async () => {
        try {
          await withinHookBound(onUserDeleted(userId), 'onUserDeleted')
          return undefined
        } catch (error) {
          hookFailed(id, 'onUserDeleted', error)
          return id
        }
      }
      return [asked()]
    }),
  )
  const refused = failed.filter((id) => id !== undefined)
  if (refused.length) throw new AccountDeletionRefused(refused)
}

/**
 * Everything a user owns or belongs to, before better-auth removes the user
 * row (App Store rule 5.1.1(v) requires in-app account deletion). Canvases only
 * the user could reach are deleted; canvases shared with other people or living
 * in a workspace stay with them, with the user removed from the member list.
 */
export async function purgeUserData(userId: string): Promise<{ deletedCanvases: number }> {
  /* The integrations go first: left behind, an agent installation keeps its
     bot token, keeps queueing work billed to the vanished account, and blocks
     anyone else from connecting that workspace. One that fails stops the
     deletion, with nothing of Doop's gone yet. */
  await forgetInIntegrations(userId)
  /* and the packages that are not loaded hear of it when they are */
  await recordMissedDeletion('user', userId)
  let deletedCanvases = 0
  for (const canvas of store.allCanvases()) {
    const others = (canvas.memberIds ?? []).filter((id) => id !== userId)
    if (canvas.ownerId === userId && others.length === 0 && !canvas.workspaceId) {
      store.deleteCanvas(canvas.id)
      forgetLibrary(canvas.id)
      deletedCanvases += 1
    } else if (canvas.memberIds?.includes(userId)) {
      store.removeMember(canvas.id, userId)
    }
  }
  for (const workspaceId of workspaceIdsFor(userId)) await handleMemberAccountDeleted(workspaceId, userId)
  await db.delete(liveActivities).where(eq(liveActivities.userId, userId))
  await db.delete(liveActivityStarters).where(eq(liveActivityStarters.userId, userId))
  await dropPersonalAgents(userId)
  await dropPersonalSkills(userId)
  await dropUserWebhooks(userId)
  await disconnectAllUserAcp(userId)
  return { deletedCanvases }
}
