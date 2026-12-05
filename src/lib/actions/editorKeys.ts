/* The keys the editor and the desktop shell answer themselves, outside the action registry's
   dispatch: the canvas page's ⌫, Esc, the selection walk and the nudge (src/pages/CanvasPage.tsx),
   the stage's tool letters and its space-bar pan (src/components/Stage.tsx), and the shell's new
   canvas, tab, Settings and close-tab chords (src/lib/desktop.ts). Each of those handlers reads its
   keys from here, so `editorKeys()`, which no integration package's command may take
   (src/lib/actions/registry.ts), lists every one of them. */

import { TOOLS } from '../tools'
import type { Chord } from './chords'

/** ⌫ and ⌦: the canvas page removes the selection, with any modifier held. */
export const DELETE_KEYS: readonly string[] = ['Backspace', 'Delete']

/** Esc: the canvas page clears the selection and the stage goes back to Select, with any modifier. */
export const ESCAPE_KEY = 'Escape'

/** ↩ and Tab, bare or with ⇧: the canvas page walks the selection (in, out, along the siblings). */
export const WALK_KEYS: readonly string[] = ['Enter', 'Tab']

/** The arrows, bare or with ⇧ (ten times as far): the canvas page nudges the selection. */
export const ARROW_NUDGE: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}

/** Space, with any modifier: the stage pans while it is held. */
export const PAN_KEY = ' '

/** ⌘N (Ctrl+N elsewhere): New canvas, in the desktop app. Its shell answers the key on every page,
 *  the canvas included, so the registry's action wears the chord as a hint only. A browser opens a
 *  window on ⌘N and never shows the page the key, so there the action has no chord at all. */
export const NEW_CANVAS_SHORTCUT: Chord = { key: 'n', mod: true }

/** ⌘1 opens Home and ⌘2 to ⌘9 the open canvas tabs, by physical key, in the desktop shell. */
export const TAB_SHORTCUTS: readonly Chord[] = Array.from({ length: 9 }, (_, i) => ({
  code: `Digit${i + 1}`,
  mod: true,
}))

/** ⌘, (Ctrl+, elsewhere) opens Settings, as every Mac app and most desktop apps on Windows and Linux
 *  bind it. By physical key, like the tab chords. */
export const SETTINGS_SHORTCUT: Chord = { code: 'Comma', mod: true }

/** ⌘W (Ctrl+W elsewhere) closes the active tab in the desktop shell. */
export const CLOSE_TAB_SHORTCUT: Chord = { key: 'w', mod: true }

/* ⌘C, ⌘X, ⌘V (Ctrl+C/X/V elsewhere): Copy, Cut and Paste belong to the canvas and the system */
const CLIPBOARD_SHORTCUTS: readonly Chord[] = [
  { key: 'c', mod: true },
  { key: 'x', mod: true },
  { key: 'v', mod: true },
]

const MODIFIER_SETS: readonly Omit<Chord, 'key' | 'code'>[] = Array.from({ length: 16 }, (_, bits) => ({
  mod: !!(bits & 1),
  ctrl: !!(bits & 2),
  alt: !!(bits & 4),
  shift: !!(bits & 8),
}))

const withAnyModifiers = (key: string): Chord[] => MODIFIER_SETS.map((modifiers) => ({ key, ...modifiers }))
const bareOrShifted = (key: string): Chord[] => [{ key }, { key, shift: true }]

/** Every key the editor and the shell answer outside the registry. */
export function editorKeys(): readonly Chord[] {
  return [
    ...DELETE_KEYS.flatMap(withAnyModifiers),
    ...withAnyModifiers(ESCAPE_KEY),
    ...WALK_KEYS.flatMap(bareOrShifted),
    ...Object.keys(ARROW_NUDGE).flatMap(bareOrShifted),
    ...withAnyModifiers(PAN_KEY),
    ...TOOLS.map(({ key }) => ({ key: key.toLowerCase() })),
    ...CLIPBOARD_SHORTCUTS,
    NEW_CANVAS_SHORTCUT,
    ...TAB_SHORTCUTS,
    SETTINGS_SHORTCUT,
    CLOSE_TAB_SHORTCUT,
  ]
}
