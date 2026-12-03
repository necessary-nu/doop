import type { ComponentProps, ComponentType, ReactNode } from 'react'
import { clientIntegrations, integrationText, type ClientIntegration, type IntegrationLayersTab } from '../integrations'
import { useT, type Translate } from '../lib/i18n'
import type { LayersTab } from '../lib/store'
import { ContextMenuSeparator } from './ui/context-menu'
import { ErrorBoundary, ErrorFallback } from './ui/error-boundary'
import { AlertIcon } from './ui/icons'

/* Where the editor renders what integration packages bring (the slots of `ClientIntegration`). A
   package is code Doop does not ship, so each of its components gets an error boundary of its
   own: one that throws shows a fallback in its place, and the menu or panel around it, the other
   packages included, keeps working. With no package filling a slot, a host renders nothing more. */

type ComponentSlot =
  'elementMenu' | 'frameMenu' | 'pageMenu' | 'elementSection' | 'frameSection' | 'pageSection' | 'layerBadge' | 'topBar'

type MenuSlot = Extract<ComponentSlot, `${string}Menu`>

type SlotProps<S extends ComponentSlot> = ComponentProps<NonNullable<ClientIntegration[S]>>

type Fallback = (retry: () => void) => ReactNode

export function fillsSlot(slot: ComponentSlot): boolean {
  return clientIntegrations().some((integration) => !!integration[slot])
}

/** Each integration's component for the slot, in the order they registered. `P` is the slot's
 *  props, which the exported hosts below tie to the slot. */
function IntegrationSlot<P extends object>({
  slot,
  props,
  fallback,
}: {
  slot: ComponentSlot
  props: P
  fallback: Fallback
}) {
  return clientIntegrations().map((integration) => {
    const Component = integration[slot] as ComponentType<P> | undefined
    return (
      Component && (
        <ErrorBoundary key={integration.id} fallback={fallback}>
          <Component {...props} />
        </ErrorBoundary>
      )
    )
  })
}

/** The integrations' items in a right-click menu, as one group after a separator. The separator
 *  hides itself when nothing follows it but another separator or the menu's end: every package
 *  there left this target out. */
export function IntegrationMenuItems<S extends MenuSlot>({ slot, props }: { slot: S; props: SlotProps<S> }) {
  if (!fillsSlot(slot)) return null
  return (
    <>
      <ContextMenuSeparator className="last:hidden [&:has(+[role=separator])]:hidden" />
      <IntegrationSlot
        slot={slot}
        props={props}
        fallback={(retry) => <ErrorFallback retry={retry} className="my-1" />}
      />
    </>
  )
}

export function IntegrationSections<S extends 'elementSection' | 'frameSection' | 'pageSection'>({
  slot,
  props,
}: {
  slot: S
  props: SlotProps<S>
}) {
  return (
    <IntegrationSlot
      slot={slot}
      props={props}
      fallback={(retry) => <ErrorFallback retry={retry} className="m-2.5" />}
    />
  )
}

/** The integrations' marks at the end of a Layers row: a failed one is a failure mark alone, the
 *  row having no room for a line and Retry. */
export function IntegrationBadges(props: SlotProps<'layerBadge'>) {
  return <IntegrationSlot slot="layerBadge" props={props} fallback={() => <FailedMark />} />
}

export function IntegrationBarItems(props: SlotProps<'topBar'>) {
  return <IntegrationSlot slot="topBar" props={props} fallback={(retry) => <ErrorFallback retry={retry} />} />
}

/** What a package's mark or icon shows when it failed to render. */
function FailedMark() {
  const t = useT()
  return (
    <span role="alert" title={t('ui.errorTitle')} className="inline-flex text-accent-ink">
      <AlertIcon size="rail" aria-label={t('ui.errorTitle')} />
    </span>
  )
}

/** The integrations' tabs of the Layers panel, each under its id there, `<integration id>:<tab id>`,
 *  and named in `t`'s language: by its integration's name should the package's label throw. */
export function integrationLayersTabs(): {
  value: LayersTab
  tab: IntegrationLayersTab
  label(t: Translate): string
}[] {
  return clientIntegrations().flatMap(({ id, name, layersTab }) =>
    layersTab
      ? [
          {
            value: `${id}:${layersTab.id}` as const,
            tab: layersTab,
            label: (t: Translate) => integrationText(id, 'layersTab.label', layersTab.label, t, name),
          },
        ]
      : [],
  )
}

/** An icon an integration supplies (a Layers tab's, an import source's), a failure mark should it throw. */
export function IntegrationIcon({ icon }: { icon: ReactNode }) {
  return <ErrorBoundary fallback={() => <FailedMark />}>{icon}</ErrorBoundary>
}

/** An integration tab's face, under the panel's tabs. */
export function IntegrationTabPanel({ tab, canvasId }: { tab: IntegrationLayersTab; canvasId: string }) {
  return (
    <ErrorBoundary fallback={(retry) => <ErrorFallback retry={retry} className="m-2.5" />}>
      <tab.Panel canvasId={canvasId} />
    </ErrorBoundary>
  )
}
