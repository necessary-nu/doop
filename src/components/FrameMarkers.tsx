import { memo, useEffect, useState, type RefObject } from 'react'
import { elementIdSelector, isElementId } from '../../shared/elementId'
import type { Rect } from '../frame-runtime/types'
import { clientIntegrations, integrationText, type ElementMarker } from '../integrations'
import { askFrameWindow } from '../lib/frameBridge'
import { useT } from '../lib/i18n'
import { guarded } from '../lib/integrationGuard'
import { useStore } from '../lib/store'
import { cn } from '../lib/utils'
import { markersShown } from '../lib/viewOptions'
import { ErrorBoundary } from './ui/error-boundary'
import { Pressable } from './ui/pressable'

/* The integration packages' element markers on one frame (`useMarkers` on a
   ClientIntegration), drawn in the frame's chrome in design px, placed by the
   frame runtime's `doop:locate` the way comment pins are. */

type MarkerHook = (frameId: string) => readonly ElementMarker[]

/** A package that draws markers, and its hook. */
interface MarkerSource {
  id: string
  useMarkers: MarkerHook
}

/** One package's markers on the frame. */
interface Gathered {
  id: string
  markers: readonly ElementMarker[]
}

/** What decides where the frame's elements are: a change to any of these locates them again. */
interface Placement {
  frameId: string
  /** the frame's iframe, whose runtime answers `doop:locate` */
  iframe: RefObject<HTMLIFrameElement | null>
  /** whether that runtime is listening */
  ready: boolean
  /** the document the runtime last acknowledged, the HTML on its way to it, and the frame's size */
  shown: unknown
  html: string
  width: number
  height: number
}

export const FrameMarkers = memo(function FrameMarkers(placement: Placement) {
  const sources = clientIntegrations().flatMap(({ id, useMarkers }) => (useMarkers ? [{ id, useMarkers }] : []))
  return <MarkerChain sources={sources} gathered={[]} placement={placement} />
})

interface ChainProps {
  sources: readonly MarkerSource[]
  gathered: readonly Gathered[]
  placement: Placement
}

/* Each package's hook is called by a component of its own, the next one down
   the chain, so it keeps its place in the tree, and a hook that throws is
   caught by its own boundary. That boundary's fallback is the rest of the
   chain without the package, so the others' markers stay. A new version of
   the frame tries the package again. The chain is the same on every render
   (the packages registered before the app mounted, hidden ones included,
   whose markers the end leaves out), so nothing below it mounts again when a
   package's markers are switched. What every hook answered reaches the end of
   the chain, which draws the markers of one element side by side. */
function MarkerChain({ sources, gathered, placement }: ChainProps) {
  const [source, ...rest] = sources
  if (!source) return <MarkerLayer gathered={gathered} placement={placement} />
  return (
    <ErrorBoundary
      key={source.id}
      resetKey={placement.html}
      fallback={() => <MarkerChain sources={rest} gathered={gathered} placement={placement} />}
    >
      <MarkerLink source={source} rest={rest} gathered={gathered} placement={placement} />
    </ErrorBoundary>
  )
}

function MarkerLink({
  source,
  rest,
  gathered,
  placement,
}: Omit<ChainProps, 'sources'> & { source: MarkerSource; rest: readonly MarkerSource[] }) {
  const raw: unknown = source.useMarkers(placement.frameId)
  if (!Array.isArray(raw)) {
    throw new TypeError(`${source.id} useMarkers answered ${raw === null ? 'null' : typeof raw}, not an array`)
  }
  const markers = raw.filter(
    (marker): marker is ElementMarker =>
      typeof marker === 'object' &&
      marker !== null &&
      typeof (marker as { elementId?: unknown }).elementId === 'string',
  )
  return <MarkerChain sources={rest} gathered={[...gathered, { id: source.id, markers }]} placement={placement} />
}

/** The markers by element, in the order the packages registered. */
function byElement(gathered: readonly Gathered[]): Map<string, Gathered[]> {
  const elements = new Map<string, Gathered[]>()
  for (const { id, markers } of gathered) {
    for (const marker of markers) {
      if (!isElementId(marker.elementId)) continue
      const groups = elements.get(marker.elementId) ?? []
      const own = groups.find((group) => group.id === id)
      if (own) own.markers = [...own.markers, marker]
      else groups.push({ id, markers: [marker] })
      elements.set(marker.elementId, groups)
    }
  }
  return elements
}

function MarkerLayer({ gathered, placement }: { gathered: readonly Gathered[]; placement: Placement }) {
  const { iframe, ready, shown, html, width, height } = placement
  const viewOptions = useStore((s) => s.viewOptions)
  const elements = byElement(gathered.filter(({ id }) => markersShown(viewOptions, id)))
  /* each element's box in design px; null for one the frame does not have */
  const [rects, setRects] = useState<Record<string, Rect | null>>({})
  const elementIds = [...elements.keys()].join(' ')
  useEffect(() => {
    const win = iframe.current?.contentWindow
    if (!ready || !win || !elementIds) return
    /* a reply to a superseded pass would put an element back where it was */
    let current = true
    for (const elementId of elementIds.split(' ')) {
      void askFrameWindow(win, 'doop:locate', { selector: elementIdSelector(elementId) }).then((reply) => {
        if (current && reply) setRects((was) => ({ ...was, [elementId]: reply.rect }))
      })
    }
    return () => {
      current = false
    }
  }, [iframe, ready, shown, html, width, height, elementIds])

  return (
    <div data-integration-markers="" className="pointer-events-none absolute inset-0 z-[4]">
      {[...elements].map(([elementId, groups]) => {
        const rect = rects[elementId]
        if (!rect) return null
        return (
          <div
            key={elementId}
            data-marker-element={elementId}
            className="absolute flex items-center gap-1"
            /* the row's right end sits on the element's top-right corner, at one size at every zoom */
            style={{
              left: rect.x + rect.width,
              top: rect.y,
              transform: 'translate(-100%, -50%) scale(calc(1 / var(--zoom, 1)))',
              transformOrigin: 'right center',
            }}
          >
            {groups.map(({ id, markers }) => (
              <ErrorBoundary key={id} resetKey={placement.html} fallback={() => null}>
                {markers.map((marker, index) => (
                  <Marker key={typeof marker.key === 'string' ? marker.key : index} integration={id} marker={marker} />
                ))}
              </ErrorBoundary>
            ))}
          </div>
        )
      })}
    </div>
  )
}

const CHIP =
  'pointer-events-auto inline-flex h-5 min-w-5 shrink-0 items-center justify-center gap-1 rounded-pill bg-surface px-1.5 text-caption text-ink shadow-ring'

const stop = (event: { stopPropagation(): void }) => event.stopPropagation()

function Marker({
  integration,
  marker: { content, onClick, ...marker },
}: {
  integration: string
  marker: ElementMarker
}) {
  const t = useT()
  const title =
    marker.title === undefined ? undefined : integrationText(integration, 'marker title', marker.title, t, '')
  if (typeof onClick !== 'function')
    return (
      <span data-integration-marker={integration} title={title} className={CHIP}>
        {content}
      </span>
    )
  return (
    <Pressable
      layout="inline"
      focus="ring"
      data-integration-marker={integration}
      title={title}
      aria-label={title}
      className={cn(CHIP, 'hover:shadow-ring-hover')}
      onPointerDown={stop}
      onDoubleClick={stop}
      onClick={(event) => {
        event.stopPropagation()
        guarded(integration, 'marker.onClick', undefined, onClick)
      }}
    >
      {content}
    </Pressable>
  )
}
