// @vitest-environment happy-dom
import { createElement, forwardRef, memo } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { ClientIntegration } from '../src/integrations'

/* What a package hands the core is checked as it registers (spec: integration packages, Client
   loading): a part the core reads outside the package's own components (its commands and their
   chords, its slots, its compose hooks) that is not of the shape the core reads is left out with
   the reason logged, and the rest of the package, and every other command, goes on working. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

const { actionLabel, canvasActions, dispatchActionKey, setActionHost } = await import('../src/lib/actions/registry')
const { nativeMenus } = await import('../src/lib/appMenu')
const { clientIntegrations, registerIntegration, unregisterIntegrations } = await import('../src/integrations')
const { t, translateIn } = await import('../src/lib/i18n')
type ActionHost = import('../src/lib/actions/registry').ActionHost

/** A package's default export as its bundle may write it, mistakes included: the types are the
 *  package's own business, so nothing here is checked by them. */
const loose = (integration: Record<string, unknown>) => integration as unknown as ClientIntegration

const run = vi.fn()
let error: MockInstance<typeof console.error>

beforeEach(() => {
  error = vi.spyOn(console, 'error').mockImplementation(() => {})
  setActionHost({ canvasId: 'c1', guest: false, presenting: false } as ActionHost)
})
afterEach(() => {
  unregisterIntegrations()
  setActionHost(null)
  error.mockRestore()
  run.mockClear()
})

const logged = () => error.mock.calls.map((call) => String(call[0]))
const ids = () => canvasActions().map((action) => action.id)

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

describe('commands', () => {
  it('leaves out commands that are not a list, and the keyboard and menus still work', () => {
    registerIntegration(loose({ id: 'listless', name: 'Listless', actions: 'go' }))
    expect(() => canvasActions()).not.toThrow()
    expect(ids()).toContain('palette')
    expect(ids().some((id) => id.startsWith('listless:'))).toBe(false)
    expect(logged()).toContainEqual(expect.stringContaining('listless actions'))
  })

  it('leaves out a command missing what the core calls or reads, and keeps the package’s others', () => {
    registerIntegration(
      loose({
        id: 'pkg',
        name: 'Package',
        actions: [
          { id: 'good', label: () => 'Good', menu: 'view', section: 90, run },
          { id: 'no-run', label: () => 'No run', menu: 'view', section: 90 },
          { id: 7, label: () => 'Numbered', menu: 'view', section: 90, run },
          { id: 'no-menu', label: () => 'Nowhere', menu: 'sidebar', section: 90, run },
          { id: 'odd-label', label: 42, menu: 'view', section: 90, run },
          { id: 'good', label: () => 'Twice', menu: 'view', section: 90, run },
          null,
        ],
      }),
    )
    expect(ids().filter((id) => id.startsWith('pkg:'))).toEqual(['pkg:good'])
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('pkg action no-run'),
        expect.stringContaining('pkg action no-menu'),
        expect.stringContaining('pkg action odd-label'),
        expect.stringContaining('pkg action good'),
        expect.stringContaining('pkg actions[2]'),
        expect.stringContaining('pkg actions[6]'),
      ]),
    )
  })

  it('drops a chord the keyboard cannot read, keeping its command, and the keys go on', () => {
    registerIntegration(
      loose({
        id: 'chords',
        name: 'Chords',
        actions: [
          {
            id: 'go',
            label: () => 'Go',
            menu: 'view',
            section: 90,
            keys: [{ key: 5 }, { mod: true }, { code: 'KeyJ', mod: true, alt: true, shift: 'yes' }, 'J'],
            run,
          },
        ],
      }),
    )
    const go = canvasActions().find((action) => action.id === 'chords:go')
    expect(go?.keys).toEqual([])
    const unbound = keyEvent('KeyQ', { metaKey: true, ctrlKey: true, altKey: true, shiftKey: true })
    expect(() => dispatchActionKey(unbound, false, true)).not.toThrow()
    expect(() => nativeMenus()).not.toThrow()
    expect(logged().filter((line) => line.includes('chords action go keys'))).toHaveLength(4)
  })

  it('names a command whose label answers something other than text by its id', () => {
    registerIntegration(
      loose({
        id: 'words',
        name: 'Words',
        actions: [{ id: 'go', label: () => ({ text: 'Go' }), menu: 'view', section: 90, run }],
      }),
    )
    const go = canvasActions().find((action) => action.id === 'words:go')!
    expect(actionLabel(go, t)).toBe('words:go')
    const view = nativeMenus().find((menu) => menu.id === 'view')!
    expect(view.items.find((item) => item?.id === 'words:go')?.label).toBe('words:go')
  })
})

describe('slots and hooks', () => {
  it('leaves out a slot that is not a component, and hooks that are not functions', () => {
    registerIntegration(
      loose({
        id: 'slots',
        name: 'Slots',
        elementMenu: 'Link',
        topBar: () => null,
        useMarkers: [],
        onRoomData: () => {},
        compose: { frameData: () => undefined, apply: (html: string) => html },
        layersTab: { id: 'tab', label: () => 'Tab', icon: null },
      }),
    )
    const registered = clientIntegrations().find((integration) => integration.id === 'slots')!
    expect(Object.keys(registered).sort()).toEqual(['id', 'name', 'onRoomData', 'topBar'])
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('slots elementMenu'),
        expect.stringContaining('slots useMarkers'),
        expect.stringContaining('slots compose'),
        expect.stringContaining('slots layersTab'),
      ]),
    )
  })

  it('keeps an automation step only with the tile it is drawn with', () => {
    const step = { title: () => 'Step', blurb: () => 'Does it', create: () => ({}), Editor: () => null }
    registerIntegration(loose({ id: 'tileless', name: 'Tileless', automationStep: step }))
    expect(clientIntegrations().find((integration) => integration.id === 'tileless')?.automationStep).toBeUndefined()
    registerIntegration(loose({ id: 'tiled', name: 'Tiled', Tile: () => null, automationStep: step }))
    expect(clientIntegrations().find((integration) => integration.id === 'tiled')?.automationStep).toBe(step)
  })

  it('rejects a React element passed where a component is expected, while keeping memo and forwardRef', () => {
    const Memo = memo(() => null)
    const Forward = forwardRef<HTMLDivElement>(() => null)
    registerIntegration(
      loose({
        id: 'elements',
        name: 'Elements',
        Tile: createElement('div'),
        elementMenu: createElement('span'),
        topBar: Memo,
        frameMenu: Forward,
      }),
    )
    const registered = clientIntegrations().find((integration) => integration.id === 'elements')!
    expect(registered.Tile).toBeUndefined()
    expect(registered.elementMenu).toBeUndefined()
    expect(registered.topBar).toBe(Memo)
    expect(registered.frameMenu).toBe(Forward)
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('elements Tile left out: not a component'),
        expect.stringContaining('elements elementMenu left out: not a component'),
      ]),
    )
  })

  it('rejects cyclic arrays in ReactNode slots cleanly without overflowing the stack', () => {
    const cycle: unknown[] = []
    cycle.push(cycle)
    const shared = [createElement('span', { key: 'a' }, 'ok')]
    const dag = [shared, shared]
    expect(() =>
      registerIntegration(
        loose({
          id: 'cyclic',
          name: 'Cyclic',
          layersTab: { id: 'tab', label: 'Tab', icon: cycle, Panel: () => null },
          importSource: { title: 'Imp', blurb: 'Blurb', icon: dag },
        }),
      ),
    ).not.toThrow()
    const registered = clientIntegrations().find((integration) => integration.id === 'cyclic')!
    expect(registered.layersTab).toBeUndefined()
    expect(registered.importSource).toBeDefined()
    expect(logged()).toContainEqual(expect.stringContaining('cyclic layersTab'))
  })
})

describe('i18n lookup', () => {
  it('ignores prototype properties on namespaces and catalogs', () => {
    expect(translateIn('en', 'canvas.toString' as never)).toBe('canvas.toString')
    expect(translateIn('en', 'common.constructor' as never)).toBe('common.constructor')
    expect(translateIn('en', 'constructor.name' as never)).toBe('constructor.name')
  })
})
