/* A keyboard chord, as the action registry binds it. `mod` is ⌘ on a Mac and
   Ctrl elsewhere; `ctrl` is the Control key itself, which only a Mac tells
   apart from `mod`. Chords with ⌥ or ⇧ on a digit or punctuation key name the
   physical key by `code`, since macOS types another character for ⌥ chords
   and ⇧1 is '!' on most layouts. */

import { pressedKey } from '../keys'

export interface Chord {
  /** `KeyboardEvent.key`, compared case-insensitively */
  key?: string
  /** `KeyboardEvent.code`, the physical key */
  code?: string
  mod?: boolean
  shift?: boolean
  alt?: boolean
  ctrl?: boolean
  /** bound on a Mac only: elsewhere the chord belongs to the system (⌃C is copy) */
  macOnly?: boolean
  /** bound everywhere but a Mac, where the chord means something else (⌘Y is outlines there) */
  notMac?: boolean
  /** acts from inside text fields too (⌘K, ⌘/) */
  global?: boolean
}

export type KeyInput = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>

export const IS_MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)

/** Whether the event is this chord, modifiers exactly. */
export function matchesChord(e: KeyInput, chord: Chord, mac = IS_MAC): boolean {
  if ((chord.macOnly && !mac) || (chord.notMac && mac)) return false
  if (mac) {
    if (e.metaKey !== !!chord.mod || e.ctrlKey !== !!chord.ctrl) return false
  } else if ((e.ctrlKey || e.metaKey) !== (!!chord.mod || !!chord.ctrl)) {
    /* off a Mac either key is the modifier, as the canvas always read it:
       Ctrl for people, the Meta key for a keyboard (or a driver) that sends it */
    return false
  }
  if (e.altKey !== !!chord.alt || e.shiftKey !== !!chord.shift) return false
  if (chord.code) return e.code === chord.code
  return !!chord.key && pressedKey(e) === chord.key.toLowerCase()
}

const KEY_GLYPHS: Record<string, string> = {
  Backspace: '⌫',
  Delete: '⌦',
  Enter: '↩',
  Escape: 'Esc',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Home: 'Home',
  End: 'End',
  Tab: '⇥',
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Period: '.',
  Comma: ',',
  Quote: "'",
  Equal: '+',
  Minus: '−',
}

/** The key's face: a letter upper-cased, a code turned back into its key. */
function keyFace(chord: Chord): string {
  if (chord.code) {
    if (chord.code.startsWith('Key')) return chord.code.slice(3)
    if (chord.code.startsWith('Digit')) return chord.code.slice(5)
    return KEY_GLYPHS[chord.code] ?? chord.code
  }
  const key = chord.key ?? ''
  if (key === '?') return '?'
  return KEY_GLYPHS[key] ?? (key.length === 1 ? key.toUpperCase() : key)
}

/** The chord as a menu shows it: ⌃⌥⇧⌘K on a Mac, Ctrl+Alt+Shift+K elsewhere. */
export function chordHint(chord: Chord, mac = IS_MAC): string {
  const face = keyFace(chord)
  if (mac) {
    return `${chord.ctrl ? '⌃' : ''}${chord.alt ? '⌥' : ''}${chord.shift ? '⇧' : ''}${chord.mod ? '⌘' : ''}${face}`
  }
  const parts = [chord.mod || chord.ctrl ? 'Ctrl' : '', chord.alt ? 'Alt' : '', chord.shift ? 'Shift' : '', face]
  return parts.filter(Boolean).join('+')
}

const PUNCTUATION: Record<string, string> = {
  '[': 'BracketLeft',
  '{': 'BracketLeft',
  ']': 'BracketRight',
  '}': 'BracketRight',
  ',': 'Comma',
  '<': 'Comma',
  '.': 'Period',
  '>': 'Period',
  '/': 'Slash',
  '?': 'Slash',
  '\\': 'Backslash',
  '|': 'Backslash',
  "'": 'Quote',
  '"': 'Quote',
  '=': 'Equal',
  '+': 'Equal',
  '-': 'Minus',
  _: 'Minus',
  ';': 'Semicolon',
  ':': 'Semicolon',
  '`': 'Backquote',
  '~': 'Backquote',
  '!': 'Digit1',
  '@': 'Digit2',
  '#': 'Digit3',
  $: 'Digit4',
  '%': 'Digit5',
  '^': 'Digit6',
  '&': 'Digit7',
  '*': 'Digit8',
  '(': 'Digit9',
  ')': 'Digit0',
  ' ': 'Space',
}
const NAMED_BY_LOWER = new Map(
  [
    'Enter',
    'Backspace',
    'Delete',
    'Escape',
    'Tab',
    'Home',
    'End',
    'PageUp',
    'PageDown',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
  ].map((name) => [name.toLowerCase(), name]),
)

/** The physical key, as `KeyboardEvent.code` names it (the macOS menu bar's accelerators read it);
 *  null for a key it has no name for. */
export function chordCode(chord: Chord): string | null {
  if (chord.code) return chord.code
  const key = chord.key ?? ''
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`
  if (/^\d$/.test(key)) return `Digit${key}`
  return PUNCTUATION[key] ?? NAMED_BY_LOWER.get(key.toLowerCase()) ?? null
}

/* the key and modifiers a chord is pressed with on one platform; off a Mac ⌘ and Ctrl are one */
function pressedOn(chord: Chord, mac: boolean): string {
  const key = chordCode(chord) ?? `key:${(chord.key ?? '').toLowerCase()}`
  const primary = mac ? `${!!chord.mod}${!!chord.ctrl}` : `${!!chord.mod || !!chord.ctrl}`
  return `${key} ${primary} ${!!chord.alt} ${!!chord.shift}`
}

/** Whether one key press is both chords, on a Mac or elsewhere. */
export function chordsClash(a: Chord, b: Chord): boolean {
  return [true, false].some((mac) => boundOn(a, mac) && boundOn(b, mac) && pressedOn(a, mac) === pressedOn(b, mac))
}

/** The first chord bound on this platform, for a hint; null when none is. */
export function firstChord(chords: readonly Chord[] | undefined, mac = IS_MAC): Chord | null {
  return chords?.find((c) => boundOn(c, mac)) ?? null
}

/** Whether the chord is bound on this system at all. */
export function boundOn(chord: Chord, mac = IS_MAC): boolean {
  return mac ? !chord.notMac : !chord.macOnly
}
