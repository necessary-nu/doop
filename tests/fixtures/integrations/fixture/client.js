/* The fixture integration package's browser side: its ClientIntegration, written as a package's
   bundle is, with `react` and `@doop-design/integration-api` left to the page's import map. Its
   card keeps React state, which works only on the React that renders it, and reads the theme the
   app is drawn in, which only the app's own modules know. */
import { createElement, useState } from 'react'
import { Button, Input, useTheme } from '@doop-design/integration-api'

function SettingsCard() {
  const [clicks, setClicks] = useState(0)
  const theme = useTheme()
  return createElement(
    'div',
    { className: 'fixture-badge', 'data-fixture-card': '' },
    createElement('span', { 'data-fixture-clicks': '' }, `Clicked ${clicks} times`),
    createElement(Button, { onClick: () => setClicks((n) => n + 1) }, 'Count'),
    createElement('span', { 'data-fixture-theme': '' }, theme),
  )
}

/* ---- Automation step (tests/automationStepEditor.test.tsx) ----
   The step server.js checks and runs, `{ label }`, in the automation editor. Its words are the
   package's own: a package carries its translations, so it does not read the core's `t`. An
   integration with a step brings the tile its node and the step picker show. */

function Tile({ size = 24, className }) {
  return createElement('span', {
    className,
    'data-fixture-tile': '',
    'aria-hidden': true,
    style: { display: 'inline-block', width: size, height: size, borderRadius: 6, background: 'var(--brand)' },
  })
}

const labelOf = (step) => (typeof step.label === 'string' ? step.label : '')

function StepEditor({ step, onChange }) {
  return createElement(Input, {
    className: 'mt-2',
    'aria-label': 'Fixture label',
    placeholder: 'What to label the designs',
    value: labelOf(step),
    onChange: (event) => onChange({ label: event.target.value }),
  })
}

const automationStep = {
  title: () => 'Mark with the fixture',
  blurb: () => 'Label what the automation made.',
  create: () => ({ label: '' }),
  incomplete: (step) => (labelOf(step).trim() ? undefined : 'Name the fixture step'),
  Editor: StepEditor,
}

/* ---- Frame pipeline (tests/integrationComposeFallback.browser.test.ts) ----
   server.js's transform, which a package's build bundles into both files: the text of the
   elements the room data names upper-cased, per frame, each marked with the text it had. */

const UPPER = 'data-fixture-upper'
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const toAttribute = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
const fromAttribute = (text) => text.replace(/&quot;/g, '"').replace(/&amp;/g, '&')

function apply(html, ids) {
  let composed = html
  for (const id of ids) {
    const element = new RegExp(`<([a-z][\\w-]*)([^>]*\\sdata-doop-id="${escapeRegExp(id)}"[^>]*)>([^<]*)</\\1>`, 'g')
    composed = composed.replace(element, (whole, tag, attributes, text) =>
      attributes.includes(UPPER)
        ? whole
        : `<${tag}${attributes} ${UPPER}="${toAttribute(text)}">${text.toUpperCase()}</${tag}>`,
    )
  }
  return composed
}

function strip(html) {
  if (!html.includes(UPPER)) return html
  const marked = new RegExp(`<([a-z][\\w-]*)([^>]*?) ${UPPER}="([^"]*)"([^>]*)>[^<]*</\\1>`, 'g')
  return html.replace(
    marked,
    (_whole, tag, before, original, after) => `<${tag}${before}${after}>${fromAttribute(original)}</${tag}>`,
  )
}

/** frame id → the ids upper-cased in it, from the room's `init` */
let upper = {}
const listeners = new Set()

const compose = {
  frameData: (frameId) => upper[frameId],
  subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  apply,
  strip,
}

function onRoomData(_canvasId, data) {
  upper = data?.upper ?? {}
  for (const listener of listeners) listener()
}

export default { id: 'fixture', name: () => 'Fixture', Tile, automationStep, SettingsCard, compose, onRoomData }
