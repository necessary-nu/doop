import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import type { AcpRuntimeId } from '../shared/acp.ts'

const state = vi.hoisted(() => ({
  rows: [] as {
    runtime: AcpRuntimeId
    ownerId: string
    enabled: boolean
    hostBinding: string
    generation: string
    model?: string | null
    effort?: string | null
    allowedModels?: string[] | null
    maxEffort?: string | null
    catalog?: {
      model: string
      models: { id: string; name: string }[]
      effort?: string
      efforts: { id: string; name: string }[]
    } | null
  }[],
  instanceDefault: undefined as AcpRuntimeId | undefined,
  start: vi.fn(),
  accounts: [] as {
    userId: string
    kind: string
    enabled: boolean
    connectedAt: number
    apiKey?: string
    model?: string
  }[],
  userAcp: [] as AcpRuntimeId[],
  defaultProvider: undefined as string | undefined,
}))

vi.mock('../server/acpConnections.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/acpConnections.ts')>()
  return {
    getAcpConnection: async (runtime: AcpRuntimeId, ownerId: string) =>
      state.rows.find((row) => row.runtime === runtime && row.ownerId === ownerId),
    listAcpConnectionsForOwner: async (ownerId: string) => state.rows.filter((row) => row.ownerId === ownerId),
    acpAuthorized: async () => true,
    clampInstanceAcpPick: actual.clampInstanceAcpPick,
    resolveInstanceAcpDefault: async (enabled: AcpRuntimeId[]) =>
      state.instanceDefault && enabled.includes(state.instanceDefault) ? state.instanceDefault : enabled[0],
  }
})
vi.mock('../server/acpRuns.ts', () => ({
  acpRuns: { start: state.start, cancelOwner: vi.fn(), cancelUser: vi.fn() },
}))
vi.mock('../server/agentDefaults.ts', () => ({
  readConnections: async () => ({
    plan: { enabled: false, model: 'default' },
    accounts: state.accounts,
    acp: state.userAcp,
    default: state.defaultProvider ?? state.accounts[0]?.kind ?? state.userAcp[0],
  }),
  usableAccount: (connections: { accounts: typeof state.accounts }, provider?: string) =>
    connections.accounts.find((account) => account.kind === provider && account.enabled) ?? null,
}))

import { pickModel, isAcpServerTierActive } from '../server/agentModel.ts'
import { ACP_INSTANCE_OWNER, acpHostFor } from '../server/acpHost.ts'

afterEach(() => {
  state.rows = []
  state.instanceDefault = undefined
  state.accounts = []
  state.userAcp = []
  state.defaultProvider = undefined
  vi.clearAllMocks()
  unstubAllEnvs()
})

const request = {
  canvasId: 'canvas-a',
  prompt: 'Make a card',
  system: 'Doop scope',
  tools: [],
  maxTurns: 4,
  execute: vi.fn(),
}

describe('Hosted ACP routing (instance-wide and per-user)', () => {
  it('acts as the instance server tier (no userId, obeys RESIDENT_TASK_LIMIT) when configured and enabled in Admin', async () => {
    stubEnv('DOOP_ANTIGRAVITY_WORKER_URL', 'https://worker.example')
    stubEnv('DOOP_ANTIGRAVITY_WORKER_TOKEN', 'w'.repeat(32))
    const host = acpHostFor('antigravity')!
    state.rows = [
      {
        runtime: 'antigravity',
        ownerId: ACP_INSTANCE_OWNER,
        enabled: true,
        hostBinding: host.binding,
        generation: 'generation',
        model: 'gemini-pro',
        effort: 'high',
      },
    ]
    state.start.mockResolvedValue({ success: true, text: 'Done' })

    expect(await isAcpServerTierActive()).toBe(true)
    const model = await pickModel('alice')
    expect(model).toMatchObject({ provider: 'antigravity', label: 'Doop (gemini-pro)' })
    expect(model!.userId).toBeUndefined()
    await expect(model!.run({ system: [], tools: [], messages: [], maxTokens: 1 })).rejects.toThrow('canvas tasks only')

    await model!.runHarness!(request)
    expect(state.start).toHaveBeenCalledWith(
      'antigravity',
      ACP_INSTANCE_OWNER,
      'alice',
      host,
      'generation',
      { model: 'gemini-pro', effort: 'high' },
      request,
      expect.any(Function),
    )

    const bob = await pickModel('bob')
    await bob!.runHarness!(request)
    expect(state.start).toHaveBeenLastCalledWith(
      'antigravity',
      ACP_INSTANCE_OWNER,
      'bob',
      host,
      'generation',
      { model: 'gemini-pro', effort: 'high' },
      request,
      expect.any(Function),
    )
  })

  it('runs per-user Claude Code ACP as BYO (sets userId, lifts free-task meter, overrides instance tier)', async () => {
    stubEnv('DOOP_ANTIGRAVITY_WORKER_URL', 'https://agy.example')
    stubEnv('DOOP_ANTIGRAVITY_WORKER_TOKEN', 'a'.repeat(32))
    stubEnv('DOOP_CLAUDE_ACP_WORKER_URL', 'https://claude.example')
    stubEnv('DOOP_CLAUDE_ACP_WORKER_TOKEN', 'c'.repeat(32))
    const agyHost = acpHostFor('antigravity')!
    const claudeHost = acpHostFor('claude-acp')!
    state.rows = [
      {
        runtime: 'antigravity',
        ownerId: ACP_INSTANCE_OWNER,
        enabled: true,
        hostBinding: agyHost.binding,
        generation: 'inst-gen',
        model: 'gemini-pro',
      },
      {
        runtime: 'claude-acp',
        ownerId: 'alice',
        enabled: true,
        hostBinding: claudeHost.binding,
        generation: 'alice-gen',
        model: 'claude-sonnet',
        effort: 'medium',
      },
    ]
    state.userAcp = ['claude-acp']
    state.start.mockResolvedValue({ success: true, text: 'Done' })

    const model = await pickModel('alice', { provider: 'claude-acp', model: 'claude-opus', effort: 'high' })
    expect(model).toMatchObject({ provider: 'claude-acp', userId: 'alice' })
    await model!.runHarness!(request)
    expect(state.start).toHaveBeenCalledWith(
      'claude-acp',
      'alice',
      'alice',
      claudeHost,
      'alice-gen',
      { model: 'claude-opus', effort: 'high' },
      request,
      expect.any(Function),
    )
  })

  it('lets a user’s own BYO model account take priority over the instance ACP tier', async () => {
    stubEnv('DOOP_ANTIGRAVITY_WORKER_URL', 'https://worker.example')
    stubEnv('DOOP_ANTIGRAVITY_WORKER_TOKEN', 'w'.repeat(32))
    const host = acpHostFor('antigravity')!
    state.rows = [
      {
        runtime: 'antigravity',
        ownerId: ACP_INSTANCE_OWNER,
        enabled: true,
        hostBinding: host.binding,
        generation: 'generation',
        model: 'gemini-pro',
      },
    ]
    state.accounts = [
      { userId: 'alice', kind: 'openai-key', enabled: true, connectedAt: 1, apiKey: 'sk-test', model: 'gpt-5' },
    ]
    const model = await pickModel('alice')
    expect(model?.provider).toBe('openai-key')
    expect(model?.userId).toBe('alice')
  })

  it('falls back to the server provider when disabled or when the worker binding changed', async () => {
    stubEnv('DOOP_ANTIGRAVITY_WORKER_URL', 'https://worker.example')
    stubEnv('DOOP_ANTIGRAVITY_WORKER_TOKEN', 'w'.repeat(32))
    stubEnv('ANTHROPIC_API_KEY', '')
    state.rows = [
      {
        runtime: 'antigravity',
        ownerId: ACP_INSTANCE_OWNER,
        enabled: true,
        hostBinding: 'stale-binding',
        generation: 'generation',
        model: 'gemini-pro',
      },
    ]
    expect(await isAcpServerTierActive()).toBe(false)
    expect(await pickModel('alice')).toBeNull()
  })

  it('honors admin instance default and strictly clamps composer picks to allowedModels and maxEffort', async () => {
    stubEnv('DOOP_ANTIGRAVITY_WORKER_URL', 'https://agy.example')
    stubEnv('DOOP_ANTIGRAVITY_WORKER_TOKEN', 'a'.repeat(32))
    stubEnv('DOOP_CLAUDE_ACP_WORKER_URL', 'https://claude.example')
    stubEnv('DOOP_CLAUDE_ACP_WORKER_TOKEN', 'c'.repeat(32))
    const agyHost = acpHostFor('antigravity')!
    const claudeHost = acpHostFor('claude-acp')!
    const catalog = {
      model: 'm-pro',
      models: [
        { id: 'm-fast', name: 'Fast' },
        { id: 'm-pro', name: 'Pro' },
      ],
      effort: 'high',
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
    }
    state.rows = [
      {
        runtime: 'antigravity',
        ownerId: ACP_INSTANCE_OWNER,
        enabled: true,
        hostBinding: agyHost.binding,
        generation: 'agy-gen',
        model: 'm-fast',
        effort: 'medium',
        allowedModels: ['m-fast'],
        maxEffort: 'medium',
        catalog,
      },
      {
        runtime: 'claude-acp',
        ownerId: ACP_INSTANCE_OWNER,
        enabled: true,
        hostBinding: claudeHost.binding,
        generation: 'claude-gen',
        model: 'claude-sonnet',
        effort: 'low',
      },
    ]
    state.instanceDefault = 'claude-acp'
    state.start.mockResolvedValue({ success: true, text: 'Done' })

    // Unpicked tasks go to the admin-selected instance default (claude-acp).
    const unpicked = await pickModel('alice')
    expect(unpicked).toMatchObject({ provider: 'claude-acp', label: 'Doop (claude-sonnet)' })
    expect(unpicked!.userId).toBeUndefined()

    // Explicit composer pick for antigravity clamps disallowed model 'm-pro' -> 'm-fast' and effort 'high' -> 'medium'.
    const picked = await pickModel('alice', { provider: 'antigravity', model: 'm-pro', effort: 'high' })
    expect(picked).toMatchObject({ provider: 'antigravity', label: 'Doop (m-fast)' })
    expect(picked!.userId).toBeUndefined()
    await picked!.runHarness!(request)
    expect(state.start).toHaveBeenLastCalledWith(
      'antigravity',
      ACP_INSTANCE_OWNER,
      'alice',
      agyHost,
      'agy-gen',
      { model: 'm-fast', effort: 'medium' },
      request,
      expect.any(Function),
    )
  })

  it('rejects partial or invalid worker config without leaking the token', () => {
    stubEnv('DOOP_CLAUDE_ACP_WORKER_URL', 'https://worker.example')
    stubEnv('DOOP_CLAUDE_ACP_WORKER_TOKEN', 'too-short')
    expect(() => acpHostFor('claude-acp')).toThrow('Invalid DOOP_CLAUDE_ACP_WORKER configuration')
  })
})
