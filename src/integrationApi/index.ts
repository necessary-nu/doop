/**
 * `@doop-design/integration-api`: what an integration package's client.js gets from Doop. The
 * page's import map resolves the name to this entry of the app's build, so everything here is the
 * running editor's own (its store, its primitives, its undo history), not a copy. The contract,
 * and what it is versioned by, is .context/specs/integration-packages.md.
 */
import { isElementId } from '../../shared/elementId'
import { COMPOSES_HEADER } from '../../shared/frameCompose'
import { api, ApiError } from '../lib/api'
import { useLocale, type Locale } from '../lib/i18n'
import { elementIdAt } from '../lib/layers'
import { frameHtmlReady } from '../lib/pages'
import { useStore } from '../lib/store'
import { useTheme as useAppTheme, type ResolvedTheme } from '../lib/theme'

/* ---- the store: the open canvas, its pages and frames, the selection ---- */

export { useStore, canEditOpenCanvas, type State as StoreState } from '../lib/store'
export { canvasPages, pageFrames } from '../../shared/pages'
export type { CanvasPageInfo, ClientCanvas, Frame } from '../../shared/types'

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
 *  runtime's positional path, as `selectedElement.selector` holds it. The id the element wears is
 *  answered at once; else the server stamps one into the frame's HTML (`POST
 *  /api/frames/:id/element-id`, open to anyone who may comment on the canvas), and the stamped frame
 *  reaches this page through the room as any edit does. Asked again, it answers the same id. Throws
 *  an `ApiError` when the server cannot stamp it: the saved frame has no such element (one a script
 *  made), the frame is mid-stream, or the person may not comment. */
export async function ensureElementId(frameId: string, selector: string): Promise<string> {
  const state = useStore.getState()
  const frame = state.canvas?.frames.find((candidate) => candidate.id === frameId)
  const worn = frame && frameHtmlReady(state, frameId) ? elementIdAt(frame.html, selector) : null
  if (isElementId(worn)) return worn
  return (await api.ensureElementId(frameId, selector)).elementId
}

/* ---- undo ---- */

export { recordIntegration, type IntegrationEdit } from '../lib/history'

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

/* the requests below send `COMPOSES_HEADER`; a package making one of its own another way (an
   upload showing its progress) sends it too */
export { ApiError, COMPOSES_HEADER }

/** A request to the package's own routes under `/api/integrations/<id>/` (its `connectRouter`), sent
 *  as the editor sends its own: this browser's session, the `COMPOSES_HEADER`, and a JSON
 *  `Content-Type` unless `init` names one or sends a body that is not a string (a `FormData` or a
 *  `Blob` is typed by `fetch` itself; a string is sent as given, so `JSON.stringify` the body).
 *  `path` is relative to the package's root, query included. Answers the parsed JSON body,
 *  undefined when the body is empty; throws an `ApiError` carrying the status and the parsed body
 *  when the answer is not a success. For an answer that is not JSON, `integrationFetchResponse`. */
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
 *  throws the `ApiError`. */
export function integrationFetchResponse(id: string, path: string, init?: RequestInit): Promise<Response> {
  return packageResponse(`/api/integrations/${encodeURIComponent(id)}/${relative(path)}`, init)
}

/** `canvasIntegrationFetch`, answering the `Response` as `integrationFetchResponse` does. */
export function canvasIntegrationFetchResponse(
  canvasId: string,
  id: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return packageResponse(
    `/api/canvases/${encodeURIComponent(canvasId)}/${encodeURIComponent(id)}/${relative(path)}`,
    init,
  )
}

const relative = (path: string) => path.replace(/^\/+/, '')

async function packageResponse(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  const typedByBody = init.body !== undefined && init.body !== null && typeof init.body !== 'string'
  if (!headers.has('Content-Type') && !typedByBody) headers.set('Content-Type', 'application/json')
  headers.set(COMPOSES_HEADER, '1')
  const res = await fetch(url, { ...init, headers })
  if (!res.ok) throw new ApiError(res.status, await res.text())
  return res
}

async function parsed<T>(response: Promise<Response>): Promise<T> {
  const text = await (await response).text()
  return (text ? JSON.parse(text) : undefined) as T
}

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
export { Switch } from '../components/ui/switch'
export { Textarea } from '../components/ui/textarea'
export { Tooltip } from '../components/ui/tooltip'
