/* A package's ClientIntegration as the core reads it. A package's bundle is checked by nobody's
   types, and the core reads parts of it outside the package's own components: every command at
   once (the keyboard, ⌘K, the menus, the macOS menu bar's payload), the slots it mounts, the compose
   hooks every frame passes. So each part is checked once, as the package registers, and one the
   core could not read is left out, said in the log with why; the rest of the package stays. The
   built-ins are the core's own code and are not checked. */

import { isValidElement } from 'react'
import { MENU_IDS } from '../lib/actions/menuIds'
import type { ClientIntegration } from './index'

type Check = (value: unknown) => string | undefined

const said = new Set<string>()

/** Log, once per package and part, that the part was left out. */
function leftOut(id: string, part: string, why: string): void {
  const key = `${id}\u0000${part}\u0000${why}`
  if (said.has(key)) return
  said.add(key)
  console.error(`[integrations] ${id} ${part} left out: ${why}`)
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const fn: Check = (value) => (typeof value === 'function' ? undefined : 'not a function')

/* a function component, or what memo, forwardRef and lazy make (objects React tags);
   not an already-created React element (`<MyIcon />`) */
const component: Check = (value) =>
  typeof value === 'function' || (isRecord(value) && '$$typeof' in value && !isValidElement(value))
    ? undefined
    : 'not a component'

/* a catalog key or `(t) => string` (`IntegrationText`); what the function answers is checked where it is read */
const text: Check = (value) =>
  typeof value === 'string' || typeof value === 'function' ? undefined : 'not text or a function answering text'

function checkNode(value: unknown, visiting: WeakSet<object>, visited: WeakSet<object>): string | undefined {
  if (
    value === null ||
    value === undefined ||
    ['string', 'number', 'boolean'].includes(typeof value) ||
    isValidElement(value)
  )
    return undefined
  if (Array.isArray(value)) {
    if (visited.has(value)) return undefined
    if (visiting.has(value)) return 'not something React can draw'
    visiting.add(value)
    const ok = value.every((item) => !checkNode(item, visiting, visited))
    visiting.delete(value)
    if (ok) visited.add(value)
    return ok ? undefined : 'not something React can draw'
  }
  return 'not something React can draw'
}

const node: Check = (value) => checkNode(value, new WeakSet(), new WeakSet())

/** An object whose fields pass their checks; an optional field may be left out. */
function shape(fields: Record<string, Check>, optional: readonly string[] = []): Check {
  return (value) => {
    if (!isRecord(value)) return 'not an object'
    for (const [field, check] of Object.entries(fields)) {
      if (value[field] === undefined && optional.includes(field)) continue
      const why = check(value[field])
      if (why) return `its ${field} is ${why}`
    }
    return undefined
  }
}

const nonEmpty: Check = (value) => (typeof value === 'string' && value !== '' ? undefined : 'not a name')

/** Every part of a `ClientIntegration` the core reads, but `id`, `name` and `actions`. */
const PARTS: Record<string, Check> = {
  Tile: component,
  importSource: shape({ title: text, blurb: text, icon: node }),
  disconnectCopy: text,
  isConnected: fn,
  disconnect: fn,
  SettingsCard: component,
  ImportSection: component,
  onRoomData: fn,
  onRoomMessage: fn,
  elementMenu: component,
  frameMenu: component,
  pageMenu: component,
  elementSection: component,
  frameSection: component,
  pageSection: component,
  layerBadge: component,
  topBar: component,
  layersTab: shape({ id: nonEmpty, label: text, icon: node, Panel: component }),
  useMarkers: fn,
  compose: shape({ frameData: fn, subscribe: fn, apply: fn, strip: fn }),
  automationPull: shape({
    blurb: nonEmpty,
    subtitle: nonEmpty,
    placeholder: nonEmpty,
    field: (v) => (v === 'url' ? undefined : 'not url'),
  }),
  automationStep: shape({ title: fn, blurb: fn, create: fn, incomplete: fn, Editor: component }, ['incomplete']),
}

const MODIFIERS = ['mod', 'shift', 'alt', 'ctrl', 'macOnly', 'notMac', 'global'] as const

/** Why the keyboard could not read `chord`; undefined when it can. */
function chordProblem(chord: unknown): string | undefined {
  if (!isRecord(chord)) return 'not a chord'
  const { key, code } = chord
  if (key !== undefined && typeof key !== 'string') return 'its key is not text'
  if (code !== undefined && typeof code !== 'string') return 'its code is not text'
  if (!key && !code) return 'it names no key'
  const odd = MODIFIERS.find((modifier) => chord[modifier] !== undefined && typeof chord[modifier] !== 'boolean')
  return odd ? `its ${odd} is not true or false` : undefined
}

const action = shape(
  {
    id: nonEmpty,
    label: text,
    menu: (value) => (MENU_IDS.includes(value as never) ? undefined : `not one of ${MENU_IDS.join(', ')}`),
    section: (value) => (typeof value === 'number' && Number.isFinite(value) ? undefined : 'not a number'),
    run: fn,
    enabled: fn,
    checked: fn,
    edit: (value) => (typeof value === 'boolean' ? undefined : 'not true or false'),
    hideWhenDisabled: (value) => (typeof value === 'boolean' ? undefined : 'not true or false'),
  },
  ['enabled', 'checked', 'edit', 'hideWhenDisabled'],
)

/** The package's commands the core can read, each chord the keyboard cannot read dropped from its
 *  command; undefined for a value that is not a list. */
function checkedActions(id: string, actions: unknown): unknown[] | undefined {
  if (!Array.isArray(actions)) {
    leftOut(id, 'actions', 'not a list')
    return undefined
  }
  const seen = new Set<string>()
  return actions.flatMap((entry: unknown, i) => {
    const named = isRecord(entry) && typeof entry.id === 'string' && entry.id ? `action ${entry.id}` : `actions[${i}]`
    const why = action(entry)
    if (why || !isRecord(entry)) {
      leftOut(id, named, why ?? 'not an object')
      return []
    }
    if (seen.has(entry.id as string)) {
      leftOut(id, named, 'an earlier action has its id')
      return []
    }
    seen.add(entry.id as string)
    if (entry.keys === undefined) return [entry]
    if (!Array.isArray(entry.keys)) {
      leftOut(id, `${named} keys`, 'not a list')
      return [{ ...entry, keys: undefined }]
    }
    const keys = entry.keys.filter((chord: unknown, j) => {
      const bad = chordProblem(chord)
      if (bad) leftOut(id, `${named} keys[${j}]`, bad)
      return !bad
    })
    return [{ ...entry, keys }]
  })
}

/** The integration with every part the core could not read left out, and logged. An automation
 *  step or pull is kept only with the `Tile` it is drawn with. */
export function checkedIntegration(integration: ClientIntegration): ClientIntegration {
  const given = integration as unknown as Record<string, unknown>
  const id = String(given.id)
  const kept: Record<string, unknown> = { ...given }
  for (const [part, check] of Object.entries(PARTS)) {
    if (given[part] === undefined) continue
    const why = check(given[part])
    if (!why) continue
    delete kept[part]
    leftOut(id, part, why)
  }
  for (const automation of ['automationStep', 'automationPull'] as const) {
    if (kept[automation] === undefined || kept.Tile !== undefined) continue
    delete kept[automation]
    leftOut(id, automation, 'it has no Tile to be drawn with')
  }
  if (given.actions !== undefined) {
    const actions = checkedActions(id, given.actions)
    if (actions) kept.actions = actions
    else delete kept.actions
  }
  return kept as unknown as ClientIntegration
}
