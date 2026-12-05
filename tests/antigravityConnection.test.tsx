// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AcpConnectionView, AcpRuntimeId } from '../shared/acp'

const mocks = vi.hoisted(() => ({
  agentAllowance: vi.fn(),
  adminStatus: vi.fn(),
  adminStartLogin: vi.fn(),
  adminCompleteLogin: vi.fn(),
  adminCancelLogin: vi.fn(),
  adminRefresh: vi.fn(),
  adminUpdate: vi.fn(),
  adminSetDefault: vi.fn(),
  adminDisconnect: vi.fn(),
  userStatus: vi.fn(),
  userStartLogin: vi.fn(),
  userCompleteLogin: vi.fn(),
  userCancelLogin: vi.fn(),
  userRefresh: vi.fn(),
  userUpdate: vi.fn(),
  userDisconnect: vi.fn(),
}))

vi.mock('../src/lib/api', () => ({
  ApiError: class ApiError extends Error {
    status: number
    body: Record<string, unknown>
    constructor(status: number, body: Record<string, unknown>) {
      super(String(body.error ?? status))
      this.status = status
      this.body = body
    }
  },
  api: {
    agentAllowance: mocks.agentAllowance,
    acp: mocks.userStatus,
    startAcpLogin: mocks.userStartLogin,
    completeAcpLogin: mocks.userCompleteLogin,
    cancelAcpLogin: mocks.userCancelLogin,
    refreshAcp: mocks.userRefresh,
    updateAcp: mocks.userUpdate,
    disconnectAcp: mocks.userDisconnect,
  },
  adminApi: {
    acp: mocks.adminStatus,
    startAcpLogin: mocks.adminStartLogin,
    completeAcpLogin: mocks.adminCompleteLogin,
    cancelAcpLogin: mocks.adminCancelLogin,
    refreshAcp: mocks.adminRefresh,
    updateAcp: mocks.adminUpdate,
    setDefaultAcp: mocks.adminSetDefault,
    disconnectAcp: mocks.adminDisconnect,
  },
}))

import { AdminAcp } from '../src/components/AdminAcp'
import { AcpConnectionRow } from '../src/components/AcpConnectionRow'
import { meterText } from '../src/components/TeamAllowance'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement

const blank = (runtime: AcpRuntimeId, configured = true): AcpConnectionView => ({
  runtime,
  configured,
  online: configured,
  activeRuns: 0,
  maxConcurrent: configured ? 4 : 0,
  enabled: false,
  state: 'disconnected',
  loginPending: false,
})

const ready = (runtime: AcpRuntimeId): AcpConnectionView => ({
  runtime,
  configured: true,
  online: true,
  activeRuns: 1,
  maxConcurrent: 4,
  enabled: true,
  state: 'ready',
  loginPending: false,
  model: 'opaque/model',
  effort: 'opaque/thinking',
  catalog: {
    model: 'opaque/model',
    models: [{ id: 'opaque/model', name: 'Account model' }],
    efforts: [{ id: 'opaque/thinking', name: 'Thinking' }],
  },
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.agentAllowance.mockResolvedValue({ used: 0, limit: 50, connected: false, byoModel: false, onOwnAccount: false })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const button = (label: string) =>
  Array.from(container.querySelectorAll('button')).find((item) => item.textContent === label)

it('explains docker-compose / env setup for all workers when unconfigured in Admin', async () => {
  mocks.adminStatus.mockResolvedValue({
    antigravity: blank('antigravity', false),
    'claude-acp': blank('claude-acp', false),
    'codex-acp': blank('codex-acp', false),
    'mistral-acp': blank('mistral-acp', false),
  })
  await act(async () => root.render(<AdminAcp />))
  expect(container.textContent).toContain('DOOP_ANTIGRAVITY_WORKER_URL')
  expect(container.textContent).toContain('DOOP_CLAUDE_ACP_WORKER_URL')
  expect(container.textContent).toContain('DOOP_CODEX_ACP_WORKER_URL')
  expect(container.textContent).toContain('DOOP_MISTRAL_ACP_WORKER_URL')
  expect(container.textContent).toContain('docker-compose.yml')
  expect(container.textContent).not.toContain('RESIDENT_TASK_LIMIT is currently 0')
})

it('shows a warning callout in Admin when RESIDENT_TASK_LIMIT is 0 and treats -1 as unlimited', async () => {
  mocks.agentAllowance.mockResolvedValue({ used: 0, limit: 0, connected: false, byoModel: false, onOwnAccount: false })
  mocks.adminStatus.mockResolvedValue({
    antigravity: blank('antigravity'),
    'claude-acp': blank('claude-acp'),
    'codex-acp': blank('codex-acp'),
    'mistral-acp': blank('mistral-acp'),
  })
  await act(async () => root.render(<AdminAcp />))
  expect(container.textContent).toContain('RESIDENT_TASK_LIMIT is currently 0')

  expect(meterText({ used: 0, limit: -1, connected: false, byoModel: false, onOwnAccount: false })).toContain(
    'unlimited',
  )
})

it('runs interactive sign-in, toggle, and disconnect in Admin for hosted ACP runtimes', async () => {
  mocks.adminStatus.mockResolvedValue({
    antigravity: blank('antigravity'),
    'claude-acp': blank('claude-acp'),
    'codex-acp': blank('codex-acp'),
    'mistral-acp': blank('mistral-acp'),
  })
  mocks.adminStartLogin.mockResolvedValue({
    loginId: '1b088126-e936-4339-8c2a-e0593b629865',
    mode: 'code',
    authUrl: 'https://accounts.google.com/o/oauth2/auth?state=abc',
  })
  mocks.adminCompleteLogin.mockResolvedValue(ready('antigravity'))

  await act(async () => root.render(<AdminAcp />))
  expect(container.textContent).toContain('Antigravity')
  expect(container.textContent).toContain('Claude Code')
  expect(container.textContent).toContain('Codex')
  expect(container.textContent).toContain('Mistral Vibe')
  expect(container.textContent).toContain('ACP')

  const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
  await act(async () => {
    button('Sign in with Google')!.click()
  })
  expect(mocks.adminStartLogin).toHaveBeenCalledWith('antigravity')
  expect(openSpy).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/auth?state=abc', '_blank', 'noopener')
  openSpy.mockRestore()
  const link = container.querySelector<HTMLAnchorElement>('a')
  expect(link?.href).toBe('https://accounts.google.com/o/oauth2/auth?state=abc')

  const input = container.querySelector<HTMLInputElement>('input')!
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(input, 'pasted-auth-code')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    button('Finish connecting')!.click()
  })
  expect(mocks.adminCompleteLogin).toHaveBeenCalledWith(
    'antigravity',
    '1b088126-e936-4339-8c2a-e0593b629865',
    'pasted-auth-code',
  )
  expect(container.textContent).toContain('Ready')
  expect(container.textContent).toContain('1 of 4 runs active')

  mocks.adminUpdate.mockResolvedValue({ ...ready('antigravity'), enabled: false, state: 'disconnected' })
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[role="switch"]')!.click()
  })
  expect(mocks.adminUpdate).toHaveBeenCalledWith('antigravity', { enabled: false })
  expect(container.textContent).toContain('Off')

  mocks.adminDisconnect.mockResolvedValue(blank('antigravity'))
  await act(async () => {
    button('Disconnect')!.click()
  })
  expect(mocks.adminDisconnect).toHaveBeenCalledWith('antigravity')
})

it('lets admins pick the instance default and toggle allowed models in AdminAcp', async () => {
  const agyReady: AcpConnectionView = {
    ...ready('antigravity'),
    isDefault: true,
    catalog: {
      model: 'opaque/model',
      models: [
        { id: 'opaque/model', name: 'Account model' },
        { id: 'opaque/fast', name: 'Fast model' },
      ],
      effort: 'high',
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
      ],
    },
  }
  const claudeReady: AcpConnectionView = { ...ready('claude-acp'), isDefault: false }
  mocks.adminStatus.mockResolvedValue({
    antigravity: agyReady,
    'claude-acp': claudeReady,
    'codex-acp': blank('codex-acp'),
    'mistral-acp': blank('mistral-acp'),
  })

  await act(async () => root.render(<AdminAcp />))
  expect(container.textContent).toContain('Default')
  expect(container.textContent).toContain('Allowed models')
  expect(container.textContent).toContain('Max thinking level')

  // Clicking an allowed model chip narrows allowedModels to the remaining model.
  mocks.adminUpdate.mockResolvedValue({ ...agyReady, allowedModels: ['opaque/fast'], model: 'opaque/fast' })
  await act(async () => {
    button('Account model')!.click()
  })
  expect(mocks.adminUpdate).toHaveBeenCalledWith('antigravity', { allowedModels: ['opaque/fast'] })

  // Clicking Make default on Claude Code switches the instance default.
  mocks.adminSetDefault.mockResolvedValue({
    antigravity: { ...agyReady, isDefault: false },
    'claude-acp': { ...claudeReady, isDefault: true },
    'codex-acp': blank('codex-acp'),
    'mistral-acp': blank('mistral-acp'),
  })
  await act(async () => {
    button('Make default')!.click()
  })
  expect(mocks.adminSetDefault).toHaveBeenCalledWith('claude-acp')
})

it('runs the per-user Settings sign-in flow for Claude Code (ACP) inline in AcpConnectionRow', async () => {
  const onChanged = vi.fn()
  mocks.userStartLogin.mockResolvedValue({
    loginId: '2b088126-e936-4339-8c2a-e0593b629865',
    mode: 'code',
    authUrl: 'https://claude.ai/oauth/authorize?state=xyz',
  })
  const connected = ready('claude-acp')
  mocks.userCompleteLogin.mockResolvedValue(connected)

  await act(async () =>
    root.render(
      <AcpConnectionRow
        runtime="claude-acp"
        view={blank('claude-acp')}
        isDefault={false}
        onMakeDefault={vi.fn()}
        onChanged={onChanged}
      />,
    ),
  )
  expect(container.textContent).toContain('Claude Code')
  expect(container.textContent).toContain('ACP')
  await act(async () => {
    button('Connect')!.click()
  })
  expect(mocks.userStartLogin).toHaveBeenCalledWith('claude-acp')
  const link = container.querySelector<HTMLAnchorElement>('a')
  expect(link?.href).toBe('https://claude.ai/oauth/authorize?state=xyz')

  const input = container.querySelector<HTMLInputElement>('input')!
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(input, 'claude-code-123')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    button('Finish connecting')!.click()
  })
  expect(mocks.userCompleteLogin).toHaveBeenCalledWith(
    'claude-acp',
    '2b088126-e936-4339-8c2a-e0593b629865',
    'claude-code-123',
  )
  expect(onChanged).toHaveBeenCalledWith(connected)
})

it('polls browser sign-in sequentially without overlapping slow discovery requests', async () => {
  vi.useFakeTimers()
  try {
    const onChanged = vi.fn()
    mocks.userStartLogin.mockResolvedValue({
      loginId: '3b088126-e936-4339-8c2a-e0593b629865',
      mode: 'browser',
      authUrl: 'https://console.mistral.ai/auth?state=xyz',
    })
    const connected = ready('mistral-acp')
    let resolveSlow!: (value: AcpConnectionView) => void
    mocks.userCompleteLogin.mockImplementation(
      () =>
        new Promise<AcpConnectionView>((resolve) => {
          resolveSlow = resolve
        }),
    )

    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    await act(async () =>
      root.render(
        <AcpConnectionRow
          runtime="mistral-acp"
          view={blank('mistral-acp')}
          isDefault={false}
          onMakeDefault={vi.fn()}
          onChanged={onChanged}
        />,
      ),
    )
    await act(async () => {
      button('Connect')!.click()
    })
    openSpy.mockRestore()

    // First poll fires at 2s; re-rendering the parent with a fresh callback identity AND
    // advancing another 6s while the first poll is in flight must NOT restart or overlap polls.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(mocks.userCompleteLogin).toHaveBeenCalledTimes(1)
    const onChanged2 = vi.fn()
    await act(async () =>
      root.render(
        <AcpConnectionRow
          runtime="mistral-acp"
          view={blank('mistral-acp')}
          isDefault={false}
          onMakeDefault={vi.fn()}
          onChanged={onChanged2}
        />,
      ),
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000)
    })
    expect(mocks.userCompleteLogin).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSlow(connected)
    })
    expect(onChanged2).toHaveBeenCalledWith(connected)
  } finally {
    vi.useRealTimers()
  }
})

it('recovers an initially offline worker in AdminAcp via Check status without reloading', async () => {
  const offlineAgy: AcpConnectionView = { ...blank('antigravity'), online: false, maxConcurrent: 0 }
  mocks.adminStatus
    .mockResolvedValueOnce({
      antigravity: offlineAgy,
      'claude-acp': blank('claude-acp', false),
      'codex-acp': blank('codex-acp', false),
      'mistral-acp': blank('mistral-acp', false),
    })
    .mockResolvedValueOnce({
      antigravity: blank('antigravity'),
      'claude-acp': blank('claude-acp', false),
      'codex-acp': blank('codex-acp', false),
      'mistral-acp': blank('mistral-acp', false),
    })

  await act(async () => root.render(<AdminAcp />))
  expect(container.textContent).toContain('Offline')
  expect(button('Sign in with Google')!.disabled).toBe(true)
  expect(button('Refresh models')!.disabled).toBe(true)

  const checkBtn = button('Check status')
  expect(checkBtn).toBeDefined()
  expect(checkBtn!.disabled).toBe(false)

  await act(async () => {
    checkBtn!.click()
  })
  expect(mocks.adminStatus).toHaveBeenCalledTimes(2)
  expect(container.textContent).not.toContain('Offline')
  expect(button('Sign in with Google')!.disabled).toBe(false)
  expect(button('Refresh models')!.disabled).toBe(false)
})

it('offers a Refresh button in AcpConnectionRow when a configured worker starts offline', async () => {
  const onCheckStatus = vi.fn().mockResolvedValue(undefined)
  await act(async () =>
    root.render(
      <AcpConnectionRow
        runtime="claude-acp"
        view={{ ...blank('claude-acp'), online: false, maxConcurrent: 0 }}
        isDefault={false}
        onMakeDefault={vi.fn()}
        onChanged={vi.fn()}
        onCheckStatus={onCheckStatus}
      />,
    ),
  )
  expect(container.textContent).toContain('Worker offline')
  const refreshBtn = button('Refresh')
  expect(refreshBtn).toBeDefined()
  expect(refreshBtn!.disabled).toBe(false)
  await act(async () => {
    refreshBtn!.click()
  })
  expect(onCheckStatus).toHaveBeenCalledOnce()
})
