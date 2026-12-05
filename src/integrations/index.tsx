import type { ComponentType, ReactNode } from 'react'
import type { IntegrationStep } from '../../shared/automations'
import type { CanvasPageInfo, Frame } from '../../shared/types'
import type { CanvasAction } from '../lib/actions/registry'
import type { IntegrationsStatus } from '../lib/api'
import type { PlainMessageKey, Translate } from '../lib/i18n'
import { guarded } from '../lib/integrationGuard'
import { checkedIntegration } from './checked'
import { linearIntegration } from './linear'
import { slackIntegration } from './slack'
import { storybookIntegration } from './storybook'

/**
 * Client extensions, the mirror of `server/extensions.ts`: each integration
 * ships its own card for the Integrations page and (optionally) its section
 * in the canvas import modal. The pages iterate `clientIntegrations()` and
 * never name an integration — removing a built-in from a build is deleting
 * its folder and its line in the list below. Integration packages join the
 * list through `registerIntegration`.
 */

export interface SettingsCardProps {
  status: IntegrationsStatus
  busy: boolean
  setBusy(busy: boolean): void
  setStatus(status: IntegrationsStatus): void
  showToast(message: string): void
  /** open the shared "Disconnect …?" confirm; the page calls `disconnect` */
  requestDisconnect(): void
}

export interface ImportSectionProps {
  canvasId: string
  /** swap the modal to a review view (null returns to this screen) */
  setReview(view: ReactNode | null): void
  /** the import started and runs on as a task — close the modal */
  onImporting(frameCount: number): void
  onClose(): void
  /** return to the source picker */
  onBack(): void
}

/** What an integration's step editor is given. */
export interface AutomationStepEditorProps {
  /** the step as saved: its own fields are what the server's `automationStep.schema` stored */
  step: IntegrationStep
  /** whether the person has connected the integration (false until their status loads) */
  connected: boolean
  /** merge a change into the step's own fields */
  onChange(patch: Record<string, unknown>): void
}

/**
 * An automation step the integration runs, `{ id, type: <integration id>,
 * canvasId, …fields }` (`IntegrationStep`), in the automation editor. The
 * step picker offers it as a tile (the integration's `Tile`, `title`,
 * `blurb`), and picking it adds a step with `create()`'s fields. Its node
 * shows the tile and `title`, a button to connect the integration while it
 * is not, `Editor`, and the step's canvas. Every text is asked for as the
 * editor renders, in the app's language: `t` is the core catalog, for a
 * built-in. The server's `automationStep` checks the step again on save.
 */
export interface ClientAutomationStep {
  /** the tile's and the node's heading: "Post to Slack" */
  title(t: Translate): string
  /** the tile's line: what the step does with the automation's results */
  blurb(t: Translate): string
  /** a new step's own fields; asked each time the step picker shows, so it answers without side
   *  effects */
  create(): Record<string, unknown>
  /** why the step cannot run yet; undefined when it can */
  incomplete?(step: IntegrationStep, t: Translate): string | undefined
  /** the step's own fields, between the node's heading and its canvas */
  Editor: ComponentType<AutomationStepEditorProps>
}

/**
 * A mark an integration draws on an element inside a frame (a linked ticket,
 * the language a text is in). The editor draws it as a small chip, in the
 * frame's chrome rather than its document: centred on the element's top edge
 * at its right-hand corner, the same size at every zoom, beside the markers
 * other packages put on that element (in the order the packages registered).
 * It follows the element as the frame changes, moves or is resized, and is
 * not drawn while the element is not in the frame or its package's markers
 * are switched off in the zoom pill's menu.
 */
export interface ElementMarker {
  /** the element's `data-doop-id` (`ensureElementId` answers it); one that is not shaped like one is not drawn */
  elementId: string
  /** tells this marker from the package's others on the element; their order among them when left out */
  key?: string
  /** what the chip holds: a glyph or a short label */
  content: ReactNode
  /** the chip's tooltip, and its accessible name when it is a button, read in the language in use */
  title?: IntegrationText
  /** makes the chip a button; a press on it does not reach the frame below */
  onClick?: () => void
}

/**
 * What an integration composes into the documents frames show, without writing the frames: the
 * browser's half of the server's `compose` (spec: Frame pipeline). `apply` and `strip` are the
 * same shared code the package bundles into its server.js. Packages compose after the canvas's own
 * part, in the server's order (the built-ins as listed, then the packages by id). A hook that
 * throws, or answers something other than a string, is skipped for that call, the document left
 * as it was, and logged the first time per package and hook.
 */
export interface FrameCompose {
  /** its data for the frame `frameId`, from the package's memory, synchronously and quickly, and
   *  the same object while that data is unchanged; undefined: nothing to compose into the frame */
  frameData(frameId: string): unknown
  /** call `listener` whenever `frameData` may answer differently, for any frame; answers the call
   *  that stops it. The frames on screen are composed again, as a token change restyles them, and
   *  no frame is written */
  subscribe(listener: () => void): () => void
  /** the document with the package's part in: string-level, deterministic and idempotent. It is
   *  handed whole documents only, never a frame still streaming in. It may change text, attributes
   *  and the head, never add, remove or reorder the body's elements: a part that does is left out
   *  of that document, since the editor's element paths are read against the stored source */
  apply(html: string, data: unknown): string
  /** the document without anything `apply` added, idempotent, and a source unchanged: everything
   *  the editor saves of the frame passes it before the store, the undo history or the server see
   *  it. One that finds a person's edit inside what it added (text it swapped in) keeps that edit
   *  itself: before `strip` returns, `frameData` answers data with the edit in (and `subscribe`'s
   *  listeners are called), since the editor then compares the frame's document with the stored one
   *  composed, and shows the stored one where they differ. Its own request then stores the edit
   *  (`beginIntegrationEdit` for its undo step); should that fail, it puts its data back, and the
   *  frame shows what was there before */
  strip(html: string, frameId: string): string
}

/** Text an integration supplies, translated where it shows, so it follows a change of language: a
 *  catalog key (a built-in's), or a function answering the package's own text in the language of
 *  the translator it is given. */
export type IntegrationText = PlainMessageKey | ((t: Translate) => string)

/** An integration's text in the language `t` translates into; `fallback` should the package's
 *  function throw, or answer something other than text, which is logged once per integration and
 *  `field`. */
export function integrationText(
  integrationId: string,
  field: string,
  text: IntegrationText,
  t: Translate,
  fallback: string,
): string {
  return typeof text === 'function' ? guarded(integrationId, field, fallback, () => textOf(text(t))) : t(text)
}

/** The integration's name in the language `t` translates into; its id should its function throw. */
export function integrationName(integration: Pick<ClientIntegration, 'id' | 'name'>, t: Translate): string {
  return integrationText(integration.id, 'name', integration.name, t, integration.id)
}

/** What a package's text function answered, when it is text; it throws for anything else, which
 *  `guarded` logs and reads as the fallback. */
export function textOf(answer: unknown): string {
  if (typeof answer !== 'string') throw new TypeError(`answered ${answer === null ? 'null' : typeof answer}, not text`)
  return answer
}

interface ClientIntegrationBase {
  id: string
  /** what the editor calls it (the Integrations page, the zoom pill's switch for its markers, a
   *  connect button), read in the language in use (`integrationName`) */
  name: IntegrationText
  /** the integration's mark on a paper tile (step chains, list rows) */
  Tile?: ComponentType<{ size?: number; className?: string }>
  /** its row in the import modal's source picker (with `ImportSection`), its words read in the
   *  language in use; `icon` is its `AppIcon` at the list's 32px */
  importSource?: { title: IntegrationText; blurb: IntegrationText; icon: ReactNode }
  /* The connection: a person's account with the integration. One with no account leaves these
     out, and shows nowhere a connection does. */
  /** body copy of the shared disconnect confirm dialog */
  disconnectCopy?: IntegrationText
  isConnected?(status: IntegrationsStatus): boolean
  disconnect?(): Promise<IntegrationsStatus>
  SettingsCard?: ComponentType<SettingsCardProps>
  ImportSection?: ComponentType<ImportSectionProps>
  /** the room of `canvasId` was joined, or joined again after a dropped connection: `data` is
   *  what the server's `initData` answered for this person, undefined when it answered nothing */
  onRoomData?(canvasId: string, data: unknown): void
  /** what the server's `doop.broadcast` sent the room of `canvasId` */
  onRoomMessage?(canvasId: string, payload: unknown): void
  /* The editor's slots. Each component renders inside an error boundary of its own, so one that
     throws shows the error fallback in its place and leaves the rest. The frame and page menus,
     the Layers panel and the bar are there for view and comment links too: a control in them that
     changes the canvas checks `canEdit` first. Only editors get the element menu and
     the properties panels. */
  /** commands after the built-in ones, in the keyboard, ⌘K, the main menu and the macOS menu bar,
   *  each under the id `<integration id>:<its id>`; `edit: true` keeps one from readers */
  actions?: CanvasAction[]
  /** menu items in an element's right-click menu, on the canvas and on its Layers row, above Delete */
  elementMenu?: ComponentType<ElementMenuProps>
  /** menu items in a frame's right-click menu, above Delete */
  frameMenu?: ComponentType<FrameMenuProps>
  /** menu items in a page row's right-click menu, above Delete */
  pageMenu?: ComponentType<PageMenuProps>
  /** a section of the element panel's Design tab, before Export (`PropertySection`) */
  elementSection?: ComponentType<ElementSectionProps>
  /** a section of the frame Inspector, after Fill */
  frameSection?: ComponentType<FrameSectionProps>
  /** a section of the page panel, after Background */
  pageSection?: ComponentType<PageSectionProps>
  /** a small mark at the end of every frame and layer row in the Layers panel: keep it cheap */
  layerBadge?: ComponentType<LayerBadgeProps>
  /** controls at the start of the canvas bar's right-hand group, which phones do not show */
  topBar?: ComponentType<TopBarProps>
  /** a tab of the Layers panel, beside Layers, Components and Tokens */
  layersTab?: IntegrationLayersTab
  /** The markers on the elements of the frame `frameId`. A React hook, called on every render of
   *  every frame on screen, its markers switched off or not: it may use hooks (the store, its own
   *  data's subscription) and should answer quickly. One that throws loses its markers on that
   *  frame until the frame changes; the other packages' stay. */
  useMarkers?(frameId: string): readonly ElementMarker[]
  compose?: FrameCompose
}

/** The element a right-click menu is for. */
export interface ElementMenuProps {
  frame: Frame
  /** the element's place in the frame's saved HTML; null when it is not there (a script made it) */
  selector: string | null
  /** its `data-doop-id`, from the live document or the saved HTML; unset while it wears none, and
   *  for an element the saved HTML does not have (`selector` null), whatever it wears live */
  elementId?: string
}

export interface FrameMenuProps {
  /** what the menu acts on: the right-clicked frame, or every frame of the selection it is in */
  frames: Frame[]
}

export interface PageMenuProps {
  canvasId: string
  page: CanvasPageInfo
}

export interface ElementSectionProps {
  frame: Frame
  /** the element picked, by its place in the frame's saved HTML */
  selector: string
  /** its `data-doop-id` in the saved HTML; unset while it wears none, and none is stamped for it */
  elementId?: string
}

export interface FrameSectionProps {
  frame: Frame
}

export interface PageSectionProps {
  canvasId: string
  /** the page in view */
  pageId: string
}

export interface LayerBadgeProps {
  frame: Frame
  /** the layer the row is, by its place in the frame's saved HTML; null on the frame's own row */
  selector: string | null
  /** its `data-doop-id` in the saved HTML; unset on the frame's own row and while the layer wears
   *  none, and none is stamped for it */
  elementId?: string
}

export interface TopBarProps {
  canvasId: string
}

/** A face of the Layers panel. `Panel` fills the panel under its tabs: it composes `PanelBody`,
 *  which scrolls, and anything it keeps in view beside it. */
export interface IntegrationLayersTab {
  /** the tab's own id: the panel opens it as `<integration id>:<id>` */
  id: string
  /** the tab's name */
  label: IntegrationText
  icon: ReactNode
  Panel: ComponentType<{ canvasId: string }>
}

/** An automation-capable integration must bring its own tile — step chains
 *  and list rows would otherwise have nothing honest to show for it. */
export type ClientIntegration =
  | (ClientIntegrationBase & { automationPull?: undefined; automationStep?: undefined })
  | (ClientIntegrationBase & {
      Tile: ComponentType<{ size?: number; className?: string }>
      automationPull?: {
        /** the add-step tile's line, e.g. "Import what's new in a Figma file." */
        blurb: string
        /** what a pull lands, e.g. "Frames" */
        subtitle: string
        placeholder: string
        /** the source field on the step ('url' for Figma) */
        field: 'url'
      }
      automationStep?: ClientAutomationStep
    })

const BUILT_INS: readonly ClientIntegration[] = [linearIntegration, slackIntegration, storybookIntegration]
const integrations: ClientIntegration[] = [...BUILT_INS]
const notLoaded = new Map<string, string>()
const changeListeners = new Set<() => void>()

/** Call `listener` whenever the registered integrations change; answers the call that stops it.
 *  What was built from them as the page started (the macOS menu bar, src/lib/appMenu.ts) is built
 *  again: the shell starts before the packages' clients have loaded. */
export function onIntegrationsChange(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => changeListeners.delete(listener)
}

function changed(): void {
  for (const listener of [...changeListeners]) listener()
}

/** Every integration the page has: the built-ins, then the packages' clients in the order they
 *  registered. Read it where it is used: the packages register once every module has loaded
 *  (src/main.tsx), so a list taken as a module loads would miss them. */
export function clientIntegrations(): readonly ClientIntegration[] {
  return integrations
}

/** Add an integration package's client, before the app mounts. One whose id the page already has
 *  is refused, logged and noted as not loaded; a part of one that the core could not read (a
 *  command, a chord, a slot that is not a component) is left out and logged (`checkedIntegration`). */
export function registerIntegration(integration: ClientIntegration): void {
  if (integrations.some(({ id }) => id === integration.id)) {
    integrationNotLoaded(integration.id, 'an integration with this id is already registered')
    return
  }
  integrations.push(checkedIntegration(integration))
  changed()
}

/** Drop every registered package's client, leaving the built-ins: for tests, which register
 *  integrations of their own. */
export function unregisterIntegrations(): void {
  if (integrations.splice(BUILT_INS.length).length) changed()
}

/** Whether the person has connected the integration, as its `isConnected` reads `status` (null
 *  while it has not loaded). One with no account has nothing to connect, and one whose check
 *  throws is logged once and reads as not connected, so it cannot break the page that asks. */
export function integrationConnected(integration: ClientIntegration, status: IntegrationsStatus | null): boolean {
  const isConnected = integration.isConnected
  if (!isConnected) return true
  return !!status && guarded(integration.id, 'isConnected', false, () => isConnected.call(integration, status))
}

/* What an integration's automation step says and makes, read as the automation pages render: one
   whose code throws is logged once per hook and falls back, costing that integration its words or
   its tile in the picker rather than the page. */

/** The heading of the integration's step, in `t`'s language: the integration's name should
 *  `title` throw. */
export function automationStepTitle(integration: ClientIntegration, t: Translate): string {
  const step = integration.automationStep
  const name = integrationName(integration, t)
  if (!step) return name
  return guarded(integration.id, 'automationStep.title', name, () => textOf(step.title(t)))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** The step picker's line for the integration's step: none should `blurb` throw or answer no text. */
export function automationStepBlurb(integration: ClientIntegration, t: Translate): string {
  const step = integration.automationStep
  return step ? guarded(integration.id, 'automationStep.blurb', '', () => textOf(step.blurb(t))) : ''
}

/** A new step's own fields; undefined should `create` throw or answer something other than a plain
 *  object, and the picker leaves the step out. */
export function newAutomationStepFields(integration: ClientIntegration): Record<string, unknown> | undefined {
  const step = integration.automationStep
  if (!step) return undefined
  return guarded(integration.id, 'automationStep.create', undefined, () => {
    const raw: unknown = step.create()
    if (!isPlainObject(raw)) {
      throw new TypeError(
        `answered ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}, not a plain object`,
      )
    }
    const { id: _id, type: _type, canvasId: _canvasId, ...fields } = raw
    return fields
  })
}

/** Why a saved step of the integration cannot run yet; undefined when it can, and should
 *  `incomplete` throw or answer something other than text: the server checks every step again as it
 *  is saved. */
export function automationStepIncomplete(
  integration: ClientIntegration,
  saved: IntegrationStep,
  t: Translate,
): string | undefined {
  const step = integration.automationStep
  return (
    step &&
    guarded(integration.id, 'automationStep.incomplete', undefined, () => {
      const answer: unknown = step.incomplete?.(saved, t)
      return answer === undefined ? undefined : textOf(answer)
    })
  )
}

/** Note that a package's client did not load in this browser, and why, and log it. */
export function integrationNotLoaded(id: string, reason: string): void {
  notLoaded.set(id, reason)
  console.error(`[integrations] ${id} did not load in this browser: ${reason}`)
}

/** The packages whose client did not load in this browser, by id, with why: what the Integrations page says. */
export function integrationsNotLoaded(): ReadonlyMap<string, string> {
  return notLoaded
}
