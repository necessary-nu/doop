// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Canvas, Frame } from '../shared/types'
import type {
  ClientIntegration,
  ElementMenuProps,
  ElementSectionProps,
  FrameMenuProps,
  FrameSectionProps,
  LayerBadgeProps,
  PageMenuProps,
  PageSectionProps,
  TopBarProps,
} from '../src/integrations'
import { actWaitFor } from './support/actWaitFor.ts'

/* The slots of `ClientIntegration` (spec: integration packages, "ClientIntegration"), each filled by
   an integration registered here and rendered by the editor's real component that hosts it. */

vi.mock('../src/lib/posthog', () => ({
  posthog: { capture: vi.fn() },
  captureCaughtError: vi.fn(),
  openSupportChat: vi.fn(),
}))
/* the canvas page with no room and no stage: its bar is what is under test */
vi.mock('../src/lib/ws', () => ({ connect: vi.fn(), disconnect: vi.fn(), sendWs: vi.fn() }))
vi.mock('../src/components/Stage', () => ({ Stage: () => null }))
/* no server: the session is a signed-in person, and every other call answers an empty object */
vi.stubGlobal(
  'fetch',
  vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname
    const body =
      path === '/api/auth/get-session'
        ? { user: { id: 'u', name: 'Tester', email: 'tester@test.dev' }, session: { id: 's', userId: 'u' } }
        : path.endsWith('/fonts')
          ? []
          : {}
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  }),
)
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { registerIntegration, unregisterIntegrations } = await import('../src/integrations')
const { setActionHost, dispatchActionKey } = await import('../src/lib/actions/registry')
const { useStore } = await import('../src/lib/store')
const { setLocale } = await import('../src/lib/i18n')
const { ContextMenu, ContextMenuItem, ContextMenuTrigger } = await import('../src/components/ui/context-menu')
const { PropertySection } = await import('../src/components/ui/property-field')
const { TooltipProvider } = await import('../src/components/ui/tooltip')
const { ElementContextMenu } = await import('../src/components/ElementContextMenu')
const { FrameContextMenu } = await import('../src/components/FrameContextMenu')
const { PagesPanel } = await import('../src/components/PagesPanel')
const { ElementPanel } = await import('../src/components/ElementPanel')
const { Inspector } = await import('../src/components/Inspector')
const { PagePanel } = await import('../src/components/PagePanel')
const { LayersPanel } = await import('../src/components/LayersPanel')
const { CommandPalette } = await import('../src/components/CommandPalette')
const { CanvasPage } = await import('../src/pages/CanvasPage')
const { FrameMarkers } = await import('../src/components/FrameMarkers')
const { IntegrationTabPanel } = await import('../src/components/IntegrationSlots')
const frameBridge = await import('../src/lib/frameBridge')

const page = (body: string) => `<!doctype html>\n<html><head></head><body>${body}</body></html>`

const frame: Frame = {
  id: 'f1',
  canvasId: 'c1',
  name: 'Checkout',
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  html: page('<h1 id="title" data-doop-id="el-title">Pay</h1><p id="note">Later</p>'),
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Designer',
}

const canvas: Canvas = {
  id: 'c1',
  name: 'Design',
  pages: [
    { id: 'p1', name: 'Home' },
    { id: 'p2', name: 'Flows' },
  ],
  frames: [frame],
  createdAt: 0,
  updatedAt: 0,
}

/** A package's component that fails as it renders. */
function Broken(): ReactNode {
  throw new Error('the package has a bug')
}

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  /* an error boundary logs what it caught, as React does */
  vi.spyOn(console, 'error').mockImplementation(() => {})
  useStore.getState().setCanvas(structuredClone(canvas))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  unregisterIntegrations()
  setActionHost(null)
  useStore.getState().setCanvas(null)
  useStore.getState().setLayersTab('layers')
  setLocale('en')
  vi.restoreAllMocks()
})

async function render(node: ReactNode) {
  await act(async () => root.render(<TooltipProvider>{node}</TooltipProvider>))
}

function register(integration: Omit<ClientIntegration, 'name'> & { name?: string }) {
  registerIntegration({ name: integration.id, ...integration } as ClientIntegration)
}

async function rightClick(target: Element) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
  })
}

/** The open menu, top to bottom: each item's text without its chord, a separator as `—`, a
 *  fallback as `!`. */
function menuRows(): string[] {
  const menu = document.querySelector('[role="menu"]')
  if (!menu) throw new Error('no menu is open')
  return [...menu.children].map((child) => {
    if (child.getAttribute('role') === 'separator') return '—'
    if (child.getAttribute('role') === 'alert') return '!'
    const hint = child.querySelector('[data-slot="menu-hint"]')?.textContent ?? ''
    return (child.textContent ?? '').slice(0, hint ? -hint.length : undefined)
  })
}

function menuItem(text: string): HTMLElement {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
    el.textContent?.startsWith(text),
  )
  if (!item) throw new Error(`no menu item ${text}`)
  return item
}

async function choose(item: HTMLElement) {
  await act(async () => {
    item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    item.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    item.click()
  })
}

async function elementMenu(selector = '#title', hit?: { snippet: string; elementId?: string }) {
  await render(
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div data-target>Layer</div>
      </ContextMenuTrigger>
      <ElementContextMenu frame={frame} selector={selector} hit={hit} />
    </ContextMenu>,
  )
  await rightClick(host.querySelector('[data-target]')!)
}

async function frameMenu() {
  await render(
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div data-target>Frame</div>
      </ContextMenuTrigger>
      <FrameContextMenu frame={frame} at={{ current: { x: 0, y: 0 } }} />
    </ContextMenu>,
  )
  await rightClick(host.querySelector('[data-target]')!)
}

async function pageMenu(name = 'Home') {
  await render(<PagesPanel canvasId="c1" />)
  const row = [...host.querySelectorAll('button')].find((button) => button.textContent === name)!
  await rightClick(row)
}

describe('actions', () => {
  it('lists an integration’s action in the palette, under its own id, and runs it', async () => {
    const run = vi.fn()
    register({
      id: 'loc',
      actions: [{ id: 'flip', label: () => 'Flip language', menu: 'object', section: 90, run }],
    })
    setActionHost({ canvasId: 'c1', guest: false } as never)
    await render(<CommandPalette onClose={() => {}} onAsk={null} />)
    const item = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].find(
      (el) => el.textContent === 'Flip language',
    )!
    expect(item.dataset.value).toContain('loc:flip')
    vi.useFakeTimers()
    try {
      await act(async () => item.click())
      act(() => {
        vi.runAllTimers()
      })
    } finally {
      vi.useRealTimers()
    }
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('runs an integration’s action from its chord, and keeps an editing one from readers', () => {
    const run = vi.fn()
    register({
      id: 'loc',
      actions: [
        {
          id: 'flip',
          label: () => 'Flip language',
          menu: 'object',
          section: 90,
          edit: true,
          keys: [{ code: 'KeyJ', mod: true, alt: true, shift: true }],
          run,
        },
      ],
    })
    setActionHost({ canvasId: 'c1', guest: false, presenting: false } as never)
    const press = {
      key: 'J',
      code: 'KeyJ',
      metaKey: true,
      ctrlKey: false,
      altKey: true,
      shiftKey: true,
      repeat: false,
      preventDefault: vi.fn(),
    }
    expect(dispatchActionKey(press, false, true)).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    useStore.getState().setCanvas({ ...structuredClone(canvas), role: 'view' })
    expect(dispatchActionKey(press, false, true)).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('menus', () => {
  function TicketItem({ frame, selector, elementId }: ElementMenuProps) {
    return <ContextMenuItem onSelect={() => linked(frame.id, selector, elementId)}>Link to ticket</ContextMenuItem>
  }
  const linked = vi.fn()

  it('changes nothing in a menu no integration fills', async () => {
    await elementMenu()
    const element = menuRows()
    await act(async () => root.render(null))
    await frameMenu()
    const frames = menuRows()
    await act(async () => root.render(null))
    await pageMenu()
    const pages = menuRows()
    await act(async () => root.render(null))

    register({ id: 'bar-only', topBar: () => <span>Bar</span> })
    await elementMenu()
    expect(menuRows()).toEqual(element)
    await act(async () => root.render(null))
    await frameMenu()
    expect(menuRows()).toEqual(frames)
    await act(async () => root.render(null))
    await pageMenu()
    expect(menuRows()).toEqual(pages)
    expect(pages).not.toContain('—')
  })

  it('puts an element’s items above Delete, with the element’s id', async () => {
    linked.mockClear()
    register({ id: 'plan', elementMenu: TicketItem })
    await elementMenu()
    const rows = menuRows()
    expect(rows.slice(rows.indexOf('Export…'))).toEqual(['Export…', '—', 'Link to ticket', '—', 'Delete element'])
    await choose(menuItem('Link to ticket'))
    expect(linked).toHaveBeenCalledWith('f1', '#title', 'el-title')
  })

  it('names an element a script made, which the saved HTML does not have, by neither a selector nor an id', async () => {
    linked.mockClear()
    register({ id: 'plan', elementMenu: TicketItem })
    /* the runtime's path to it, and the id it wears, in the live document only */
    await elementMenu('body > div:nth-of-type(3)', { snippet: '<div>made</div>', elementId: 'el-made' })
    await choose(menuItem('Link to ticket'))
    expect(linked).toHaveBeenCalledWith('f1', null, undefined)
  })

  it('normalizes empty data-doop-id="" to undefined in elementMenu', async () => {
    linked.mockClear()
    register({ id: 'plan', elementMenu: TicketItem })
    const emptyIdFrame: Frame = { ...frame, html: page('<h1 id="empty" data-doop-id="">Empty</h1>') }
    await render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div data-target>Layer</div>
        </ContextMenuTrigger>
        <ElementContextMenu frame={emptyIdFrame} selector="#empty" hit={{ snippet: '<h1>Empty</h1>', elementId: '' }} />
      </ContextMenu>,
    )
    await rightClick(host.querySelector('[data-target]')!)
    await choose(menuItem('Link to ticket'))
    expect(linked).toHaveBeenCalledWith('f1', '#empty', undefined)
  })

  it('shows the fallback for a menu component that throws, and the rest of the menu works', async () => {
    linked.mockClear()
    register({ id: 'broken', elementMenu: Broken })
    register({ id: 'plan', elementMenu: TicketItem })
    await elementMenu()
    const rows = menuRows()
    expect(rows.slice(rows.indexOf('Export…'))).toEqual(['Export…', '—', '!', 'Link to ticket', '—', 'Delete element'])
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('This couldn’t be shown')
    await choose(menuItem('Link to ticket'))
    expect(linked).toHaveBeenCalledTimes(1)
  })

  it('gives a frame menu the frames it acts on, above Delete', async () => {
    const got = vi.fn()
    register({
      id: 'plan',
      frameMenu: ({ frames }: FrameMenuProps) => (
        <ContextMenuItem onSelect={() => got(frames.map((f) => f.id))}>Ticket for {frames.length}</ContextMenuItem>
      ),
    })
    register({ id: 'broken', frameMenu: Broken })
    await frameMenu()
    const rows = menuRows()
    expect(rows.slice(-6)).toEqual(['Lock', '—', 'Ticket for 1', '!', '—', 'Delete frame'])
    await choose(menuItem('Ticket for 1'))
    expect(got).toHaveBeenCalledWith(['f1'])
  })

  it('gives a page row’s menu its page, above Delete, and to readers too', async () => {
    const got = vi.fn()
    register({
      id: 'loc',
      pageMenu: ({ canvasId, page }: PageMenuProps) => (
        <ContextMenuItem onSelect={() => got(canvasId, page.id)}>Translate {page.name}</ContextMenuItem>
      ),
    })
    register({ id: 'broken', pageMenu: Broken })
    await pageMenu('Flows')
    expect(menuRows()).toEqual([
      'Rename',
      'Duplicate page',
      'Copy link to page',
      '—',
      'Translate Flows',
      '!',
      '—',
      'Delete page',
    ])
    await choose(menuItem('Translate Flows'))
    expect(got).toHaveBeenCalledWith('c1', 'p2')

    await act(async () => root.render(null))
    useStore.getState().setCanvas({ ...structuredClone(canvas), role: 'view' })
    await pageMenu('Flows')
    expect(menuRows()).toEqual(['Copy link to page', '—', 'Translate Flows', '!'])
  })
})

describe('sections', () => {
  const headings = () => [...host.querySelectorAll('section h3')].map((h) => h.textContent)

  it('adds an element’s section to its Design tab, before Export, with the element’s id', async () => {
    register({
      id: 'loc',
      elementSection: ({ frame, selector, elementId }: ElementSectionProps) => (
        <PropertySection title="Translation">
          {frame.id} {selector} {elementId ?? 'no id'}
        </PropertySection>
      ),
    })
    register({ id: 'broken', elementSection: Broken })
    await render(<ElementPanel frame={frame} selector="#title" />)
    const titles = headings()
    expect(titles.slice(-2)).toEqual(['Translation', 'Export'])
    expect(host.textContent).toContain('f1 #title el-title')
    /* the failed package's fallback sits between them, and the panel goes on */
    const translation = [...host.querySelectorAll('section')].find((s) => s.textContent?.startsWith('Translation'))!
    expect(translation.nextElementSibling?.getAttribute('role')).toBe('alert')
    expect(host.querySelector('[aria-label="Close"]')).not.toBeNull()

    /* an element wearing no id is given none, and none is stamped */
    await render(<ElementPanel frame={frame} selector="#note" />)
    expect(host.textContent).toContain('f1 #note no id')
    expect(vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes('/element-id'))).toEqual([])
  })

  it('omits elementSection for live-only elements, resolves SVG child elementId, and normalizes empty data-doop-id', async () => {
    const richFrame: Frame = {
      ...frame,
      html: page(
        '<h1 id="empty" data-doop-id="">Empty</h1><svg id="icon"><path id="vec" data-doop-id="el-vec" /></svg>',
      ),
    }
    const seen: { selector: string; elementId?: string }[] = []
    register({
      id: 'loc',
      elementSection: ({ selector, elementId }: ElementSectionProps) => {
        seen.push({ selector, elementId })
        return (
          <PropertySection title="Translation">
            {selector} {elementId ?? 'no id'}
          </PropertySection>
        )
      },
    })
    /* live-only element not in frame.html: elementSection is omitted */
    await render(<ElementPanel frame={richFrame} selector="body > div:nth-of-type(9)" />)
    expect(headings()).not.toContain('Translation')
    /* SVG descendant in frame.html: elementSection renders with its data-doop-id */
    await render(<ElementPanel frame={richFrame} selector="#vec" />)
    expect(headings()).toContain('Translation')
    expect(host.textContent).toContain('#vec el-vec')
    /* empty data-doop-id="" normalizes to undefined */
    await render(<ElementPanel frame={richFrame} selector="#empty" />)
    expect(host.textContent).toContain('#empty no id')
    expect(seen.at(-1)).toEqual({ selector: '#empty', elementId: undefined })
  })

  it('resets a failed slot ErrorBoundary when its target changes', async () => {
    register({
      id: 'flaky',
      elementSection: ({ selector }: ElementSectionProps) => {
        if (selector === '#title') throw new Error('boom on title')
        return <PropertySection title="Recovered">{selector}</PropertySection>
      },
      frameSection: ({ frame: f }: FrameSectionProps) => {
        if (f.id === 'f1') throw new Error('boom on f1')
        return <PropertySection title="FrameOK">{f.id}</PropertySection>
      },
    })
    await render(<ElementPanel frame={frame} selector="#title" />)
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    await render(<ElementPanel frame={frame} selector="#note" />)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).toContain('#note')

    const frame2: Frame = { ...frame, id: 'f2', name: 'Second' }
    await render(<Inspector frame={frame} />)
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    await render(<Inspector frame={frame2} />)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).toContain('f2')

    const TabPanel = ({ canvasId }: { canvasId: string }) => {
      if (canvasId === 'c1') throw new Error('boom on c1')
      return <div data-tab-ok>{canvasId}</div>
    }
    const tab = { id: 't', label: () => 'T', icon: null, Panel: TabPanel }
    await render(<IntegrationTabPanel tab={tab} canvasId="c1" />)
    expect(host.querySelector('[data-slot="error-fallback"]')).not.toBeNull()
    await render(<IntegrationTabPanel tab={tab} canvasId="c2" />)
    expect(host.querySelector('[data-tab-ok]')?.textContent).toBe('c2')
  })

  it('adds a frame’s section to the Inspector, after Fill', async () => {
    register({
      id: 'plan',
      frameSection: ({ frame }: FrameSectionProps) => <PropertySection title="Ticket">{frame.name}</PropertySection>,
    })
    register({ id: 'broken', frameSection: Broken })
    await render(<Inspector frame={frame} />)
    const titles = headings()
    expect(titles.slice(titles.indexOf('Fill'), titles.indexOf('Fill') + 3)).toEqual(['Fill', 'Ticket', 'Export'])
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
    expect(host.querySelector('input[aria-label="X position"]')).not.toBeNull()
  })

  it('adds a page’s section to the page panel, after Background', async () => {
    register({ id: 'broken', pageSection: Broken })
    register({
      id: 'loc',
      pageSection: ({ canvasId, pageId }: PageSectionProps) => (
        <PropertySection title="Language">
          {canvasId} {pageId}
        </PropertySection>
      ),
    })
    useStore.getState().setPagePanelOpen(true)
    await render(<PagePanel />)
    expect(headings()).toEqual(['Background', 'Language'])
    expect(host.textContent).toContain('c1 p1')
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    expect(host.querySelector('input[aria-label="Background"]')).not.toBeNull()
  })
})

describe('the Layers panel', () => {
  const rowOf = (key: string) => host.querySelector<HTMLElement>(`[data-row-key^="${key}"]`)!

  it('marks frame and layer rows with an integration’s badge, and its failure', async () => {
    useStore.setState({ layersOpen: true })
    register({
      id: 'plan',
      layerBadge: ({ frame, selector, elementId }: LayerBadgeProps) => (
        <span data-badge data-element-id={elementId}>
          {selector ?? frame.name}
        </span>
      ),
    })
    await render(<LayersPanel onAddFrame={() => {}} />)
    await act(async () => rowOf('f1').querySelector<HTMLElement>('[data-icon]')!.click())
    expect(rowOf('f1').querySelector('[data-badge]')?.textContent).toBe('Checkout')
    expect(rowOf('f1').querySelector('[data-badge]')?.hasAttribute('data-element-id')).toBe(false)
    /* each layer row's badge is given that row's selector, and the id its element wears */
    const layers = [...host.querySelectorAll<HTMLElement>('[data-row-key^="f1|"]')]
    expect(layers.map((layer) => layer.querySelector('[data-badge]')?.getAttribute('data-element-id'))).toEqual([
      'el-title',
      null,
    ])
    for (const layer of layers) {
      expect(layer.querySelector('[data-badge]')?.textContent).toBe(layer.dataset.rowKey!.slice('f1|'.length))
    }

    await act(async () => root.render(null))
    register({ id: 'broken', layerBadge: Broken })
    await render(<LayersPanel onAddFrame={() => {}} />)
    expect(rowOf('f1').querySelector('[role="alert"]')).not.toBeNull()
    expect(rowOf('f1').textContent).toContain('Checkout')
  })

  it('makes no badge slot on a layer row while no integration has a badge', async () => {
    await render(<LayersPanel onAddFrame={() => {}} />)
    await act(async () => rowOf('f1').querySelector<HTMLElement>('[data-icon]')!.click())
    const layer = host.querySelector<HTMLElement>('[data-row-key^="f1|"]')!
    const before = layer.innerHTML
    await act(async () => root.render(null))
    register({ id: 'bar-only', topBar: () => <span>Bar</span> })
    await render(<LayersPanel onAddFrame={() => {}} />)
    await act(async () => rowOf('f1').querySelector<HTMLElement>('[data-icon]')!.click())
    expect(host.querySelector<HTMLElement>('[data-row-key^="f1|"]')!.innerHTML).toBe(before)
    expect(host.querySelectorAll('[data-slot="panel-icon-tab"]')).toHaveLength(3)
  })

  it('adds an integration’s tab, which opens its panel; one that throws leaves the tabs working', async () => {
    register({
      id: 'loc',
      layersTab: {
        id: 'strings',
        label: (t) => (t('common.close') === 'Close' ? 'Strings' : 'Textos'),
        icon: <span data-strings-icon />,
        Panel: ({ canvasId }: { canvasId: string }) => <div data-strings>Strings of {canvasId}</div>,
      },
    })
    register({
      id: 'broken',
      layersTab: { id: 'tab', label: 'panels.layersTabTokens', icon: <Broken />, Panel: Broken },
    })
    await render(<LayersPanel onAddFrame={() => {}} />)
    const tabs = [...host.querySelectorAll<HTMLElement>('[data-slot="panel-icon-tab"]')]
    const titles = () =>
      [...host.querySelectorAll<HTMLElement>('[data-slot="panel-icon-tab"]')].map((tab) => tab.getAttribute('title'))
    expect(titles()).toEqual(['Layers', 'Components', 'Tokens', 'Strings', 'Tokens'])
    /* a package's label follows the interface language, as its other text does */
    await act(async () => setLocale('pt-BR'))
    expect(titles().slice(3)).toEqual(['Textos', 'Tokens'])
    /* the broken icon fails alone */
    expect(tabs[4]!.querySelector('[role="alert"]')).not.toBeNull()
    expect(tabs[3]!.querySelector('[data-strings-icon]')).not.toBeNull()

    await act(async () => useStore.getState().setLayersTab('loc:strings'))
    expect(host.querySelector('[data-strings]')?.textContent).toBe('Strings of c1')
    await act(async () => useStore.getState().setLayersTab('broken:tab'))
    await actWaitFor(() => expect(host.querySelector('[data-slot="error-fallback"]')).not.toBeNull())
    await act(async () => useStore.getState().setLayersTab('layers'))
    expect(rowOf('f1').textContent).toContain('Checkout')
  })

  it('names a tab whose label throws after its package, and the panel works', async () => {
    register({
      id: 'unnamed',
      name: 'Unnamed',
      layersTab: {
        id: 'tab',
        label: () => {
          throw new Error('the package has a bug')
        },
        icon: <span />,
        Panel: () => <div data-unnamed-panel />,
      },
    })
    await render(<LayersPanel onAddFrame={() => {}} />)
    const titles = [...host.querySelectorAll<HTMLElement>('[data-slot="panel-icon-tab"]')].map((tab) =>
      tab.getAttribute('title'),
    )
    expect(titles).toEqual(['Layers', 'Components', 'Tokens', 'Unnamed'])
    expect(rowOf('f1').textContent).toContain('Checkout')
    await act(async () => useStore.getState().setLayersTab('unnamed:tab'))
    expect(host.querySelector('[data-unnamed-panel]')).not.toBeNull()
  })

  it('shows the layer tree for a tab no integration on this page has', async () => {
    useStore.getState().setLayersTab('gone:tab')
    await render(<LayersPanel onAddFrame={() => {}} />)
    expect(rowOf('f1').textContent).toContain('Checkout')
    expect(host.querySelector('[data-slot="panel-icon-tab"][data-state="active"]')?.getAttribute('title')).toBe(
      'Layers',
    )
  })
})

describe('the canvas bar', () => {
  it('starts its right-hand group with each integration’s controls, a failed one as the fallback', async () => {
    register({ id: 'plan', topBar: ({ canvasId }: TopBarProps) => <span data-bar>Sync {canvasId}</span> })
    register({ id: 'broken', topBar: Broken })
    await render(<CanvasPage canvasId="c1" />)
    const bar = host.querySelector('[data-bar]')!
    expect(bar.textContent).toBe('Sync c1')
    const group = [...bar.parentElement!.children]
    expect(group.indexOf(bar)).toBe(0)
    expect(group[1]?.getAttribute('role')).toBe('alert')
    expect(group.slice(2).some((el) => el.textContent?.includes('Share'))).toBe(true)
  })
})

describe('FrameMarkers resilience', () => {
  it('isolates non-array useMarkers, filters malformed markers, guards onClick, and recovers on html change', async () => {
    let brokenRender = true
    const onClickBoom = vi.fn(() => {
      throw new Error('click failed')
    })
    register({
      id: 'bad-return',
      useMarkers: (() => null) as unknown as ClientIntegration['useMarkers'],
    })
    register({
      id: 'good',
      useMarkers: () =>
        [
          null,
          { elementId: 123, content: 'bad' },
          {
            elementId: 'title1',
            key: 'k1',
            content: brokenRender ? <Broken /> : 'Recovered',
            onClick: onClickBoom,
          },
          {
            elementId: 'title1',
            key: 'k2',
            content: 'Static',
            onClick: 'not-a-function' as unknown as () => void,
          },
        ] as unknown as ReturnType<NonNullable<ClientIntegration['useMarkers']>>,
    })

    const fakeWin = {} as Window
    const iframeRef = { current: { contentWindow: fakeWin } as HTMLIFrameElement }
    const locateSpy = vi.spyOn(frameBridge, 'askFrameWindow').mockResolvedValue({
      rect: { x: 10, y: 20, width: 100, height: 40 },
    } as never)

    await render(
      <FrameMarkers
        frameId="f1"
        iframe={iframeRef}
        ready
        shown="v1"
        html="<h1 data-doop-id='title1'>A</h1>"
        width={400}
        height={300}
      />,
    )
    await actWaitFor(() => expect(locateSpy).toHaveBeenCalled())
    /* inner ErrorBoundary caught the broken render of 'good' without crashing the host */
    expect(host.querySelector('[data-integration-marker="good"]')).toBeNull()

    /* when placement.html changes, inner ErrorBoundary resets and recovers */
    brokenRender = false
    await render(
      <FrameMarkers
        frameId="f1"
        iframe={iframeRef}
        ready
        shown="v2"
        html="<h1 data-doop-id='title1'>B</h1>"
        width={400}
        height={300}
      />,
    )
    await actWaitFor(() => expect(host.querySelectorAll('[data-integration-marker="good"]')).toHaveLength(2))
    const chips = [...host.querySelectorAll<HTMLElement>('[data-integration-marker="good"]')]
    expect(chips[0]?.tagName).toBe('BUTTON')
    expect(chips[1]?.tagName).toBe('SPAN')
    /* clicking a throwing onClick is guarded and does not crash */
    await act(async () => chips[0]!.click())
    expect(onClickBoom).toHaveBeenCalledOnce()
    locateSpy.mockRestore()
  })
})
