import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

const rig = vi.hoisted(() => ({
  deleted: [] as string[],
  workspaces: new Map<string, Set<string>>(),
  dbDeletes: 0,
}))
vi.mock('../server/db/persist.ts', () => {
  const noop = () => undefined
  return {
    deleteCanvas: noop,
    deleteFrame: noop,
    deleteGuideline: noop,
    deleteToken: noop,
    deleteMember: noop,
    deleteReference: noop,
    saveCanvas: noop,
    saveCanvasCopy: noop,
    refreshAssetRefs: () => {},
    saveFrame: noop,
    saveGuideline: noop,
    saveToken: noop,
    saveMember: noop,
    saveReference: noop,
  }
})
vi.mock('../server/db/index.ts', () => ({
  db: {
    delete: () => ({
      where: async () => {
        rig.dbDeletes += 1
      },
    }),
  },
}))
vi.mock('../server/workspaces.ts', () => ({
  workspaceIdsFor: (userId: string) => [...rig.workspaces].filter(([, m]) => m.has(userId)).map(([id]) => id),
  handleMemberAccountDeleted: async (workspaceId: string, userId: string) => {
    rig.workspaces.get(workspaceId)?.delete(userId)
  },
}))
vi.mock('../server/webhooks.ts', () => ({ dropUserWebhooks: vi.fn() }))
vi.mock('../server/slack/jobs.ts', () => ({ disconnectAgent: vi.fn(), startSlackWorker: vi.fn() }))
vi.mock('../server/linear/jobs.ts', () => ({ disconnectAgent: vi.fn(), startLinearWorker: vi.fn() }))
vi.mock('../server/acpConnections.ts', () => ({ disconnectAllUserAcp: vi.fn() }))
import { store } from '../server/store.ts'
import { AccountDeletionRefused, purgeUserData } from '../server/accountDeletion.ts'
import { disconnectAllUserAcp } from '../server/acpConnections.ts'
import { extensions, type ServerExtension } from '../server/extensions.ts'
import { disconnectAgent as disconnectSlack } from '../server/slack/jobs.ts'
import { disconnectAgent as disconnectLinear } from '../server/linear/jobs.ts'

const BUILT_INS = extensions.length

afterEach(() => {
  extensions.splice(BUILT_INS)
  unstubAllEnvs()
})

beforeEach(() => {
  for (const canvas of store.allCanvases()) store.deleteCanvas(canvas.id)
  rig.workspaces.clear()
  rig.dbDeletes = 0
  vi.clearAllMocks()
})

it('deletes only the canvases nobody else can reach, and leaves the rest', async () => {
  const mine = store.createCanvas('Private board', 'alice')
  const shared = store.createCanvas('Shared board', 'alice')
  store.addMember(shared.id, 'bob', 'alice')
  const inWorkspace = store.createCanvas('Team board', 'alice', 'ws1')
  const theirs = store.createCanvas("Bob's board", 'bob')
  store.addMember(theirs.id, 'alice', 'bob')
  rig.workspaces.set('ws1', new Set(['alice', 'bob']))

  const result = await purgeUserData('alice')

  expect(result.deletedCanvases).toBe(1)
  expect(store.getCanvas(mine.id)).toBeUndefined()
  expect(store.getCanvas(shared.id)).toBeDefined()
  expect(store.getCanvas(inWorkspace.id)).toBeDefined()
  expect(store.getCanvas(theirs.id)?.memberIds ?? []).not.toContain('alice')
  expect(rig.workspaces.get('ws1')?.has('alice')).toBe(false)
  expect(rig.workspaces.get('ws1')?.has('bob')).toBe(true)
  // Slack and Linear OAuth handoffs, live activity update tokens, push-to-start tokens,
  // the person's own custom agents and their changes to the built-in ones, their own skills
  expect(rig.dbDeletes).toBe(7)
})

it('disconnects the Slack, Linear, and ACP agents, so no installation outlives its owner', async () => {
  await purgeUserData('alice')
  expect(disconnectSlack).toHaveBeenCalledWith('alice')
  expect(disconnectLinear).toHaveBeenCalledWith('alice')
  expect(disconnectAllUserAcp).toHaveBeenCalledWith('alice')
})

it("stops the deletion, saying which integration, when one's onUserDeleted fails or never answers", async () => {
  stubEnv('DOOP_INTEGRATIONS_HOOK_MS', '50')
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  const forgotten: string[] = []
  const hanging: ServerExtension = { id: 'hanging', onUserDeleted: () => new Promise(() => {}) }
  const forgetting: ServerExtension = {
    id: 'forgetting',
    onUserDeleted: async (userId) => {
      forgotten.push(userId)
    },
  }
  const throwing: ServerExtension = {
    id: 'throwing',
    onUserDeleted: async () => {
      throw new Error('the tickets table is locked')
    },
  }
  extensions.push(hanging, forgetting, throwing)
  const mine = store.createCanvas('Private board', 'alice')
  rig.workspaces.set('ws1', new Set(['alice']))

  const refused = await purgeUserData('alice').then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(refused).toBeInstanceOf(AccountDeletionRefused)
  expect((refused as Error).message).toBe(
    'The account was not deleted: the hanging and throwing integrations could not delete what they keep for it. Try again later.',
  )
  /* every integration was asked (the built-ins too), and nothing of Doop's went */
  expect(forgotten).toEqual(['alice'])
  expect(disconnectSlack).toHaveBeenCalledWith('alice')
  expect(store.getCanvas(mine.id)).toBeDefined()
  expect(rig.workspaces.get('ws1')?.has('alice')).toBe(true)
  /* asked all at once: the one that throws is said before the one cut off */
  expect(said.mock.calls.map(([line]) => String(line))).toEqual([
    '[integrations] throwing onUserDeleted failed:',
    '[integrations] hanging onUserDeleted timed out: onUserDeleted took longer than 50 ms',
  ])
})
