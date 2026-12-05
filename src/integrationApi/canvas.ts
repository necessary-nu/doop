/* What a package reads of the open canvas. The editor's store is not part of the client API, so its
   shape can change without breaking a package: these reads are what the API keeps. Each is a hook,
   re-rendering when its answer changes and answering the same object while it does not, and a
   getter of the same answer, for code outside React. */

import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isElementId } from '../../shared/elementId'
import { canvasPages, framePageId } from '../../shared/pages'
import type { CanvasPageInfo, ClientCanvas, Frame } from '../../shared/types'
import { elementIdAt } from '../lib/layers'
import { frameHtmlReady as pageOfFrameReady } from '../lib/pages'
import { canEditOpenCanvas, pickedSelectors, useStore, type LayersTab, type State } from '../lib/store'
import { loadFramePages as loadPagesOf } from '../lib/ws'

export interface OpenCanvas {
  id: string
  name: string
}

/** A frame as a package reads it: everything but its HTML, which loads per page
 *  (`frameHtmlReady`, `getFrameHtml`). */
export type FrameInfo = Omit<Frame, 'html'>

export interface PickedElement {
  frameId: string
  /** its place in the frame's saved HTML, the frame runtime's positional path */
  selector: string
  /** its `data-doop-id` in the saved HTML; unset while it wears none, or while the frame's HTML has
   *  not loaded. None is stamped for it (`ensureElementId` does that) */
  elementId?: string
}

/** What is selected on the open canvas. */
export interface CanvasSelection {
  /** the frames selected (standalone shapes included), in the order they were added */
  frameIds: readonly string[]
  /** the element picked inside a frame, the last one added to the pick */
  element: PickedElement | null
  /** every element picked in that frame, `element` last */
  elements: readonly PickedElement[]
}

const NO_PAGES: readonly CanvasPageInfo[] = []
const NO_FRAMES: readonly FrameInfo[] = []
const NOTHING: CanvasSelection = { frameIds: [], element: null, elements: [] }

/** The canvas open in the editor; null on any other page, and while it loads. */
export function getOpenCanvas(): OpenCanvas | null {
  const { canvas } = useStore.getState()
  return canvas ? { id: canvas.id, name: canvas.name } : null
}

/** `getOpenCanvas`, re-rendering when the canvas opens, closes or is renamed. */
export function useOpenCanvas(): OpenCanvas | null {
  const id = useStore((s) => s.canvas?.id)
  const name = useStore((s) => s.canvas?.name)
  return useMemo(() => (id === undefined ? null : { id, name: name ?? '' }), [id, name])
}

/** The open canvas's pages, in order; none with no canvas open. */
export function getPages(): readonly CanvasPageInfo[] {
  const { canvas } = useStore.getState()
  return canvas ? canvasPages(canvas) : NO_PAGES
}

/** `getPages`, re-rendering when a page is added, removed, renamed or moved. */
export function usePages(): readonly CanvasPageInfo[] {
  const id = useStore((s) => s.canvas?.id)
  const pages = useStore((s) => s.canvas?.pages)
  return useMemo(() => (id === undefined ? NO_PAGES : canvasPages({ id, pages })), [id, pages])
}

function currentPageOf(s: Pick<State, 'canvas' | 'activePageId'>): string | null {
  if (!s.canvas) return null
  return s.activePageId ?? canvasPages(s.canvas)[0]?.id ?? null
}

/** The page in view: the one the person opened, else the canvas's first; null with no canvas open. */
export function getCurrentPageId(): string | null {
  return currentPageOf(useStore.getState())
}

/** `getCurrentPageId`, re-rendering when the person opens another page. */
export function useCurrentPageId(): string | null {
  return useStore(currentPageOf)
}

function framesOf(canvas: ClientCanvas | null, pageId: string | undefined): readonly FrameInfo[] {
  if (!canvas) return NO_FRAMES
  return pageId === undefined ? canvas.frames : canvas.frames.filter((frame) => framePageId(canvas, frame) === pageId)
}

/** The open canvas's frames, back to front, on the page `pageId` when it is given, else on every
 *  page. A frame's metadata is here for every page; its HTML only once its page has loaded. */
export function getFrames(pageId?: string): readonly FrameInfo[] {
  return framesOf(useStore.getState().canvas, pageId)
}

/** `getFrames`, re-rendering when one of those frames changes, or one joins or leaves them. */
export function useFrames(pageId?: string): readonly FrameInfo[] {
  return useStore(useShallow((s) => framesOf(s.canvas, pageId)))
}

/** The frame `frameId` of the open canvas; null when it has none. */
export function getFrame(frameId: string): FrameInfo | null {
  return useStore.getState().canvas?.frames.find((frame) => frame.id === frameId) ?? null
}

/** `getFrame`, re-rendering when the frame changes (its HTML included) or goes. */
export function useFrame(frameId: string): FrameInfo | null {
  return useStore((s) => s.canvas?.frames.find((frame) => frame.id === frameId) ?? null)
}

/** Whether the HTML of frame `frameId` is in this browser and current. Frame HTML loads per page: a
 *  canvas opens with its frames' metadata and the HTML of the page in view, and another page's when
 *  it is shown or asked for (`loadFramePages`). A frame the open canvas does not have counts as
 *  ready, as there is nothing to wait for. */
export function frameHtmlReady(frameId: string): boolean {
  return pageOfFrameReady(useStore.getState(), frameId)
}

/** `frameHtmlReady`, re-rendering when the frame's page loads or goes stale. */
export function useFrameHtmlReady(frameId: string): boolean {
  return useStore((s) => pageOfFrameReady(s, frameId))
}

/** The saved HTML of frame `frameId`; null when the open canvas has no such frame, or while its
 *  page's HTML is not here (`loadFramePages` reads it). */
export function getFrameHtml(frameId: string): string | null {
  return frameHtmlOf(useStore.getState(), frameId)
}

/** Read the pages the frames `frameIds` are on, when their HTML is not here yet: resolves once it is
 *  (`frameHtmlReady` answers true for each), and rejects when one of them is deleted meanwhile or
 *  another canvas is opened. Frames the open canvas does not have are passed over. */
export function loadFramePages(frameIds: readonly string[]): Promise<void> {
  return loadPagesOf(frameIds)
}

function selectionOf(
  frameIds: readonly string[],
  picked: State['selectedElement'],
  pickedList: readonly string[],
  html: string | null,
): CanvasSelection {
  if (!frameIds.length && !picked) return NOTHING
  const elements = picked
    ? pickedSelectors({ selectedElement: picked, selectedElements: [...pickedList] }).map((selector): PickedElement => {
        const elementId = html === null ? null : elementIdAt(html, selector)
        return { frameId: picked.frameId, selector, ...(isElementId(elementId) ? { elementId } : {}) }
      })
    : []
  return { frameIds, element: elements.at(-1) ?? null, elements }
}

const pickedHtml = (s: State) => {
  const frameId = s.selectedElement?.frameId
  return frameId ? frameHtmlOf(s, frameId) : null
}

function frameHtmlOf(s: State, frameId: string): string | null {
  const frame = s.canvas?.frames.find((candidate) => candidate.id === frameId)
  return frame && pageOfFrameReady(s, frameId) ? frame.html : null
}

/** What is selected on the open canvas now. */
export function getCanvasSelection(): CanvasSelection {
  const s = useStore.getState()
  return selectionOf(s.selectedIds, s.selectedElement, s.selectedElements, pickedHtml(s))
}

/** `getCanvasSelection`, re-rendering when the selection changes, or the picked frame's HTML does. */
export function useCanvasSelection(): CanvasSelection {
  const frameIds = useStore((s) => s.selectedIds)
  const picked = useStore((s) => s.selectedElement)
  const pickedList = useStore((s) => s.selectedElements)
  const html = useStore(pickedHtml)
  return useMemo(() => selectionOf(frameIds, picked, pickedList, html), [frameIds, picked, pickedList, html])
}

/** Whether the person may change the open canvas: false for view and comment links, and with no
 *  canvas open. A package checks it before it changes the canvas or its own data about it. */
export function canEdit(): boolean {
  const state = useStore.getState()
  return !!state.canvas && canEditOpenCanvas(state)
}

/** `canEdit`, re-rendering when the person's role changes. */
export function useCanEdit(): boolean {
  return useStore((s) => !!s.canvas && canEditOpenCanvas(s))
}

/** Open the Layers panel on the package's tab, `layersTab.id` of the integration `integrationId`. */
export function openLayersTab(integrationId: string, tabId: string): void {
  const store = useStore.getState()
  store.setLayersOpen(true)
  store.setLayersTab(`${integrationId}:${tabId}` as LayersTab)
}
