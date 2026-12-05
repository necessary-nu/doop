// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { Automation, Step } from '../shared/automations'
import type { IntegrationsStatus } from '../src/lib/api'
import { registerIntegration, unregisterIntegrations, type ClientIntegration } from '../src/integrations'
import { TooltipProvider } from '../src/components/ui/tooltip'

/**
 * Steps an integration runs, in the automation editor: the step picker offers
 * them, their node holds the integration's own editor, and the integration
 * says what a step still needs before the automation can run.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  getAutomation: vi.fn(),
  listCanvases: vi.fn(),
  integrations: vi.fn(),
  updateAutomation: vi.fn(),
  listRuns: vi.fn(),
  canvasTeam: vi.fn(),
  req: vi.fn(),
}))

vi.mock('../src/App', () => ({ navigate: vi.fn() }))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() }, captureCaughtError: vi.fn() }))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return {
    ...actual,
    req: mocks.req,
    api: {
      ...actual.api,
      getAutomation: mocks.getAutomation,
      listCanvases: mocks.listCanvases,
      integrations: mocks.integrations,
      updateAutomation: mocks.updateAutomation,
      listRuns: mocks.listRuns,
      canvasTeam: mocks.canvasTeam,
    },
  }
})

const { AutomationEditor } = await import('../src/pages/AutomationEditor')

/* the fixture integration package's client, registered as the page registers a package's
   (src/main.tsx); its `@doop-design/integration-api` resolves through the test alias in
   vite.config.ts. A path held as a string, since the plain module has no types. */
const FIXTURE_CLIENT: string = './fixtures/integrations/fixture/client.js'
const fixtureClient = ((await import(FIXTURE_CLIENT)) as { default: ClientIntegration }).default

/* a package whose connection check throws: its step reads as not connected, and the rest of the
   editor goes on */
const unsure: ClientIntegration = {
  id: 'unsure',
  name: () => 'Unsure',
  Tile: () => <span data-unsure-tile />,
  isConnected: () => {
    throw new Error('the unsure package broke')
  },
  automationStep: {
    title: () => 'Ask the unsure package',
    blurb: () => 'A step whose connection check throws.',
    create: () => ({}),
    Editor: ({ connected }) => <span data-unsure-connected>{String(connected)}</span>,
  },
}

function registerPackages() {
  registerIntegration(fixtureClient)
  registerIntegration(unsure)
}
registerPackages()

function status(connections: Record<string, { connected: boolean }>): IntegrationsStatus {
  return { meta: { enabled: false, connected: false }, packages: [], ...connections }
}

function automation(steps: Step[]): Automation {
  return {
    id: 'auto-1',
    name: 'Handoff',
    enabled: true,
    trigger: { type: 'approval', canvasId: 'c1' },
    schedule: { kind: 'weekly', weekday: 1, hour: 9, minute: 0, tz: 'UTC' },
    steps,
    nextRunAt: null,
    lastRun: null,
    createdAt: Date.now() - 86_400_000,
    updatedAt: Date.now() - 86_400_000,
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listCanvases.mockResolvedValue([{ id: 'c1', name: 'Campaign' }])
  mocks.integrations.mockResolvedValue(status({ slack: { connected: true }, linear: { connected: true } }))
  mocks.listRuns.mockResolvedValue([])
  mocks.canvasTeam.mockResolvedValue([])
  mocks.req.mockResolvedValue([{ id: 'team-1', name: 'Design', key: 'DES' }])
  mocks.updateAutomation.mockImplementation(async (id: string, patch: Partial<Automation>) => ({
    ...automation([]),
    ...patch,
    id,
  }))
  /* Radix Select scrolls the chosen item into view when the list opens */
  Element.prototype.scrollIntoView ??= () => {}
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function renderEditor(a: Automation) {
  mocks.getAutomation.mockResolvedValue(a)
  await act(async () => {
    root.render(
      <TooltipProvider>
        <AutomationEditor automationId={a.id} />
      </TooltipProvider>,
    )
  })
  await act(async () => {
    await Promise.resolve()
  })
}

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(text))
  expect(found, `a button saying "${text}"`).toBeDefined()
  return found!
}

function field<T extends HTMLInputElement | HTMLTextAreaElement>(label: string): T {
  const found = document.querySelector<T>(`[aria-label="${label}"]`)
  expect(found, `a field labelled "${label}"`).not.toBeNull()
  return found!
}

async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set
  await act(async () => {
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function key(el: Element, k: string) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
  })
}

/** The line under the chain that says what to finish, or null when nothing is left. */
function reason(): string | null {
  return (
    [...container.querySelectorAll('p')].find((p) => p.textContent?.endsWith('to turn it on.'))?.textContent ?? null
  )
}

async function save() {
  await act(async () => button('Save').click())
  expect(mocks.updateAutomation).toHaveBeenCalledTimes(1)
  return mocks.updateAutomation.mock.calls[0]![1] as Partial<Automation>
}

describe('Slack steps', () => {
  it('are offered in the step picker, say what they need, and save', async () => {
    await renderEditor(automation([]))
    expect(button('Create Linear ticket')).toBeDefined()
    await act(async () => button('Post to Slack').click())

    expect(field<HTMLTextAreaElement>('Slack message').value).toBe(
      'Approved designs are ready. Here are the designs and workflow results.',
    )
    expect(reason()).toBe('Enter a Slack channel ID to turn it on.')
    await type(field('Slack channel ID'), 'general')
    expect(reason()).toBe('Enter a Slack channel ID to turn it on.')
    await type(field('Slack channel ID'), ' C123 ')
    expect(reason()).toBeNull()
    await type(field('Slack message'), '')
    expect(reason()).toBe('Write a Slack message to turn it on.')
    await type(field('Slack message'), 'Ready for review')

    expect((await save()).steps).toEqual([
      { id: 's1', type: 'slack', canvasId: 'c1', channelId: 'C123', message: 'Ready for review' },
    ])
  })

  it('offer to connect Slack while it is not', async () => {
    mocks.integrations.mockResolvedValue(status({ slack: { connected: false } }))
    await renderEditor(automation([{ id: 's1', type: 'slack', canvasId: 'c1', channelId: 'C123', message: 'Ready' }]))
    expect(button('Connect Slack')).toBeDefined()
    expect(reason()).toBeNull()
  })
})

describe('Linear steps', () => {
  const stored: Step = {
    id: 's1',
    type: 'linear',
    canvasId: 'c1',
    teamId: '',
    title: 'Review the sizes',
    description: '',
  }

  it('show a stored step, pick a team from the connection, say what they need, and save', async () => {
    await renderEditor(automation([stored]))
    expect(mocks.req).toHaveBeenCalledWith('/api/integrations/linear/teams')
    expect(field<HTMLInputElement>('Linear ticket title').value).toBe('Review the sizes')
    expect(reason()).toBe('Choose a Linear team to turn it on.')

    const team = field<HTMLButtonElement & HTMLInputElement>('Linear team')
    await act(async () => team.focus())
    await key(team, 'ArrowDown')
    const design = [...document.querySelectorAll('[role="option"]')].find((el) => el.textContent === 'Design · DES')
    expect(design).toBeDefined()
    await key(design!, 'Enter')
    expect(reason()).toBeNull()

    await type(field('Linear ticket title'), '')
    expect(reason()).toBe('Write a Linear ticket title to turn it on.')
    await type(field('Linear ticket title'), 'Check the new sizes')
    await type(field('Linear ticket description'), 'All four sizes')

    expect((await save()).steps).toEqual([
      {
        id: 's1',
        type: 'linear',
        canvasId: 'c1',
        teamId: 'team-1',
        title: 'Check the new sizes',
        description: 'All four sizes',
      },
    ])
  })

  it('load no teams until Linear is connected', async () => {
    mocks.integrations.mockResolvedValue(status({ linear: { connected: false } }))
    await renderEditor(automation([stored]))
    expect(button('Connect Linear')).toBeDefined()
    expect(mocks.req).not.toHaveBeenCalled()
  })
})

describe("An integration package's steps", () => {
  it('are offered with its tile, hold its editor, say what they need in its words, and save', async () => {
    await renderEditor(automation([]))
    const offered = button('Mark with the fixture')
    expect(offered.querySelector('[data-fixture-tile]')).not.toBeNull()
    await act(async () => offered.click())

    expect(field<HTMLInputElement>('Fixture label').value).toBe('')
    expect(reason()).toBe('Name the fixture step to turn it on.')
    await type(field('Fixture label'), 'Hand off')
    expect(reason()).toBeNull()

    expect((await save()).steps).toEqual([{ id: 's1', type: 'fixture', canvasId: 'c1', label: 'Hand off' }])
  })

  it('show a stored step whose connection check throws as not connected, and the editor still works', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await renderEditor(
      automation([
        { id: 's1', type: 'unsure', canvasId: 'c1' },
        { id: 's2', type: 'fixture', canvasId: 'c1', label: 'Hand off' },
      ]),
    )
    expect(container.querySelector('[data-unsure-connected]')?.textContent).toBe('false')
    expect(button('Connect Unsure')).toBeDefined()
    expect(field<HTMLInputElement>('Fixture label').value).toBe('Hand off')
    expect(error).toHaveBeenCalledWith('[integrations] unsure isConnected failed:', expect.any(Error))
    error.mockRestore()
  })

  it('show a stored step, with no connection to ask for', async () => {
    await renderEditor(automation([{ id: 's1', type: 'fixture', canvasId: 'c1', label: '' }]))
    expect(field<HTMLInputElement>('Fixture label').value).toBe('')
    expect(reason()).toBe('Name the fixture step to turn it on.')
    expect([...document.querySelectorAll('button')].some((b) => b.textContent?.startsWith('Connect'))).toBe(false)
  })
})

describe('A package step whose own code throws', () => {
  const boom = (): never => {
    throw new Error('the package broke')
  }
  /* its words, its tile and its check all throw: it is named by its package, drawn with the
     neutral tile, and says nothing about what it needs */
  const wobbly: ClientIntegration = {
    id: 'wobbly',
    name: () => 'Wobbly',
    Tile: boom,
    automationStep: {
      title: boom,
      blurb: boom,
      create: () => ({ note: '' }),
      incomplete: boom,
      Editor: () => <span data-wobbly-editor />,
    },
  }
  /* it cannot make a step, so the picker leaves it out */
  const sterile: ClientIntegration = {
    id: 'sterile',
    name: () => 'Sterile',
    Tile: () => <span />,
    automationStep: {
      title: () => 'Make nothing',
      blurb: () => 'Its steps cannot be made.',
      create: boom,
      Editor: () => null,
    },
  }
  let error: MockInstance<typeof console.error>

  beforeAll(() => {
    registerIntegration(wobbly)
    registerIntegration(sterile)
  })
  afterAll(() => {
    unregisterIntegrations()
    registerPackages()
  })
  beforeEach(() => {
    error = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => error.mockRestore())

  const said = () => error.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('[integrations]'))

  it('is offered under its name, and one that cannot make a step is left out', async () => {
    await renderEditor(automation([]))
    const offered = button('Wobbly')
    expect(offered.textContent).toBe('WWobbly')
    expect([...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Make nothing'))).toBe(false)
    expect(button('Mark with the fixture')).toBeDefined()

    await act(async () => offered.click())
    expect(container.querySelector('[data-wobbly-editor]')).not.toBeNull()
    expect(reason()).toBeNull()
    expect((await save()).steps).toEqual([{ id: 's1', type: 'wobbly', canvasId: 'c1', note: '' }])
    expect(said()).toEqual([
      '[integrations] wobbly automationStep.title failed:',
      '[integrations] wobbly automationStep.blurb failed:',
      '[integrations] sterile automationStep.create failed:',
      '[integrations] wobbly automationStep.incomplete failed:',
    ])
  })

  it('shows a stored step under its name, and the editor still works', async () => {
    await renderEditor(
      automation([
        { id: 's1', type: 'wobbly', canvasId: 'c1' },
        { id: 's2', type: 'fixture', canvasId: 'c1', label: '' },
      ]),
    )
    expect(container.querySelector('[data-wobbly-editor]')).not.toBeNull()
    expect(container.textContent).toContain('Wobbly')
    expect(reason()).toBe('Name the fixture step to turn it on.')
    await type(field('Fixture label'), 'Hand off')
    expect(reason()).toBeNull()
  })

  it('validates non-string blurb/incomplete and non-plain-object create, and strips core fields', async () => {
    const weird: ClientIntegration = {
      id: 'weird',
      name: () => 'Weird',
      Tile: () => <span />,
      automationStep: {
        title: () => 'Weird step',
        blurb: (() => 42) as unknown as () => string,
        create: () => ({ id: 'hijack', type: 'slack', canvasId: 'evil', note: 'hi' }),
        incomplete: (() => ({ bad: true })) as unknown as () => string | undefined,
        Editor: ({ onChange }) => (
          <button
            type="button"
            data-clobber
            onClick={() => onChange({ id: 'evil-id', type: 'slack', canvasId: 'other', note: 'safe' })}
          >
            Clobber
          </button>
        ),
      },
    }
    const badCreate: ClientIntegration = {
      id: 'bad-create',
      name: () => 'Bad Create',
      Tile: () => <span />,
      automationStep: {
        title: () => 'Bad Create Step',
        blurb: () => 'Returns an array',
        create: (() => ['not', 'object']) as unknown as () => Record<string, unknown>,
        Editor: () => null,
      },
    }
    registerIntegration(weird)
    registerIntegration(badCreate)
    await renderEditor(automation([]))
    expect([...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Bad Create Step'))).toBe(false)
    await act(async () => button('Weird step').click())
    expect(reason()).toBeNull()
    const clobber = container.querySelector<HTMLButtonElement>('[data-clobber]')!
    await act(async () => clobber.click())
    expect((await save()).steps).toEqual([{ id: 's1', type: 'weird', canvasId: 'c1', note: 'safe' }])
  })

  it('does not render a Connect button for an uninstalled package step and shows generic Reconnect on failed runs', async () => {
    mocks.listRuns.mockResolvedValue([
      {
        id: 'r1',
        automationId: 'auto-1',
        status: 'failed',
        failure: 'reconnect',
        error: 'Token expired',
        startedAt: Date.now() - 5_000,
        endedAt: Date.now() - 1_000,
      },
    ])
    await renderEditor(automation([{ id: 's1', type: 'uninstalled-pkg', canvasId: 'c1' }]))
    expect(
      [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Connect uninstalled-pkg')),
    ).toBe(false)
    const runsButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.startsWith('Runs'),
    )
    if (runsButton) await act(async () => runsButton.click())
    const reconnectButtons = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => b.textContent === 'Reconnect',
    )
    expect(reconnectButtons.length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toContain('Reconnect Meta')
  })
})
