// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Chord } from '../src/lib/actions/chords'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

const { actionLabel, canvasActions, dispatchActionKey, isEnabled, setActionHost } =
  await import('../src/lib/actions/registry')
const { t } = await import('../src/lib/i18n')
const { nativeMenus, nativeStates } = await import('../src/lib/appMenu')
const { registerIntegration, unregisterIntegrations } = await import('../src/integrations')
const { CommandPalette } = await import('../src/components/CommandPalette')
const { MainMenu } = await import('../src/components/MainMenu')
const { useStore } = await import('../src/lib/store')
type ActionHost = import('../src/lib/actions/registry').ActionHost

/* An integration package's commands are read wherever every command is: the keyboard, the ⌘K
   palette, the main menu and the macOS menu bar. One whose `enabled`, `checked`, `run` or label
   throws is that package's failure alone: it reads as disabled, unchecked, not run or named by its
   id, is logged once, and every other command goes on working. */

const boom = (): never => {
  throw new Error('the package broke')
}
const J: Chord = { code: 'KeyJ', mod: true, alt: true, shift: true }
const U: Chord = { code: 'KeyU', mod: true, alt: true, shift: true }
const backupRun = vi.fn()

function stubHost(): ActionHost {
  const noop = () => {}
  return {
    canvasId: 'c1',
    guest: false,
    presenting: false,
    hideUiActive: true,
    agentsOpen: false,
    openPalette: vi.fn(),
    openAgent: noop,
    openShortcuts: noop,
    goToFiles: noop,
    openDocs: noop,
    contactSupport: noop,
    openFind: noop,
    findStep: noop,
    openExport: noop,
    openImport: noop,
    openVersionHistory: noop,
    openLink: noop,
    placeImage: noop,
    newCanvas: noop,
    duplicateCanvas: noop,
    present: noop,
    toggleHideUi: noop,
    toggleAgents: noop,
  }
}

function keyEvent(code: string, mods: Partial<KeyboardEvent> = {}) {
  return {
    key: code.replace('Key', '').toLowerCase(),
    code,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    preventDefault: vi.fn(),
    ...mods,
  }
}

let host: ActionHost
let error: ReturnType<typeof vi.spyOn>

beforeAll(() => {
  registerIntegration({
    id: 'broken',
    name: () => 'Broken',
    actions: [
      {
        id: 'enabled',
        label: () => 'Broken enabled',
        menu: 'object',
        section: 90,
        keys: [J],
        enabled: boom,
        run: vi.fn(),
      },
      { id: 'checked', label: () => 'Broken checked', menu: 'object', section: 90, checked: boom, run: vi.fn() },
      { id: 'run', label: () => 'Broken run', menu: 'object', section: 90, keys: [U], run: boom },
      { id: 'label', label: boom, menu: 'object', section: 90, run: vi.fn() },
    ],
  })
  /* another package's command on the same chord as the one whose `enabled` throws */
  registerIntegration({
    id: 'backup',
    name: () => 'Backup',
    actions: [{ id: 'same-chord', label: () => 'Backup', menu: 'object', section: 91, keys: [J], run: backupRun }],
  })
})
afterAll(() => unregisterIntegrations())

beforeEach(() => {
  host = stubHost()
  setActionHost(host)
  useStore.setState({ canvas: null, role: 'edit' } as never)
  error = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  setActionHost(null)
  error.mockRestore()
  backupRun.mockClear()
})

const action = (id: string) => canvasActions().find((a) => a.id === id)!

describe('a package command that throws', () => {
  it('reads as disabled, unchecked, not run, or named by its id', () => {
    expect(isEnabled(action('broken:enabled'))).toBe(false)
    expect(action('broken:checked').checked?.()).toBe(false)
    expect(action('broken:run').run()).toBe(false)
    expect(actionLabel(action('broken:label'), t)).toBe('broken:label')
  })

  it('leaves its chord to the next binding and the browser, and the keyboard goes on', () => {
    expect(() =>
      dispatchActionKey(keyEvent('KeyJ', { metaKey: true, altKey: true, shiftKey: true }), false, true),
    ).not.toThrow()
    expect(backupRun).toHaveBeenCalledOnce()

    const unrun = keyEvent('KeyU', { metaKey: true, altKey: true, shiftKey: true })
    expect(dispatchActionKey(unrun, false, true)).toBe(false)
    expect(unrun.preventDefault).not.toHaveBeenCalled()

    expect(dispatchActionKey(keyEvent('KeyK', { metaKey: true }), false, true)).toBe(true)
    expect(host.openPalette).toHaveBeenCalled()
  })

  it('is logged once, however often it is read', () => {
    registerIntegration({
      id: 'logged',
      name: () => 'Logged',
      actions: [{ id: 'flaky', label: () => 'Flaky', menu: 'object', section: 92, enabled: boom, run: vi.fn() }],
    })
    for (let i = 0; i < 3; i++) isEnabled(action('logged:flaky'))
    expect(error.mock.calls).toEqual([['[integrations] logged action flaky enabled failed:', expect.any(Error)]])
  })

  it('leaves the macOS menu bar its states and its menus', () => {
    const states = new Map(nativeStates().map(([id, ...state]) => [id, state]))
    expect(states.get('broken:enabled')).toEqual([false, null])
    expect(states.get('broken:checked')).toEqual([true, false])
    expect(states.get('zoom-in')).toEqual([true, null])
    const object = nativeMenus().find((menu) => menu.id === 'object')!
    expect(object.items.map((item) => item?.label)).toContain('broken:label')
  })

  it('coerces non-boolean enabled and checked results from package actions to booleans', () => {
    registerIntegration({
      id: 'coerced',
      name: () => 'Coerced',
      actions: [
        {
          id: 'truthy',
          label: () => 'Truthy',
          menu: 'object',
          section: 93,
          enabled: (() => 'yes') as unknown as () => boolean,
          checked: (() => 42) as unknown as () => boolean,
          run: vi.fn(),
        },
        {
          id: 'falsy',
          label: () => 'Falsy',
          menu: 'object',
          section: 93,
          enabled: (() => '') as unknown as () => boolean,
          checked: (() => 0) as unknown as () => boolean,
          run: vi.fn(),
        },
      ],
    })
    expect(isEnabled(action('coerced:truthy'))).toBe(true)
    expect(action('coerced:truthy').checked?.()).toBe(true)
    expect(isEnabled(action('coerced:falsy'))).toBe(false)
    expect(action('coerced:falsy').checked?.()).toBe(false)
    const states = new Map(nativeStates().map(([id, ...state]) => [id, state]))
    expect(states.get('coerced:truthy')).toEqual([true, true])
    expect(states.get('coerced:falsy')).toEqual([false, false])
  })
})

describe('the menus that list a package command that throws', () => {
  let root: Root
  let container: HTMLDivElement
  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.body.replaceChildren()
  })

  it('the ⌘K palette still opens, without it', async () => {
    await act(async () => root.render(<CommandPalette onClose={() => {}} onAsk={null} />))
    const items = [...document.querySelectorAll('[cmdk-item]')].map((el) => el.textContent)
    expect(items.some((text) => text?.includes('Broken checked'))).toBe(true)
    expect(items.some((text) => text?.includes('Broken enabled'))).toBe(false)
    expect(items.some((text) => text?.includes('Backup'))).toBe(true)
  })

  it('the main menu still opens, its row disabled', async () => {
    await act(async () => root.render(<MainMenu trigger={<button type="button">Menu</button>} />))
    const trigger = container.querySelector('button')!
    await act(async () => {
      trigger.focus()
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    const object = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent === 'Object',
    )!
    expect(object).toBeDefined()
    await act(async () => {
      object.focus()
      object.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]')]
    const row = (text: string) => rows.find((el) => el.textContent?.startsWith(text))
    expect(row('Broken enabled')?.getAttribute('aria-disabled')).toBe('true')
    expect(row('Broken checked')?.getAttribute('aria-checked')).toBe('false')
    expect(row('broken:label')).toBeDefined()
    expect(row('Backup')).toBeDefined()
  })
})
