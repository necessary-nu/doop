// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { Chord } from '../src/lib/actions/chords'

/* A package's command never takes a key the editor or the desktop shell answers (spec: integration
   packages, `ClientIntegration`, `actions`): a built-in command's chord, on any platform, or one of
   the keys the canvas page, the stage and the shell answer themselves (⌫, Esc, ↩, Tab, the arrows,
   the tool letters, space, ⌘N, ⌘1–9, ⌘, and ⌘W). Such a chord is left out of the command, said once,
   and the key does what it did before the package came. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

const { canvasActions, dispatchActionKey, setActionHost } = await import('../src/lib/actions/registry')
const { registerIntegration, unregisterIntegrations } = await import('../src/integrations')
type ActionHost = import('../src/lib/actions/registry').ActionHost

const FREE: Chord = { code: 'KeyJ', mod: true, alt: true, shift: true }
const run = vi.fn()
let error: MockInstance<typeof console.error>

beforeEach(() => {
  error = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  setActionHost({ canvasId: 'c1', guest: false, presenting: false } as ActionHost)
})
afterEach(() => {
  unregisterIntegrations()
  setActionHost(null)
  vi.restoreAllMocks()
  run.mockClear()
})

/** Register one command on `chord` (and a chord nobody has), and answer the chords it kept. */
function bind(chord: Chord): readonly Chord[] | undefined {
  registerIntegration({
    id: 'pkg',
    name: () => 'Package',
    actions: [{ id: 'go', label: () => 'Go', menu: 'view', section: 90, keys: [chord, FREE], run }],
  })
  return canvasActions().find((action) => action.id === 'pkg:go')?.keys
}

function press(key: string, code: string, mods: Partial<KeyboardEvent> = {}) {
  const event = {
    key,
    code,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    preventDefault: vi.fn(),
    ...mods,
  }
  return dispatchActionKey(event, false, true)
}

const said = () => error.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('pkg action go'))

describe('a package chord on a key the editor answers itself', () => {
  it.each([
    ['Delete', { key: 'Delete' }, ['Delete', 'Delete']],
    ['Backspace with ⌥', { key: 'Backspace', alt: true }, ['Backspace', 'Backspace', { altKey: true }]],
    ['Escape', { key: 'Escape' }, ['Escape', 'Escape']],
    ['Tab', { key: 'Tab' }, ['Tab', 'Tab']],
    ['⇧↩', { key: 'Enter', shift: true }, ['Enter', 'Enter', { shiftKey: true }]],
    ['an arrow', { key: 'ArrowLeft' }, ['ArrowLeft', 'ArrowLeft']],
    ['a tool letter', { code: 'KeyR' }, ['r', 'KeyR']],
    ['space', { key: ' ' }, [' ', 'Space']],
    ['lowercase Backspace', { key: 'backspace' }, ['Backspace', 'Backspace']],
    ['lowercase Escape', { key: 'escape' }, ['Escape', 'Escape']],
    ['lowercase ArrowUp', { key: 'arrowup' }, ['ArrowUp', 'ArrowUp']],
    ['⌘C', { key: 'c', mod: true }, ['c', 'KeyC', { metaKey: true }]],
    ['⌘X', { key: 'x', mod: true }, ['x', 'KeyX', { metaKey: true }]],
    ['⌘V', { key: 'v', mod: true }, ['v', 'KeyV', { metaKey: true }]],
  ] as const)('leaves out %s, and the key is not the package’s', (_name, chord, [key, code, mods]) => {
    expect(bind(chord as Chord)).toEqual([FREE])
    expect(press(key, code, mods)).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(said()).toEqual([
      expect.stringMatching(/left out: (the editor answers it itself|a built-in command has it)$/),
    ])
  })
})

describe('a package chord on a key the desktop shell answers', () => {
  it.each([
    ['⌘N', { key: 'n', mod: true }, ['n', 'KeyN', { metaKey: true }]],
    ['⌘2', { code: 'Digit2', mod: true }, ['2', 'Digit2', { metaKey: true }]],
    ['⌘,', { key: ',', mod: true }, [',', 'Comma', { metaKey: true }]],
    ['⌘W', { code: 'KeyW', mod: true }, ['w', 'KeyW', { metaKey: true }]],
  ] as const)('leaves out %s, in a browser too', (_name, chord, [key, code, mods]) => {
    expect(bind(chord as Chord)).toEqual([FREE])
    expect(press(key, code, mods)).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })
})

describe('a package chord a built-in command has', () => {
  it('leaves it out, so the built-in keeps it even while it has nothing to act on', () => {
    /* ⌘D duplicates the selection; with nothing selected it lets the key go */
    expect(bind({ key: 'd', mod: true })).toEqual([FREE])
    expect(press('d', 'KeyD', { metaKey: true })).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(said()).toEqual([expect.stringContaining('a built-in command has it')])
  })

  it('leaves out one a built-in has on the other platform only', () => {
    /* ⌘Y is outlines on a Mac and redo elsewhere, where ⌘ and Ctrl are one modifier */
    expect(bind({ key: 'y', ctrl: true })).toEqual([FREE])
  })

  it.each([
    ['⇧" (pixel grid)', { key: '"', shift: true }],
    ['⇧! (zoom fit)', { key: '!', shift: true }],
    ['⇧@ (zoom selection)', { key: '@', shift: true }],
    ['⌃⇧? (shortcuts)', { key: '?', ctrl: true, shift: true }],
    ['⌘⇧> (font bigger)', { key: '>', mod: true, shift: true }],
    ['⌘⇧< (font smaller)', { key: '<', mod: true, shift: true }],
    ['⌘⇧* (bulleted list)', { key: '*', mod: true, shift: true }],
    ['⌘+ (zoom in)', { key: '+', mod: true }],
  ] as const)('leaves out shifted punctuation chord %s that clashes with a code-based built-in', (_name, chord) => {
    expect(bind(chord as Chord)).toEqual([FREE])
    expect(said()).toEqual([expect.stringContaining('a built-in command has it')])
  })

  it('keeps a chord nobody has, which runs the package’s command', () => {
    const own: Chord = { code: 'KeyU', mod: true, alt: true, shift: true }
    expect(bind(own)).toEqual([own, FREE])
    expect(press('u', 'KeyU', { metaKey: true, altKey: true, shiftKey: true })).toBe(true)
    expect(run).toHaveBeenCalledOnce()
    expect(said()).toEqual([])
  })
})
