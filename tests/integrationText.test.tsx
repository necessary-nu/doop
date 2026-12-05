// @vitest-environment happy-dom
import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientIntegration } from '../src/integrations'
import type { Translate } from '../src/lib/i18n'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* Text a package supplies follows a change of language (spec: integration packages,
   `ClientIntegration`): its name, an import source's title and line, a marker's title. Each is a
   catalog key or a function of the translator, read where it shows; one that throws, or answers
   something other than text, shows the fallback and is logged once. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() }, captureCaughtError: vi.fn() }))

const { registerIntegration, unregisterIntegrations, integrationName } = await import('../src/integrations')
const { importSources } = await import('../src/components/importSourceList')
const { ZoomControls } = await import('../src/components/ZoomControls')
const { setLocale, t } = await import('../src/lib/i18n')
const { useStore } = await import('../src/lib/store')

/** The package's own words, in the language the translator it is handed speaks. */
const said = (en: string, pt: string) => (translate: Translate) => (translate('common.cancel') === 'Cancelar' ? pt : en)

const strings = {
  id: 'l10n',
  name: said('Localisation', 'Localização'),
  importSource: {
    title: said('Strings file', 'Arquivo de textos'),
    blurb: said('XLIFF or JSON.', 'XLIFF ou JSON.'),
    icon: null,
  },
  ImportSection: () => null,
  useMarkers: () => [],
} satisfies ClientIntegration

beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}))
afterEach(() => {
  unregisterIntegrations()
  setLocale('en')
  vi.restoreAllMocks()
})

describe('an integration’s name', () => {
  it('reads in the language in use, its id should it throw or answer no text', () => {
    expect(integrationName(strings, t)).toBe('Localisation')
    setLocale('pt-BR')
    expect(integrationName(strings, t)).toBe('Localização')
    const broken = {
      id: 'broken',
      name: () => {
        throw new Error('no words')
      },
    } satisfies ClientIntegration
    expect(integrationName(broken, t)).toBe('broken')
    expect(integrationName({ id: 'odd', name: (() => 7) as unknown as () => string }, t)).toBe('odd')
  })

  it('names the zoom pill’s switch for its markers in the language in use', async () => {
    registerIntegration(strings)
    setLocale('pt-BR')
    const host = document.createElement('div')
    document.body.append(host)
    const root: Root = createRoot(host)
    await act(async () => {
      root.render(
        <ZoomControls
          labelRef={createRef<HTMLSpanElement>()}
          hidden={false}
          onZoomIn={vi.fn()}
          onZoomOut={vi.fn()}
          onZoomTo={vi.fn()}
          onFit={vi.fn()}
          onFitSelection={vi.fn()}
        />,
      )
    })
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
    })
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent)
    expect(items).toContain('Ocultar marcadores de Localização')
    await act(async () => root.unmount())
    host.remove()
    useStore.setState({ viewOptions: { ...useStore.getState().viewOptions, hiddenMarkers: [] } })
  })
})

describe('an import source', () => {
  it('reads its title and line in the language in use', () => {
    registerIntegration(strings)
    expect(importSources().find((source) => source.id === 'l10n')).toMatchObject({
      title: 'Strings file',
      blurb: 'XLIFF or JSON.',
    })
    setLocale('pt-BR')
    expect(importSources().find((source) => source.id === 'l10n')).toMatchObject({
      title: 'Arquivo de textos',
      blurb: 'XLIFF ou JSON.',
    })
  })

  it('is named by its integration when its title throws, with no line when its line does', () => {
    const boom = () => {
      throw new Error('no words')
    }
    registerIntegration({ ...strings, importSource: { title: boom, blurb: boom, icon: null } })
    expect(importSources().find((source) => source.id === 'l10n')).toMatchObject({ title: 'Localisation', blurb: '' })
  })
})
