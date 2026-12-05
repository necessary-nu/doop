/**
 * `@doop-design/integration-api`: what an integration package's client.js gets from Doop. The
 * page's import map resolves the name to this entry of the app's build, so everything here is the
 * running editor's own (its canvas, its primitives, its undo history), not a copy. The editor's
 * store is not part of it: a package reads the canvas through the hooks and getters below, which
 * are what the API keeps from one version to the next. The contract, and what it is versioned by,
 * is .context/specs/integration-packages.md.
 */
import { isElementId } from '../../shared/elementId'
import { isAppPage } from '../../shared/integrationPage'
import { api, ApiError } from '../lib/api'
import { composesHeaders } from '../lib/frameCompose'
import { useLocale, type Locale } from '../lib/i18n'
import { elementIdAt } from '../lib/layers'
import { useStore } from '../lib/store'
import { useTheme as useAppTheme, type ResolvedTheme } from '../lib/theme'
import { getFrameHtml } from './canvas'

/* ---- the open canvas: its pages and frames, the selection, the person's rights ---- */

export {
  canEdit,
  frameHtmlReady,
  getCanvasSelection,
  getCurrentPageId,
  getFrame,
  getFrameHtml,
  getFrames,
  getOpenCanvas,
  getPages,
  loadFramePages,
  openLayersTab,
  useCanEdit,
  useCanvasSelection,
  useCurrentPageId,
  useFrame,
  useFrameHtmlReady,
  useFrames,
  useOpenCanvas,
  usePages,
  type CanvasSelection,
  type FrameInfo,
  type OpenCanvas,
  type PickedElement,
} from './canvas'
export type { CanvasPageInfo, Frame } from '../../shared/types'

/* ---- frames and elements ---- */

export { saveFrameHtml } from '../lib/layerEdits'
export { inspectElement, styleElement, type ElementInfo, type StylePatch } from '../lib/frameBridge'
export { recordUpdate } from '../lib/history'
export { measureOverflow, onFrameShown, type ElementOverflow } from '../lib/frameBridge'

/** Save a patch to a frame (`PATCH /api/frames/:id`). It records no undo step: `recordUpdate`
 *  does, as the editor pairs them. */
export const updateFrame = api.updateFrame

export { copyElementLink, elementLink, type LinkTarget } from '../lib/elementLink'

/** The `data-doop-id` of the element `selector` names in frame `frameId`, the stable way anything
 *  outside the frame (a marker, the package's own data) refers to it. `selector` is the frame
 *  runtime's positional path, as `PickedElement.selector` holds it. The id the element wears is
 *  answered at once; else the server stamps one into the frame's HTML (`POST
 *  /api/frames/:id/element-id`, open to anyone who may comment on the canvas), and the stamped frame
 *  reaches this page through the room as any edit does. Asked again, it answers the same id. Throws
 *  an `ApiError` when the server cannot stamp it: the saved frame has no such element (one a script
 *  made), the frame is mid-stream, or the person may not comment. */
export async function ensureElementId(frameId: string, selector: string): Promise<string> {
  const html = getFrameHtml(frameId)
  const worn = html === null ? null : elementIdAt(html, selector)
  if (isElementId(worn)) return worn
  return (await api.ensureElementId(frameId, selector)).elementId
}

/* ---- undo ---- */

export {
  beginIntegrationEdit,
  type CurrentFrameId,
  type IntegrationEdit,
  type RecordIntegrationEdit,
} from '../lib/history'

/* ---- the page: what the person sees and reads ---- */

/** Say something in the canvas page's toast, for 5 seconds or until the next one. It shows on the
 *  canvas page only; on the Integrations page, a `SettingsCard` says it with its `showToast` prop. */
export function showToast(text: string): void {
  useStore.getState().pushNotice(text)
}

/** The interface language in use (`en`, `pt-BR`), re-rendering when the person changes it. A package
 *  carries its own translations and picks one by this. */
export function useLanguage(): Locale {
  return useLocale().locale
}

export { getLocale as getLanguage, type Locale } from '../lib/i18n'

/** The theme the page is drawn in, `light` or `dark` (a `system` preference resolved), re-rendering
 *  when it changes. The design tokens in `client.css` follow it by themselves. */
export function useTheme(): ResolvedTheme {
  return useAppTheme().resolved
}

export type { ResolvedTheme } from '../lib/theme'

/* ---- the package's own routes ---- */

/* the requests below send `composesHeaders()`; a package making one of its own another way (an
   upload showing its progress) sends them too */
export { ApiError, composesHeaders }

/** A request to the package's own routes under `/api/integrations/<id>/` (its `connectRouter`), sent
 *  as the editor sends its own: this browser's session, the `composesHeaders()`, and a JSON
 *  `Content-Type` unless `init` names one or sends a body that is not a string (a `FormData` or a
 *  `Blob` is typed by `fetch` itself; a string is sent as given, so `JSON.stringify` the body).
 *  `path` is relative to the package's root, query included. Answers the parsed JSON body,
 *  undefined when the body is empty; throws an `ApiError` carrying the status and the parsed body
 *  when the answer is not a success, and one carrying the status and `{ error }` when it is not
 *  JSON (the app's page, from a server with no such route). For an answer that is not JSON,
 *  `integrationFetchResponse`. */
export function integrationFetch<T = unknown>(id: string, path: string, init?: RequestInit): Promise<T> {
  return parsed<T>(integrationFetchResponse(id, path, init))
}

/** `integrationFetch` for the package's routes on one canvas, under `/api/canvases/<canvasId>/<id>/`
 *  (its `canvasRouter`). */
export function canvasIntegrationFetch<T = unknown>(
  canvasId: string,
  id: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  return parsed<T>(canvasIntegrationFetchResponse(canvasId, id, path, init))
}

/** `integrationFetch`, answering the `Response` with its body unread, for an answer that is not
 *  JSON: a file to download (its `Content-Disposition`, its `blob()`), a stream. A refusal still
 *  throws the `ApiError`, and so does the app's own page, which a server with no such route can
 *  answer: it is never handed over as the package's answer. */
export async function integrationFetchResponse(id: string, path: string, init?: RequestInit): Promise<Response> {
  return packageResponse(`/api/integrations/${pathSegment(id, 'integration id')}/${relativePath(path)}`, init)
}

/** `canvasIntegrationFetch`, answering the `Response` as `integrationFetchResponse` does. */
export async function canvasIntegrationFetchResponse(
  canvasId: string,
  id: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return packageResponse(
    `/api/canvases/${pathSegment(canvasId, 'canvas id')}/${pathSegment(id, 'integration id')}/${relativePath(path)}`,
    init,
  )
}

function pathSegment(value: string, label: string): string {
  if (!value || value === '.' || value === '..') {
    throw new RangeError(`invalid ${label}: ${JSON.stringify(value)}`)
  }
  return encodeURIComponent(value)
}

function relativePath(path: string): string {
  const stripped = path.replace(/^\/+/, '')
  const url = new URL(stripped, 'http://x/root/')
  if (url.origin !== 'http://x' || !url.pathname.startsWith('/root/')) {
    throw new RangeError(`path leaves the integration root: ${JSON.stringify(path)}`)
  }
  const rel = url.pathname.slice('/root/'.length)
  if (
    rel.split('/').some((segment) => {
      try {
        return decodeURIComponent(segment) === '..'
      } catch {
        return false
      }
    })
  ) {
    throw new RangeError(`path leaves the integration root: ${JSON.stringify(path)}`)
  }
  return rel + url.search
}

async function packageResponse(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  const typedByBody = init.body !== undefined && init.body !== null && typeof init.body !== 'string'
  if (!headers.has('Content-Type') && !typedByBody) headers.set('Content-Type', 'application/json')
  for (const [name, value] of Object.entries(composesHeaders())) headers.set(name, value)
  const res = await fetch(url, { ...init, headers })
  if (!res.ok) throw new ApiError(res.status, await res.text())
  /* a server that has no such route can answer with the app's page and a 200 (its catch-all) */
  if (isHtml(res) && isAppPage(await res.clone().text()))
    throw refusal(res, `${url} answered the app page: the package has no such route on this server`)
  return res
}

async function parsed<T>(response: Promise<Response>): Promise<T> {
  const res = await response
  const text = await res.text()
  if (!text) return undefined as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw refusal(res, `the answer is not JSON (${res.headers.get('Content-Type') ?? 'no Content-Type'})`)
  }
}

const isHtml = (res: Response) => /^text\/html\b/i.test(res.headers.get('Content-Type') ?? '')

/** The `ApiError` for an answer that is not what a package's route answers, with its status and
 *  `{ error }` saying why. */
const refusal = (res: Response, error: string) => new ApiError(res.status, JSON.stringify({ error }))

/* ---- the registry's types ---- */

export type {
  ClientIntegration,
  ElementMarker,
  ElementMenuProps,
  ElementSectionProps,
  FrameCompose,
  FrameMenuProps,
  FrameSectionProps,
  ImportSectionProps,
  IntegrationLayersTab,
  IntegrationText,
  LayerBadgeProps,
  PageMenuProps,
  PageSectionProps,
  SettingsCardProps,
  TopBarProps,
} from '../integrations'
export type { ActionLabel, CanvasAction, MenuId } from '../lib/actions/registry'
export type { Chord } from '../lib/actions/chords'
export type { Translate } from '../lib/i18n'

/* ---- UI primitives, so a package looks native in both themes ---- */

export { Badge } from '../components/ui/badge'
export { Button } from '../components/ui/button'
/* a `SettingsCard` drawn as the Integrations page draws the built-ins' (`IntegrationCard`, with
   `DisconnectButton` calling its `requestDisconnect`), or as a settings pane's section */
export { DisconnectButton, IntegrationCard } from '../integrations/ui'
export { Card, CardBody, CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from '../components/ui/card'
export {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '../components/ui/context-menu'
export {
  DropdownMenu,
  DropdownMenuCaption,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu'
export { ErrorBoundary, ErrorFallback } from '../components/ui/error-boundary'
export { IconButton } from '../components/ui/icon-button'
export { Input } from '../components/ui/input'
export { MenuHint } from '../components/ui/menu'
export { Modal, ModalActions, ModalLede, ModalTitle } from '../components/ui/modal'
export { Note } from '../components/ui/note'
export {
  Panel,
  PanelBody,
  PanelClose,
  PanelDisclosure,
  PanelHeader,
  PanelIconTab,
  PanelSearch,
  PanelTab,
  PanelTabPanel,
  PanelTabs,
  PanelTabsRoot,
} from '../components/ui/panel'
export { PropertyRow, PropertySection } from '../components/ui/property-field'
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select'
export { StatusLabel } from '../components/ui/status-label'
export { Switch } from '../components/ui/switch'
export { Textarea } from '../components/ui/textarea'
export { Tooltip } from '../components/ui/tooltip'
