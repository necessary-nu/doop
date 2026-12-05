// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IntegrationPackageStatus } from '../shared/integrationManifest'
import type { IntegrationsStatus } from '../src/lib/api'
import { integrationNotLoaded, registerIntegration, type ClientIntegration } from '../src/integrations'

/**
 * The Integrations page and the integration packages installed on the server (spec:
 * .context/specs/integration-packages.md, Server loading and Client loading): each is listed by name
 * and version from `packages` in GET /api/integrations, with why it did not load on the server or
 * in this browser, and a package's own settings card shows beside the built-ins', kept to its place
 * when it fails.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ integrations: vi.fn(), captureCaughtError: vi.fn() }))

vi.mock('../src/App', () => ({ navigate: vi.fn() }))
vi.mock('../src/lib/posthog', () => ({
  posthog: { capture: vi.fn() },
  captureCaughtError: mocks.captureCaughtError,
}))
/* the rail pulls in auth, workspaces and modals, none of it under test */
vi.mock('../src/components/AppRail', () => ({
  AppRail: ({ children }: { children?: ReactNode }) => <aside>{children}</aside>,
  railLayout: '',
}))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      integrations: mocks.integrations,
      listCanvases: () => Promise.resolve([]),
      listAutomations: () => Promise.resolve([]),
    },
  }
})

const { Integrations } = await import('../src/pages/Integrations')

/* the packages' clients as src/main.tsx registers them: the fixture package's own (its
   `@doop-design/integration-api` resolves through the test alias in vite.config.ts; a path held as
   a string, since the plain module has no types), one with no settings card, one whose card throws,
   and one whose client.js did not import here */
const FIXTURE_CLIENT: string = './fixtures/integrations/fixture/client.js'
registerIntegration(((await import(FIXTURE_CLIENT)) as { default: ClientIntegration }).default)
registerIntegration({ id: 'plain', name: () => 'Plain' })
registerIntegration({
  id: 'faulty',
  name: () => 'Faulty',
  SettingsCard: () => {
    throw new Error('the faulty card cannot draw')
  },
})
registerIntegration({
  id: 'linked',
  name: () => 'Linked',
  isConnected: () => true,
  disconnect: () => Promise.resolve({ meta: { enabled: false, connected: false }, packages: [] }),
  disconnectCopy: () => 'Linked forgets this account.',
  SettingsCard: ({ requestDisconnect }) => (
    <button type="button" data-linked-disconnect onClick={requestDisconnect}>
      Disconnect
    </button>
  ),
})
/* its disconnect copy throws: the confirmation still opens, without it */
registerIntegration({
  id: 'awkward',
  name: () => 'Awkward',
  isConnected: () => true,
  disconnect: () => Promise.resolve({ meta: { enabled: false, connected: false }, packages: [] }),
  disconnectCopy: () => {
    throw new Error('the awkward copy cannot be said')
  },
  SettingsCard: ({ requestDisconnect }) => (
    <button type="button" data-awkward-disconnect onClick={requestDisconnect}>
      Disconnect
    </button>
  ),
})
/* its disconnect resolves to a non-status object: the page refreshes from api.integrations() */
registerIntegration({
  id: 'bad-disconnect',
  name: () => 'BadDisconnect',
  isConnected: () => true,
  disconnect: (() => Promise.resolve({ ok: true })) as unknown as () => Promise<IntegrationsStatus>,
  disconnectCopy: () => 'Disconnect BadDisconnect.',
  SettingsCard: ({ requestDisconnect }) => (
    <button type="button" data-bad-disconnect onClick={requestDisconnect}>
      Disconnect
    </button>
  ),
})
const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
integrationNotLoaded('offline', 'Failed to fetch dynamically imported module')

const PACKAGES: IntegrationPackageStatus[] = [
  { id: 'faulty', folder: 'faulty', name: 'Faulty', version: '0.2.0', loaded: true },
  { id: 'fixture', folder: 'fixture', name: 'Fixture', version: '1.0.0', loaded: true },
  {
    id: 'fixture',
    folder: 'fixture-old',
    name: 'Old fixture',
    version: '0.9.0',
    loaded: false,
    reason: 'id "fixture" is already the package\'s in the folder "fixture"',
  },
  { id: 'offline', folder: 'offline', name: 'Offline', version: '3.0.1', loaded: true },
  { id: 'plain', folder: 'plain', name: 'Plain', version: '2.1.0', loaded: true },
  { id: 'server-only', folder: 'server-only', name: 'Server only', version: '1.4.0', loaded: true },
  {
    id: 'refused',
    folder: 'refused',
    name: 'Refused',
    version: '0.9.0',
    loaded: false,
    reason: 'apiVersion 99 is not supported (this server supports 1)',
  },
  { id: 'unreadable', folder: 'unreadable', loaded: false, reason: 'manifest.json: id: must be lowercase' },
]

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  mocks.integrations.mockResolvedValue({
    meta: { enabled: false, connected: false },
    packages: PACKAGES,
  } satisfies IntegrationsStatus)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function renderPage() {
  await act(async () => root.render(<Integrations />))
  await act(async () => {
    await Promise.resolve()
  })
}

/** The installed package's row, found by the name it is listed under. */
function row(name: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>('[data-slot="card-row"]')].find(
    (el) => el.querySelector('[data-package-name]')?.textContent === name,
  )
  expect(found, `a row for the package "${name}"`).toBeDefined()
  return found!
}

describe('installed packages', () => {
  it('are listed by name, in the order the server lists them', async () => {
    await renderPage()
    const listed = [...container.querySelectorAll('[data-package-name]')].map((el) => el.textContent)
    expect(listed).toEqual([
      'Faulty',
      'Fixture',
      'Old fixture',
      'Offline',
      'Plain',
      'Server only',
      'Refused',
      'unreadable',
    ])
  })

  it('lists two folders that give one id as two rows, keyed by folder', async () => {
    await renderPage()
    expect(row('Old fixture').textContent).toBe(
      'Old fixture0.9.0id "fixture" is already the package\'s in the folder "fixture"Not loaded',
    )
    const duplicateKeys = consoleError.mock.calls.filter((call) => String(call[0]).includes('same key'))
    expect(duplicateKeys).toEqual([])
  })

  it('show just their name and version when they have nothing more to say', async () => {
    await renderPage()
    expect(row('Plain').textContent).toBe('Plain2.1.0')
    expect(row('Server only').textContent).toBe('Server only1.4.0')
  })

  it("say why one did not load on the server, by its folder's name when its manifest could not be read", async () => {
    await renderPage()
    expect(row('Refused').textContent).toBe(
      'Refused0.9.0apiVersion 99 is not supported (this server supports 1)Not loaded',
    )
    expect(row('unreadable').textContent).toBe('unreadablemanifest.json: id: must be lowercaseNot loaded')
  })

  it('say when one did not load in this browser, and why', async () => {
    await renderPage()
    expect(row('Offline').textContent).toBe(
      'Offline3.0.1Failed to fetch dynamically imported moduleNot loaded in this browser',
    )
  })
})

describe("a package's settings card", () => {
  it('shows beside the built-ins, and one that fails is kept to its own place', async () => {
    await renderPage()
    expect(container.querySelector('[data-fixture-card]')?.textContent).toContain('Clicked 0 times')
    const fallback = container.querySelector('[data-slot="error-fallback"]')
    expect(fallback?.textContent).toContain('This couldn’t be shown')
    expect(container.querySelectorAll('[data-slot="error-fallback"]')).toHaveLength(1)
    expect(mocks.captureCaughtError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'the faulty card cannot draw' }),
      expect.anything(),
    )
    /* the built-ins and Meta still draw */
    expect(container.textContent).toContain('Meta Ads')
    expect(container.textContent).toContain('Slack')
  })

  it("words the disconnect confirmation in the package's own text", async () => {
    await renderPage()
    const button = container.querySelector<HTMLButtonElement>('[data-linked-disconnect]')
    expect(button).not.toBeNull()
    await act(async () => button!.click())
    expect(document.body.textContent).toContain('Linked forgets this account.')
  })

  it('still asks before disconnecting when its copy throws', async () => {
    await renderPage()
    const button = container.querySelector<HTMLButtonElement>('[data-awkward-disconnect]')
    expect(button).not.toBeNull()
    await act(async () => button!.click())
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Disconnect Awkward?')
    expect(consoleError).toHaveBeenCalledWith('[integrations] awkward disconnectCopy failed:', expect.any(Error))
  })

  it('falls back to api.integrations() when a package disconnect returns an invalid shape', async () => {
    await renderPage()
    const callsBefore = mocks.integrations.mock.calls.length
    const button = container.querySelector<HTMLButtonElement>('[data-bad-disconnect]')
    expect(button).not.toBeNull()
    await act(async () => button!.click())
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
      (b) => b.textContent === 'Disconnect',
    )
    expect(confirm).toBeDefined()
    await act(async () => {
      confirm!.click()
      await Promise.resolve()
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.integrations.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(container.querySelectorAll('[data-package-name]').length).toBe(PACKAGES.length)
  })
})
