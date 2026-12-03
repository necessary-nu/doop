/* The fixture integration package's browser side: its ClientIntegration, written as a package's
   bundle is, with `react` and `@doop-design/integration-api` left to the page's import map. Its
   card keeps React state, which works only on the React that renders it, and reads and writes the
   editor's store. */
import { createElement, useState } from 'react'
import { Button, Input, useStore } from '@doop-design/integration-api'

function SettingsCard() {
  const [clicks, setClicks] = useState(0)
  const notice = useStore((s) => s.notice?.text ?? 'no notice')
  return createElement(
    'div',
    { className: 'fixture-badge', 'data-fixture-card': '' },
    createElement('span', { 'data-fixture-clicks': '' }, `Clicked ${clicks} times`),
    createElement(Button, { onClick: () => setClicks((n) => n + 1) }, 'Count'),
    createElement('span', { 'data-fixture-notice': '' }, notice),
    createElement(Button, { onClick: () => useStore.getState().pushNotice('Fixture notice') }, 'Notify'),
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

export default { id: 'fixture', name: 'Fixture', Tile, automationStep, SettingsCard }
