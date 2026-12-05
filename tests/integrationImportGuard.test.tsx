// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() }, captureCaughtError: vi.fn() }))

const { registerIntegration, unregisterIntegrations } = await import('../src/integrations')
const { ImportModal } = await import('../src/components/import/ImportModal')

/* A package's import source (spec: integration packages, "ClientIntegration"): its row in the
   import picker, which Home and the canvas's import modal share, and its screen in the modal. Each
   is the package's own code, which fails alone. */

function Broken(): ReactNode {
  throw new Error('the package has a bug')
}

let root: Root
let host: HTMLDivElement

beforeAll(() => {
  registerIntegration({
    id: 'crumbly',
    name: () => 'Crumbly',
    importSource: { title: () => 'Crumbly files', blurb: () => 'Bring in what Crumbly holds.', icon: <Broken /> },
    ImportSection: Broken,
  })
  registerIntegration({
    id: 'review-crash',
    name: () => 'Review crash',
    importSource: { title: () => 'Review crash', blurb: () => 'Breaks in review.', icon: <span /> },
    ImportSection: ({ setReview }) => (
      <div>
        <span>Section body</span>
        <button type="button" onClick={() => setReview(<Broken />)}>
          Open review
        </button>
      </div>
    ),
  })
})
afterAll(() => unregisterIntegrations())

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function openImport(initialSource: string | null) {
  const noop = () => {}
  await act(async () =>
    root.render(
      <ImportModal
        canvasId="c1"
        installPass={null}
        installError={null}
        initialSource={initialSource}
        onClose={noop}
        onDone={noop}
        onImporting={noop}
        onQueued={noop}
        onConnectAgent={noop}
      />,
    ),
  )
}

describe('a package import source that throws', () => {
  it('keeps the picker, its row marked as failed', async () => {
    await openImport(null)
    const rows = [...document.querySelectorAll('[role="dialog"] button')].map((row) => row.textContent)
    expect(rows.some((text) => text?.includes('Crumbly files'))).toBe(true)
    expect(rows.some((text) => text?.includes('Website'))).toBe(true)
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull()
  })

  it('keeps the import modal, its screen the error fallback with a way back to the picker', async () => {
    await openImport('crumbly')
    expect(document.querySelector('[data-slot="error-fallback"]')).not.toBeNull()
    const back = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Back')
    expect(back).toBeDefined()
    await act(async () => back!.click())
    expect(document.body.textContent).toContain('Crumbly files')
  })

  it('isolates a throwing integrationReview view and lets Back leave the review', async () => {
    await openImport('review-crash')
    const openReview = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open review')!
    await act(async () => openReview.click())
    expect(document.querySelector('[data-slot="error-fallback"]')).not.toBeNull()
    const back = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Back')
    expect(back).toBeDefined()
    await act(async () => back!.click())
    expect(document.body.textContent).toContain('Section body')
  })
})
