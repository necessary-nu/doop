import type { ElementCopyClaim, ElementCopyEntry } from '../../shared/frameCopy'
import { stackOf, type StackWrite } from '../../shared/frameStack'
import { applyPageChanges, canvasPages, samePages } from '../../shared/pages'
import { pageBackground } from '../../shared/pageBackground'
import type { ClientCanvas, CanvasGuide, CanvasPageInfo, Frame } from '../../shared/types'
import { api } from './api'
import { requestFrame, settleFrames } from './frameBridge'
import { clearElementId, elementIdAt, elementIdsIn, elementName, setElementName } from './layers'
import { elementIdSelector } from '../../shared/elementId'
import { useStore } from './store'
import { frameHtmlReady } from './pages'
import { loadFramePages } from './ws'
import { savedByOthersSince } from './theirSaves'
import { posthog } from './posthog'
import { t } from './i18n'

/** Local undo/redo for this client's own frame edits. Undo re-issues the
 *  inverse through the normal API, so every collaborator sees it live —
 *  remote actors' work is never undone from here. */

type Patch = Partial<
  Pick<Frame, 'name' | 'pageId' | 'html' | 'x' | 'y' | 'width' | 'height' | 'hidden' | 'locked' | 'z' | 'rotation'>
>
type Snapshot = Pick<
  Frame,
  'canvasId' | 'pageId' | 'name' | 'html' | 'x' | 'y' | 'width' | 'height' | 'hidden' | 'locked' | 'z' | 'rotation'
>

type MovedElementRef = {
  fromFrameId: string
  toFrameId: string
  fromElementId: string
  toElementId: string
}

type Entry =
  | {
      type: 'pages'
      canvasId: string
      before: CanvasPageInfo[]
      after: CanvasPageInfo[]
      activeBefore: string | null
      activeAfter: string | null
      /* guides of the pages this change removes in either direction: a page
         takes its guides with it, so undo/redo puts them back with it */
      guides?: CanvasGuide[]
    }
  /* `version`: the frame's `updatedAt` as this history last saved it, what a
     guarded transfer checks before writing over the frame again */
  | { type: 'update'; frameId: string; before: Patch; after: Patch; at: number; discrete?: boolean; version?: number }
  /* a layer's caption: `elementId` is the `data-doop-id` the rename stamped,
     what undo and redo find the element by once a sibling moves it */
  | {
      type: 'layer-name'
      frameId: string
      selector: string
      elementId?: string
      before: string | null
      after: string | null
    }
  | { type: 'create'; frameId: string; snapshot: Snapshot; version?: number }
  /* frames restacked together (the Layers panel renumbering a page): saved
     as one request, so undo and redo change the order whole or not at all */
  | { type: 'stack'; canvasId: string; before: StackWrite[]; after: StackWrite[] }
  /* a ruler guide added (before null), moved, or removed (after null) */
  | { type: 'guide'; canvasId: string; before: CanvasGuide | null; after: CanvasGuide | null }
  /* a page's canvas colour set (after), changed or cleared (after null) */
  | { type: 'page-background'; canvasId: string; pageId: string; before: string | null; after: string | null }
  | { type: 'delete'; frameId: string; snapshot: Snapshot; version?: number }
  /* Destination first, then source removal; reverse that order on undo so
     a failed request can never remove the only copy of a drawing. */
  /* `guarded`: undo and redo refuse once a frame they would overwrite or
     delete was saved by someone else since this history last wrote it */
  | { type: 'transfer'; canvasId: string; entries: Entry[]; guarded?: boolean; moves?: MovedElementRef[] }
  /* one multi-frame action (a group move, a group delete): undone and
     redone as a unit. An `ordered` group's members depend on each other (a
     page and the frames on it), so they run one after another: forward on
     redo, backwards on undo. */
  | { type: 'group'; entries: Entry[]; ordered?: boolean }
  /* a write to an integration package's own data, which the package puts back itself; `at`:
     when it was recorded or last extended (`IntegrationEdit.coalesce`) */
  | { type: 'integration'; canvasId: string; edit: IntegrationEdit; at: number }

/** A frame's id as it is now. Undoing a frame's deletion brings the frame back under a new id, so
 *  a step recorded before names the old one: undo and redo are handed this to find the frame by
 *  the id the step knew it by (an id nothing renamed answers itself). */
export type CurrentFrameId = (frameId: string) => string

/** A change an integration package made to its own data (a layer linked to a ticket, a page
 *  switched to another language), as a step of the canvas's undo history. */
export interface IntegrationEdit {
  /** what the change did, in the language in use ("Link to ENG-42"): named when its undo or redo fails */
  label?: string
  /** put the package's data back as it was before the change; awaited, so the next step waits for
   *  it. A frame the change was about is found by `current(frameId)`: it may have come back under a
   *  new id since */
  undo(current: CurrentFrameId): void | Promise<unknown>
  /** make the change again, finding its frames by `current` as `undo` does */
  redo(current: CurrentFrameId): void | Promise<unknown>
  /** Makes a run of changes one step, as the editor makes one of a typing run: a change recorded
   *  with the same `integration` (the package's id) and `key` (the package's name for what is
   *  changing, a text being typed) as the step before extends that step instead of making one,
   *  when it comes within the editor's typing window of that step's last change (1.5 s) and
   *  nothing else was recorded, undone or redone since. The step then undoes with its first
   *  change's `undo`, back to before the run, redoes with this change's `redo`, on to the last
   *  state, and is named by this change's `label` when it has one. */
  coalesce?: { integration: string; key: string }
}

const MAX = 100
/* consecutive edits to the same fields land as one entry within this window
   (the Inspector autosaves every 700ms while typing) */
const COALESCE_MS = 1500
/* bound a package's undo/redo promise so a hung package never bricks history */
const INTEGRATION_HISTORY_MS = 10_000

let undoStack: Entry[] = []
let redoStack: Entry[] = []
/* the history epoch currently settling or stepping, and the epoch actively applying a popped step */
let busyEpoch: number | null = null
let steppingEpoch: number | null = null
/* how many integration steps' undo or redo are running per history epoch: a package change begun
   meanwhile in that epoch is that step's own (its undo writing through the package's usual path),
   and no step of its own */
const applyingIntegration = new Map<number, number>()
/* package changes that landed while a step was being undone or redone, filed once it is done */
let filedAfterStep: (() => void)[] = []
/* the frames this history brought back under a new id (undoing their deletion), old id to new */
const renamedFrames = new Map<string, string>()
/* the integration step a package's next change of the same run may extend: the newest step,
   until anything else is recorded, undone or redone */
let extendable: Extract<Entry, { type: 'integration' }> | null = null
/* saves still in flight from a drag: undo/redo wait for them so the inverse
   write never lands before (and gets overwritten by) the original */
let inflight: Promise<unknown> = Promise.resolve()

export function trackSave(p: Promise<unknown>) {
  inflight = inflight.then(() => p.catch(() => undefined))
}

/* bumped by every clearHistory, so a save that finishes later can tell the
   history it was made under is gone (another canvas, or a fresh visit) */
let epoch = 0

export function historyEpoch() {
  return epoch
}

export function clearHistory() {
  undoStack = []
  redoStack = []
  busyEpoch = null
  steppingEpoch = null
  extendable = null
  filedAfterStep = []
  renamedFrames.clear()
  epoch++
}

/* the id a frame has now, following each time this history brought it back under a new one */
function currentFrameId(frameId: string): string {
  let id = frameId
  for (let hops = 0; renamedFrames.has(id) && hops <= renamedFrames.size; hops++) id = renamedFrames.get(id)!
  return id
}

function push(entry: Entry) {
  extendable = null
  undoStack.push(entry)
  if (undoStack.length > MAX) undoStack.shift()
  redoStack = []
}

function snapshot(f: Frame): Snapshot {
  return {
    canvasId: f.canvasId,
    pageId: f.pageId,
    name: f.name,
    html: f.html,
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    /* a hidden or locked frame comes back as it was when its deletion is undone */
    hidden: f.hidden,
    locked: f.locked,
    rotation: f.rotation,
    /* and back to its place in the stack */
    z: stackOf(f),
  }
}

type UpdateEntry = Extract<Entry, { type: 'update' }>

function updateEntry(frameId: string, before: Patch, after: Patch): UpdateEntry | null {
  const keys = (Object.keys(after) as (keyof Patch)[]).filter((k) => before[k] !== after[k])
  if (!keys.length) return null
  const b: Patch = {}
  const a: Patch = {}
  for (const k of keys) {
    b[k] = before[k] as never
    a[k] = after[k] as never
  }
  return { type: 'update', frameId, before: b, after: a, at: Date.now() }
}

export function recordUpdate(frameId: string, before: Patch, after: Patch, discrete = false) {
  const entry = updateEntry(frameId, before, after)
  if (!entry) return
  entry.discrete = discrete
  const keys = Object.keys(entry.after) as (keyof Patch)[]
  const top = undoStack[undoStack.length - 1]
  if (
    top?.type === 'update' &&
    !discrete &&
    !top.discrete &&
    top.frameId === frameId &&
    Date.now() - top.at < COALESCE_MS &&
    keys.every((k) => k in top.after)
  ) {
    /* merge a burst of saves: keep the oldest before, the newest after */
    top.after = { ...top.after, ...entry.after }
    top.at = Date.now()
    redoStack = []
    return top
  }
  push(entry)
  return entry
}

export function recordLayerName(
  frameId: string,
  selector: string,
  before: string | null,
  after: string,
  elementId?: string,
): HistoryEntry {
  const entry: Entry = { type: 'layer-name', frameId, selector, before, after, ...(elementId ? { elementId } : {}) }
  push(entry)
  return entry
}

/** A name is metadata, not an HTML snapshot. Undo and rollback must update
 *  the live attribute even while the frame is being text-edited.
 *  `stamp` is the `data-doop-id` the first rename gives the element it
 *  reaches by position; undo and redo pass the id's own selector and no
 *  stamp, so a layer whose id is gone is refused, never a neighbour renamed. */
export async function saveLayerName(frameId: string, selector: string, name: string | null, stamp?: string) {
  const store = useStore.getState()
  const frame = store.canvas?.frames.find((f) => f.id === frameId)
  if (!frame) throw new Error('Frame removed')
  const before = elementName(frame.html, selector)
  const stamping = !!stamp && elementIdAt(frame.html, selector) === null
  const html = setElementName(frame.html, selector, name, stamp)
  if (html === null) throw new Error('Layer removed')
  const started = epoch
  store.patchFrameLocal(frameId, { html })
  const mirrored = requestFrame(frameId, 'doop:rename', { selector, name, ...(stamping ? { elementId: stamp } : {}) })
  try {
    await api.updateFrame(frameId, { html })
    await mirrored
  } catch (err) {
    const s = useStore.getState()
    const current = s.canvas?.frames.find((f) => f.id === frameId)
    if (
      s.canvas?.id === frame.canvasId &&
      epoch === started &&
      current &&
      elementName(current.html, selector) === name
    ) {
      /* a stamp this write made goes with it, in the saved and the live document */
      const named = setElementName(current.html, selector, before)
      const rollback = named !== null && stamping ? clearElementId(named, selector) : named
      if (rollback !== null) {
        s.patchFrameLocal(frameId, { html: rollback })
        await requestFrame(frameId, 'doop:rename', { selector, name: before, ...(stamping ? { elementId: null } : {}) })
      }
    }
    throw err
  }
}

/** Frames restacked together: one undo step, saved as one request. */
export function recordStack(canvasId: string, before: StackWrite[], after: StackWrite[]) {
  if (after.length) push({ type: 'stack', canvasId, before, after })
}

/** Write a stacking order: locally at once, then to the server as one
 *  request; a refusal puts every frame back, so the order is never half
 *  changed. Rejects with the server's error after rolling back. */
export async function saveStack(canvasId: string, before: StackWrite[], after: StackWrite[]) {
  const set = (writes: StackWrite[]) => {
    const s = useStore.getState()
    if (s.canvas?.id !== canvasId) return
    for (const { id, z } of writes) s.patchFrameLocal(id, { z })
  }
  set(after)
  try {
    await api.restackFrames(canvasId, after)
  } catch (err) {
    set(before)
    throw err
  }
}

/** Several frames moved together (a group drag): one undo step. */
export function recordUpdates(items: { frameId: string; before: Patch; after: Patch }[]) {
  const entries = items.map((i) => updateEntry(i.frameId, i.before, i.after)).filter((e): e is UpdateEntry => !!e)
  const [first, ...rest] = entries
  if (!first) return
  push(rest.length ? { type: 'group', entries } : first)
}

export function recordPages(
  canvasId: string,
  before: CanvasPageInfo[],
  after: CanvasPageInfo[],
  activeBefore: string | null,
  activeAfter: string | null,
  guides: CanvasGuide[] = [],
) {
  if (samePages(before, after)) return
  push({
    type: 'pages',
    canvasId,
    before: before.map((p) => ({ ...p })),
    after: after.map((p) => ({ ...p })),
    activeBefore,
    activeAfter,
    ...(guides.length ? { guides: guides.map((g) => ({ ...g })) } : {}),
  })
}

/** The guides on `canvas` that a page list of `next` would remove with
 *  their pages. */
export function guidesLeaving(canvas: ClientCanvas, next: CanvasPageInfo[]): CanvasGuide[] {
  return (canvas.guides ?? []).filter((g) => !next.some((page) => page.id === g.pageId)).map((g) => ({ ...g }))
}

/* The departing pages' guides as they are now, replacing what was
   remembered for those pages: a guide a teammate deleted meanwhile is not
   brought back, even when none are left on the page. */
function rememberGuides(kept: CanvasGuide[] = [], departing: string[], now: CanvasGuide[]): CanvasGuide[] {
  return [...kept.filter((g) => !departing.includes(g.pageId)), ...now]
}

/* Update the entry's copies of the pages a list change removes with the
   colour each wears now (a teammate may have repainted a page since the
   step was recorded), so the opposite direction restores that one. */
function rememberBackgrounds(e: Extract<Entry, { type: 'pages' }>, current: CanvasPageInfo[], next: CanvasPageInfo[]) {
  for (const page of current) {
    if (next.some((p) => p.id === page.id)) continue
    for (const list of [e.before, e.after]) {
      const copy = list.find((p) => p.id === page.id)
      if (!copy) continue
      delete copy.background
      if (page.background) copy.background = page.background
    }
  }
}

/* A page comes back from the page route without its colour (page-list saves
   never carry one): paint the pages that just came back the colour the
   entry remembers for them, at once locally and then on the server. Each
   is its own request; one that fails does not hold the page change back,
   and a reply never repaints, so an edit made meanwhile stands. A failed
   request takes its colour off again (the server shows the theme paper),
   unless the page already shows a newer one, and says so. */
async function restoreBackgrounds(canvasId: string, remembered: CanvasPageInfo[], restored: CanvasPageInfo[]) {
  const painted = restored.flatMap((page) => {
    const background = pageBackground(remembered.find((p) => p.id === page.id))
    return background ? [{ id: page.id, background }] : []
  })
  const s = useStore.getState()
  if (s.canvas?.id !== canvasId) return
  for (const { id, background } of painted) s.setPageBackgroundLocal(id, background)
  const started = epoch
  const results = await Promise.allSettled(
    painted.map(({ id, background }) => api.setPageBackground(canvasId, id, background)),
  )
  const failed = painted.filter((_, i) => results[i]!.status === 'rejected')
  if (!failed.length) return
  const current = useStore.getState()
  /* the canvas was left (or revisited, under a fresh history) meanwhile:
     whatever it shows now is that visit's, not this restore's */
  if (current.canvas?.id !== canvasId || epoch !== started) return
  for (const { id, background } of failed) {
    const page = canvasPages(current.canvas).find((p) => p.id === id)
    if (page && pageBackground(page) === background) current.setPageBackgroundLocal(id, null)
  }
  const reason = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason
  current.pushNotice(
    `${failed.length === 1 ? 'A page’s background' : `${failed.length} pages’ backgrounds`} could not be put back: ${
      reason instanceof Error ? reason.message : 'request failed'
    }`,
  )
}

/* Put back the remembered guides of pages that just came back, those not
   already there. Each guide is its own request; one that fails (the canvas
   reached its guide limit meanwhile) does not hold the page change back. */
async function restoreGuides(canvasId: string, guides: CanvasGuide[], restored: CanvasPageInfo[]) {
  const back = guides.filter((g) => restored.some((page) => page.id === g.pageId))
  const results = await Promise.allSettled(
    back.map(async (guide) => {
      await api.putGuide(canvasId, guide)
      const s = useStore.getState()
      if (s.canvas?.id === canvasId) s.setGuideLocal(guide.id, guide)
    }),
  )
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
  const s = useStore.getState()
  if (!failed.length || s.canvas?.id !== canvasId) return
  const reason = failed[0]!.reason
  s.pushNotice(
    `${failed.length === 1 ? 'A guide' : `${failed.length} guides`} could not be put back: ${
      reason instanceof Error ? reason.message : 'the save failed.'
    }`,
  )
}

export function recordGuide(canvasId: string, before: CanvasGuide | null, after: CanvasGuide | null) {
  if (!before && !after) return
  push({ type: 'guide', canvasId, before, after })
}

export function recordPageBackground(canvasId: string, pageId: string, before: string | null, after: string | null) {
  if (before === after) return
  push({ type: 'page-background', canvasId, pageId, before, after })
}

/** Files a package's change once it has landed: as one step of the history it began in, or as
 *  part of the step before when it continues that step's run (`IntegrationEdit.coalesce`). */
export type RecordIntegrationEdit = (edit: IntegrationEdit) => void

/** Begin a change a package makes to its own data on the open canvas: call it before the write,
 *  and the function it answers once the write has landed. The step goes into the history of the
 *  canvas open now, never another's: should the person have left the canvas, or opened it afresh,
 *  before the write landed, nothing is filed. Nor is anything with no canvas open, or for a change
 *  begun while one of the history's steps is undone or redone (that step's own undo or redo,
 *  writing through the package's usual path). One that lands while a step is undone or redone is
 *  filed once that step is done. A step whose undo or redo fails is dropped, and the person told. */
export function beginIntegrationEdit(): RecordIntegrationEdit {
  const canvasId = useStore.getState().canvas?.id
  const began = epoch
  if (!canvasId || (applyingIntegration.get(began) ?? 0) > 0) return () => {}
  const file = (edit: IntegrationEdit) => {
    if (epoch === began && useStore.getState().canvas?.id === canvasId) fileIntegration(canvasId, edit)
  }
  return (edit) => {
    if (steppingEpoch === began) filedAfterStep.push(() => file(edit))
    else file(edit)
  }
}

function fileIntegration(canvasId: string, edit: IntegrationEdit) {
  const now = Date.now()
  const run = edit.coalesce
  const top = extendable
  if (
    run &&
    top &&
    top === undoStack[undoStack.length - 1] &&
    top.canvasId === canvasId &&
    top.edit.coalesce?.integration === run.integration &&
    top.edit.coalesce.key === run.key &&
    now - top.at < COALESCE_MS
  ) {
    top.edit = { ...edit, label: edit.label ?? top.edit.label, undo: top.edit.undo }
    top.at = now
    return
  }
  const entry = { type: 'integration' as const, canvasId, edit, at: now }
  push(entry)
  if (run) extendable = entry
}

export type HistoryEntry = Entry

export function recordCreate(frame: Frame): HistoryEntry {
  const entry: Entry = { type: 'create', frameId: frame.id, snapshot: snapshot(frame) }
  push(entry)
  return entry
}

/** Take an entry back out of the history: for an action that was rolled
 *  back (a move whose save failed) or called off (a cancelled duplicate),
 *  so the next undo is the last thing that actually happened. */
export function dropEntry(entry: HistoryEntry) {
  undoStack = undoStack.filter((e) => e !== entry)
  redoStack = redoStack.filter((e) => e !== entry)
}

/** A transfer whose source half never landed (another save to the source
 *  won): only the destination half stays, so undo leaves the source as it
 *  was saved rather than writing the pre-move source over it. The entry
 *  keeps its place among the edits around it. */
export function keepTransferDestination(entry: HistoryEntry) {
  if (entry.type === 'transfer') {
    entry.entries = entry.entries.slice(0, -1)
    delete entry.moves
  }
}

/* one side of a transfer: the frame's new html, its creation, or — after
   null — its deletion */
function movedEntry(before: Frame | null, after: Frame | null): Entry {
  if (after)
    return before
      ? updateEntry(after.id, { html: before.html }, { html: after.html })!
      : { type: 'create', frameId: after.id, snapshot: snapshot(after) }
  return { type: 'delete', frameId: before!.id, snapshot: snapshot(before!) }
}

export function recordDrawingTransfer(
  destination: { before: Frame | null; after: Frame },
  source: { before: Frame; after: Frame | null },
  /** a restack the move needed first (a page renumbered to make room for
   *  the destination): undone after the destination goes, redone before
   *  it comes back */
  stack?: { before: StackWrite[]; after: StackWrite[] },
  moves?: readonly MovedElementRef[],
): HistoryEntry {
  const canvasId = source.before.canvasId
  const entries: Entry[] = [movedEntry(destination.before, destination.after), movedEntry(source.before, source.after)]
  if (stack?.after.length) entries.unshift({ type: 'stack', canvasId, before: stack.before, after: stack.after })
  const entry: Entry = {
    type: 'transfer',
    canvasId,
    entries,
    ...(moves?.length ? { moves: moves.map((m) => ({ ...m })) } : {}),
  }
  push(entry)
  return entry
}

/** Layers moved between frames as one undo step: the destination's new
 *  html first, then each source's change — a shell's delete. Undo runs
 *  them reversed, so the sources are whole again before the destination
 *  loses the elements. */
export function recordLayersTransfer(
  destination: { before: Frame; after: Frame },
  sources: { before: Frame; after: Frame | null }[],
  moves?: readonly MovedElementRef[],
): HistoryEntry {
  const entry: Entry = {
    type: 'transfer',
    canvasId: destination.before.canvasId,
    entries: [
      movedEntry(destination.before, destination.after),
      ...sources.map((source) => movedEntry(source.before, source.after)),
    ],
    ...(moves?.length ? { moves: moves.map((m) => ({ ...m })) } : {}),
  }
  push(entry)
  return entry
}

/** One source of a layers transfer never left (a save to it won): its
 *  child entry comes out, so undo writes nothing over the newer save. The
 *  destination's child, first in the list, is not a source's. */
export function dropTransferSource(entry: HistoryEntry, frameId: string) {
  if (entry.type !== 'transfer') return
  entry.entries = entry.entries.filter(
    (e, i) => i === 0 || !((e.type === 'update' || e.type === 'delete') && e.frameId === frameId),
  )
  if (entry.moves) entry.moves = entry.moves.filter((m) => m.fromFrameId !== frameId)
}

/** A canvas shape's shell rewritten in place (shapes grouped into it, or
 *  its group split back into shapes) as one undo step: the shells made for
 *  it, the host's new document and box, then the shells it took in, deleted.
 *  Undo runs it backwards, so every shape is back before the host gives
 *  its group up, and the host has its group again before any shell made
 *  from it goes. */
export function recordShellRewrite(
  host: { before: Frame; after: Frame },
  created: Frame[],
  removed: Frame[],
  moves?: readonly MovedElementRef[],
): HistoryEntry {
  const pick = (f: Frame): Patch => ({
    html: f.html,
    name: f.name,
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    hidden: f.hidden,
  })
  const update = updateEntry(host.before.id, pick(host.before), pick(host.after))
  const entry: Entry = {
    type: 'transfer',
    canvasId: host.before.canvasId,
    guarded: true,
    entries: [
      ...created.map((f): Entry => ({ type: 'create', frameId: f.id, snapshot: snapshot(f), version: f.updatedAt })),
      ...(update ? [update] : []),
      ...removed.map((f): Entry => ({ type: 'delete', frameId: f.id, snapshot: snapshot(f) })),
    ],
    ...(moves?.length ? { moves: moves.map((m) => ({ ...m })) } : {}),
  }
  push(entry)
  return entry
}

/** The frame as a step's own save left it: what a guarded step expects to
 *  find before undo or redo writes over it. */
export function noteSaved(entry: HistoryEntry, frame: Frame) {
  for (const e of entry.type === 'transfer' ? entry.entries : [entry]) {
    if ((e.type === 'update' || e.type === 'create') && e.frameId === frame.id) e.version = frame.updatedAt
  }
}

/** A frame dragged around canvas shapes: it was created with them already
 *  inside, and their shells went — one guarded step, like a shell rewrite
 *  but with nothing rewritten (the frame is new). */
export function recordFrameAround(frame: Frame, removed: Frame[], moves?: readonly MovedElementRef[]): HistoryEntry {
  const entry: Entry = {
    type: 'transfer',
    canvasId: frame.canvasId,
    guarded: true,
    entries: [
      { type: 'create', frameId: frame.id, snapshot: snapshot(frame), version: frame.updatedAt },
      ...removed.map((f): Entry => ({ type: 'delete', frameId: f.id, snapshot: snapshot(f) })),
    ],
    ...(moves?.length ? { moves: moves.map((m) => ({ ...m })) } : {}),
  }
  push(entry)
  return entry
}

/** A shell a rewrite could not delete (a save to it won): the step no
 *  longer deletes it, and redoes the host as it was saved without it. When
 *  the step created its host rather than rewriting one, the create's
 *  snapshot carries the shell-less html instead. */
export function keepShell(entry: HistoryEntry, frameId: string, hostAfter: Patch) {
  if (entry.type !== 'transfer') return
  entry.entries = entry.entries.filter((e) => e.type !== 'delete' || e.frameId !== frameId)
  if (entry.moves) entry.moves = entry.moves.filter((m) => m.fromFrameId !== frameId)
  const update = entry.entries.find((e) => e.type === 'update')
  if (update?.type === 'update') update.after = { ...update.after, ...hostAfter }
  else {
    const created = entry.entries.find((e) => e.type === 'create')
    if (created?.type === 'create') created.snapshot = { ...created.snapshot, ...hostAfter }
  }
}

/** A page duplicated together with its frames: one undo step that removes
 *  the frames before the page (a page with frames cannot be deleted) and
 *  brings the page back before the frames on redo. */
export function recordPageCopy(
  canvasId: string,
  before: CanvasPageInfo[],
  after: CanvasPageInfo[],
  activeBefore: string | null,
  activeAfter: string | null,
  frames: Frame[],
) {
  if (samePages(before, after)) return
  push({
    type: 'group',
    ordered: true,
    entries: [
      {
        type: 'pages',
        canvasId,
        before: before.map((p) => ({ ...p })),
        after: after.map((p) => ({ ...p })),
        activeBefore,
        activeAfter,
      },
      ...frames.map((f): Entry => ({ type: 'create', frameId: f.id, snapshot: snapshot(f) })),
    ],
  })
}

/** Several frames created together (a multi-frame paste): one undo step. */
export function recordCreates(frames: Frame[]) {
  if (!frames.length) return
  const entries: Entry[] = frames.map((f) => ({ type: 'create', frameId: f.id, snapshot: snapshot(f) }))
  const [first] = entries
  push(entries.length === 1 && first ? first : { type: 'group', entries })
}

/** Paste to replace, as one undo step: the replacements, already created,
 *  then the targets, deleted now, as a single transfer. A transfer runs its
 *  members in turn and stops where one fails, keeping the rest on the stack
 *  to retry, so undo brings every original back before it removes any
 *  replacement, however many frames were replaced. `leftovers` are copies
 *  that replace nothing (a failed replacement could not take them back, or
 *  their target was deleted meanwhile): undo removes them last. Each target
 *  goes only as it was checked: one edited since is refused by the server
 *  and stays, and the step then has no copy of it to bring back. */
export function replaceFramesTracked(replacements: { target: Frame; created: Frame[] }[], leftovers: Frame[] = []) {
  const created = [...leftovers, ...replacements.flatMap((r) => r.created)]
  const removed = replacements.map((r) => r.target)
  const first = removed[0] ?? created[0]
  if (!first) return
  const entry: Entry & { type: 'transfer' } = {
    type: 'transfer',
    canvasId: first.canvasId,
    entries: [
      ...created.map((f): Entry => ({ type: 'create', frameId: f.id, snapshot: snapshot(f) })),
      ...removed.map((f): Entry => ({ type: 'delete', frameId: f.id, snapshot: snapshot(f) })),
    ],
  }
  push(entry)
  for (const f of removed) {
    api.deleteFrame(f.id, f.updatedAt).catch((err: unknown) => {
      console.error(err)
      entry.entries = entry.entries.filter((e) => e.type !== 'delete' || e.frameId !== f.id)
    })
  }
}

/** Delete a frame through the API, remembering enough to bring it back. */
export function deleteFrameTracked(frame: Frame) {
  deleteFramesTracked([frame])
}

/** Delete several frames as one undo step. A frame whose page is still on its
 *  way holds a blank or stale copy here, which undo would bring back: the page
 *  is read first, and the frames as they are then are deleted. */
export function deleteFramesTracked(frames: Frame[]) {
  if (!frames.every((frame) => frameHtmlReady(useStore.getState(), frame.id))) {
    const ids = new Set(frames.map((frame) => frame.id))
    loadFramePages([...ids])
      .then(() => {
        const current = (useStore.getState().canvas?.frames ?? []).filter((frame) => ids.has(frame.id))
        if (current.length) deleteFramesTracked(current)
      })
      .catch(console.error)
    return
  }
  const entries: Entry[] = frames.map((f) => ({ type: 'delete', frameId: f.id, snapshot: snapshot(f) }))
  const [first, ...rest] = entries
  if (!first) return
  push(rest.length ? { type: 'group', entries } : first)
  for (const f of frames) api.deleteFrame(f.id).catch(console.error)
}

function remapMoves(moves: MovedElementRef[] | undefined, oldId: string, newId: string) {
  if (!moves) return
  for (const m of moves) {
    if (m.fromFrameId === oldId) m.fromFrameId = newId
    if (m.toFrameId === oldId) m.toFrameId = newId
  }
}

/* undoing a delete recreates the frame under a fresh server id — every
   other entry that pointed at the old id must follow it */
function remapId(oldId: string, newId: string) {
  const visit = (e: Entry) => {
    if (e.type === 'transfer') {
      e.entries.forEach(visit)
      remapMoves(e.moves, oldId, newId)
    } else if (e.type === 'group') e.entries.forEach(visit)
    else if (e.type === 'stack') {
      for (const w of [...e.before, ...e.after]) if (w.id === oldId) w.id = newId
    } else if ('frameId' in e && e.frameId === oldId) e.frameId = newId
  }
  for (const e of [...undoStack, ...redoStack]) visit(e)
  /* a package's step names its frames inside its own functions: they find them through this */
  renamedFrames.set(oldId, newId)
}

async function recreate(
  e: { frameId: string; snapshot: Snapshot; version?: number },
  copiedElements?: ElementCopyClaim,
) {
  const started = epoch
  const { canvasId, ...rest } = e.snapshot
  const canvas = useStore.getState().canvas
  if (!canvas || canvas.id !== canvasId) throw new Error('ClientCanvas changed')
  const pages = canvasPages(canvas)
  if (!rest.pageId || !pages.some((p) => p.id === rest.pageId)) rest.pageId = pages[0]!.id
  /* the frame the step before deleted, so what integrations keep for it follows it to its new id */
  const f = await api.createFrame(canvasId, {
    ...rest,
    copiedFrom: { frameId: e.frameId, reason: 'restore' },
    ...(copiedElements ? { copiedElements } : {}),
  })
  if (epoch !== started) return
  if (useStore.getState().canvas?.id === canvasId) useStore.getState().upsertFrame(f)
  remapId(e.frameId, f.id)
  e.frameId = f.id
  e.version = f.updatedAt
}

/* A frame a guarded transfer would write over or delete in `direction`,
   saved by someone else since this history's last write to it, or gone.
   This browser's own later saves (a move, and its undo) do not count. */
function childChanged(child: Entry, direction: 'undo' | 'redo'): boolean {
  const removing = direction === 'redo' ? 'delete' : 'create'
  if ((child.type !== 'update' && child.type !== removing) || child.version === undefined) return false
  const frame = useStore.getState().canvas?.frames.find((f) => f.id === child.frameId)
  return !frame || savedByOthersSince(child.frameId, child.version)
}

function changedSince(e: Extract<Entry, { type: 'transfer' }>, direction: 'undo' | 'redo'): boolean {
  return e.entries.some((child) => childChanged(child, direction))
}

/* The version a guarded write expects the server to hold: the newest this
   browser knows of, its own saves included, so a save by someone else that
   lands meanwhile makes the write a conflict rather than overwrite it. */
function expectedVersion(e: { frameId: string; version?: number }, guarded: boolean): number | undefined {
  if (!guarded || e.version === undefined) return undefined
  const frame = useStore.getState().canvas?.frames.find((f) => f.id === e.frameId)
  return Math.max(e.version, frame?.updatedAt ?? 0)
}

const isConflict = (err: unknown) => (err as { status?: unknown } | null)?.status === 409

const changedNotice = (direction: 'undo' | 'redo') =>
  useStore
    .getState()
    .pushNotice(`A shape changed since, so this step can’t be ${direction === 'undo' ? 'undone' : 'redone'}`)

/* Recreated frames and frames moved between pages become the selection,
   so undo/redo displays the page where the affected designs now live. */
function selectionIds(e: Entry, direction: 'undo' | 'redo'): string[] {
  if (e.type === 'group' || e.type === 'transfer') return e.entries.flatMap((child) => selectionIds(child, direction))
  if (!('frameId' in e)) return []
  if (e.type === 'update' && 'pageId' in (direction === 'redo' ? e.after : e.before)) return [e.frameId]
  const recreated = e.type === (direction === 'redo' ? 'create' : 'delete')
  return recreated ? [e.frameId] : []
}

/* A step whose prerequisite failed is not lost: `remaining` goes back on the
   stack it came from for another try, `applied` (what did land before the
   failure) on the opposite stack so it stays reversible. */
class PrerequisiteFailed extends Error {
  readonly remaining: Entry
  readonly applied: Entry | null
  readonly canvasId?: string

  constructor(remaining: Entry, applied: Entry | null, cause: unknown, canvasId?: string) {
    super(cause instanceof Error ? cause.message : 'Could not apply the page change', { cause })
    this.remaining = remaining
    this.applied = applied
    this.canvasId = canvasId
  }
}

/* The canvas a page change belongs to: a pages entry's own, or the one its
   ordered group leads with. */
function pagesCanvasId(e: Entry): string | undefined {
  if (e.type === 'pages') return e.canvasId
  const [first] = e.type === 'group' ? e.entries : []
  return first ? pagesCanvasId(first) : undefined
}

/* The members of a group that took effect, in the group's order. */
async function settle(entries: Entry[], direction: 'undo' | 'redo'): Promise<Entry[]> {
  const results = await Promise.allSettled(entries.map((child) => apply(child, direction)))
  const ok = results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) console.error(`${direction} failed for ${entries.length - ok.length} frame(s)`, failed.reason)
  return ok
}

function groupOf(entries: Entry[], ordered: boolean): Entry | null {
  const [first, ...rest] = entries
  if (!first) return null
  return rest.length ? { type: 'group', entries, ...(ordered ? { ordered: true } : {}) } : first
}

/* An ordered group's first member is the prerequisite of the rest (the page
   the frames live on). Redo applies it first and goes no further when it
   fails, so no frame is recreated on the wrong page. Undo removes the frames
   first; a page that then cannot be removed keeps the still-present frames
   with it for the next try. */
async function applyOrdered(entries: Entry[], direction: 'undo' | 'redo'): Promise<Entry | null> {
  const [prerequisite, ...dependents] = entries
  if (!prerequisite) return null
  if (direction === 'redo') {
    let first: Entry | null
    try {
      first = await apply(prerequisite, 'redo')
    } catch (err) {
      throw new PrerequisiteFailed(groupOf(entries, true)!, null, err)
    }
    const ok = await settle(dependents, 'redo')
    return groupOf(first ? [first, ...ok] : ok, true)
  }
  const ok = await settle(dependents, 'undo')
  try {
    const first = await apply(prerequisite, 'undo')
    return groupOf(first ? [first, ...ok] : ok, true)
  } catch (err) {
    const left = dependents.filter((child) => !ok.includes(child))
    throw new PrerequisiteFailed(groupOf([prerequisite, ...left], true)!, groupOf(ok, false), err)
  }
}

/* Elements moving into `child`'s frame during undo or redo of a cross-frame transfer,
   when the other frame is live and still carries the moved ids. */
function transferMoveClaim(
  e: Extract<Entry, { type: 'transfer' }>,
  child: Entry,
  direction: 'undo' | 'redo',
): ElementCopyClaim | undefined {
  if (!e.moves?.length || !('frameId' in child)) return undefined
  const forward = direction === 'redo'
  const writing =
    (child.type === 'update' && typeof (forward ? child.after.html : child.before.html) === 'string') ||
    ((child.type === 'create' || child.type === 'delete') && (child.type === 'create') === forward)
  if (!writing) return undefined
  const targetHtml = child.type === 'update' ? (forward ? child.after.html : child.before.html) : child.snapshot.html
  if (typeof targetHtml !== 'string') return undefined
  const targetIds = new Set(elementIdsIn(targetHtml))
  if (!targetIds.size) return undefined
  const state = useStore.getState()
  const frames = state.canvas?.frames ?? []
  const sourceIdsCache = new Map<string, Set<string> | null>()
  const elements: ElementCopyEntry[] = []
  for (const m of e.moves) {
    if (forward ? m.toFrameId !== child.frameId : m.fromFrameId !== child.frameId) continue
    const fromFrameId = forward ? m.fromFrameId : m.toFrameId
    const fromElementId = forward ? m.fromElementId : m.toElementId
    const toElementId = forward ? m.toElementId : m.fromElementId
    if (!targetIds.has(toElementId)) continue
    let sourceIds = sourceIdsCache.get(fromFrameId)
    if (sourceIds === undefined) {
      const fromFrame = frames.find((f) => f.id === fromFrameId)
      sourceIds = !fromFrame ? null : frameHtmlReady(state, fromFrame.id) ? new Set(elementIdsIn(fromFrame.html)) : null
      if (!fromFrame) sourceIdsCache.set(fromFrameId, null)
      else sourceIdsCache.set(fromFrameId, sourceIds)
    }
    const fromFrame = frames.find((f) => f.id === fromFrameId)
    if (!fromFrame) continue
    if (sourceIds && !sourceIds.has(fromElementId)) continue
    elements.push({ fromFrameId, fromElementId, toElementId })
  }
  if (!elements.length) return undefined
  return { reason: 'move', elements }
}

/* When reversing a partially applied transfer (left on the opposite stack after a prior
   PrerequisiteFailed), a child that removes or reverts moved elements without its counterpart
   frame being written in this step returns any moved package links to that counterpart first. */
async function restorePartialTransferMoves(
  e: Extract<Entry, { type: 'transfer' }>,
  child: Entry,
  direction: 'undo' | 'redo',
): Promise<void> {
  if (!e.moves?.length || !('frameId' in child)) return
  const forward = direction === 'redo'
  const removing =
    (child.type === 'update' && typeof (forward ? child.after.html : child.before.html) === 'string') ||
    ((child.type === 'create' || child.type === 'delete') && (child.type === 'create') !== forward)
  if (!removing) return
  const writtenIds = new Set(
    e.entries
      .filter((entry): entry is Extract<Entry, { frameId: string }> => 'frameId' in entry && entry !== child)
      .map((entry) => entry.frameId),
  )
  const state = useStore.getState()
  const frames = state.canvas?.frames ?? []
  const targetIdsCache = new Map<string, Set<string> | null>()
  const byTarget = new Map<string, ElementCopyEntry[]>()
  for (const m of e.moves) {
    const leavingFrameId = forward ? m.fromFrameId : m.toFrameId
    if (leavingFrameId !== child.frameId) continue
    const targetFrameId = forward ? m.toFrameId : m.fromFrameId
    if (writtenIds.has(targetFrameId)) continue
    const targetFrame = frames.find((f) => f.id === targetFrameId)
    if (!targetFrame) continue
    const fromElementId = forward ? m.fromElementId : m.toElementId
    const toElementId = forward ? m.toElementId : m.fromElementId
    let targetIds = targetIdsCache.get(targetFrameId)
    if (targetIds === undefined) {
      targetIds = frameHtmlReady(state, targetFrame.id) ? new Set(elementIdsIn(targetFrame.html)) : null
      targetIdsCache.set(targetFrameId, targetIds)
    }
    if (targetIds && !targetIds.has(toElementId)) continue
    const list = byTarget.get(targetFrameId) ?? []
    list.push({ fromFrameId: leavingFrameId, fromElementId, toElementId })
    byTarget.set(targetFrameId, list)
  }
  for (const [targetFrameId, entries] of byTarget) {
    const copiedElements: ElementCopyClaim = { reason: 'move', elements: entries }
    await api.updateFrame(targetFrameId, { copiedElements }).catch(() => undefined)
  }
}

/* Apply an entry and report which of its members took effect. A group's
   frames are independent, so every member is attempted even if one fails;
   the survivors are what the opposite stack gets, so a partially failed
   group can still be reversed. Failed members are dropped, exactly as a
   failed single entry is: the frame is gone or the canvas moved on. */
async function apply(
  e: Entry,
  direction: 'undo' | 'redo',
  guarded = false,
  copiedElements?: ElementCopyClaim,
): Promise<Entry | null> {
  if (e.type === 'transfer') {
    if (e.guarded && changedSince(e, direction)) {
      changedNotice(direction)
      throw new Error('Changed since')
    }
    const entries = direction === 'redo' ? e.entries : [...e.entries].reverse()
    const applied: Entry[] = []
    for (const child of entries) {
      try {
        /* checked again before each write: a save can land between them */
        if (e.guarded && childChanged(child, direction)) throw new Error('Changed since')
        await restorePartialTransferMoves(e, child, direction)
        const beforeId = 'frameId' in child ? child.frameId : null
        const claim = transferMoveClaim(e, child, direction)
        await apply(child, direction, e.guarded, claim)
        if (beforeId && 'frameId' in child && child.frameId !== beforeId) remapMoves(e.moves, beforeId, child.frameId)
        applied.push(child)
      } catch (err) {
        if (e.guarded && (isConflict(err) || (err instanceof Error && err.message === 'Changed since')))
          changedNotice(direction)
        // Leave a partially applied transfer reversible and retryable. Never
        // remove the source when saving/recreating its destination failed.
        const appliedIds = new Set(
          applied
            .filter((entry): entry is Extract<Entry, { frameId: string }> => 'frameId' in entry)
            .map((entry) => entry.frameId),
        )
        const moveTarget = (m: MovedElementRef) => (direction === 'redo' ? m.toFrameId : m.fromFrameId)
        const appliedMoves = e.moves?.filter((m) => appliedIds.has(moveTarget(m)))
        const remainingMoves = e.moves?.filter((m) => !appliedIds.has(moveTarget(m)))
        const remaining: Entry = {
          ...e,
          entries: e.entries.filter((entry) => !applied.includes(entry)),
          ...(remainingMoves?.length ? { moves: remainingMoves } : { moves: undefined }),
        }
        const partialApplied: Entry | null =
          applied.length && appliedMoves?.length
            ? {
                type: 'transfer',
                canvasId: e.canvasId,
                ...(e.guarded ? { guarded: true } : {}),
                entries: direction === 'redo' ? applied : [...applied].reverse(),
                moves: appliedMoves,
              }
            : groupOf(applied, false)
        throw new PrerequisiteFailed(remaining, partialApplied, err, e.canvasId)
      }
    }
    return e
  }
  if (e.type === 'group') {
    if (e.ordered) return applyOrdered(e.entries, direction)
    return groupOf(await settle(e.entries, direction), false)
  }
  const forward = direction === 'redo'
  if (e.type === 'pages') {
    const state = useStore.getState()
    const canvas = state.canvas
    if (!canvas || canvas.id !== e.canvasId) throw new Error('ClientCanvas changed')
    const expected = canvasPages(canvas)
    const next = applyPageChanges(expected, forward ? e.before : e.after, forward ? e.after : e.before)
    const leaving = guidesLeaving(canvas, next)
    /* the colours the departing pages wear now, so the way back brings
       those, not the ones remembered when the step was recorded */
    rememberBackgrounds(e, expected, next)
    const saved = await api.setPages(canvas.id, next, expected)
    const departing = expected.filter((page) => !next.some((p) => p.id === page.id)).map((page) => page.id)
    if (departing.length) e.guides = rememberGuides(e.guides, departing, leaving)
    const current = useStore.getState()
    if (current.canvas?.id !== e.canvasId) throw new Error('ClientCanvas changed')
    if (samePages(canvasPages(current.canvas), expected) || samePages(canvasPages(current.canvas), saved)) {
      current.setPages(saved, canvas.id)
      const active = forward ? e.activeAfter : e.activeBefore
      if (active) current.setActivePage(active)
    }
    const restored = saved.filter((page) => !expected.some((p) => p.id === page.id))
    if (restored.length) {
      await restoreBackgrounds(canvas.id, forward ? e.after : e.before, restored)
      if (e.guides?.length) await restoreGuides(canvas.id, e.guides, restored)
    }
  } else if (e.type === 'integration') {
    if (useStore.getState().canvas?.id !== e.canvasId) throw new Error('ClientCanvas changed')
    const started = epoch
    applyingIntegration.set(started, (applyingIntegration.get(started) ?? 0) + 1)
    try {
      await withTimeout(
        () => (forward ? e.edit.redo(currentFrameId) : e.edit.undo(currentFrameId)),
        INTEGRATION_HISTORY_MS,
      )
    } finally {
      const left = (applyingIntegration.get(started) ?? 1) - 1
      if (left > 0) applyingIntegration.set(started, left)
      else applyingIntegration.delete(started)
    }
  } else if (e.type === 'guide') {
    await applyGuide(e, forward ? e.after : e.before)
  } else if (e.type === 'page-background') {
    await applyPageBackground(e, forward ? e.after : e.before)
  } else if (e.type === 'stack') {
    if (useStore.getState().canvas?.id !== e.canvasId) throw new Error('ClientCanvas changed')
    await saveStack(e.canvasId, forward ? e.before : e.after, forward ? e.after : e.before)
  } else if (e.type === 'layer-name') {
    /* the name is written into the frame's HTML: its page is read first if this browser has not */
    await loadFramePages([e.frameId])
    await saveLayerName(
      e.frameId,
      e.elementId ? elementIdSelector(e.elementId) : e.selector,
      forward ? e.after : e.before,
    )
  } else if (e.type === 'update') {
    const patch = { ...(forward ? e.after : e.before) }
    /* an HTML step on a frame whose page this browser has not read: read it
       first, so the save is not refused and the page shows the result */
    if ('html' in patch) await loadFramePages([e.frameId])
    /* a frame that was straight has no rotation to go back to: JSON drops
       an undefined field, so the server is told 0 to clear the turn */
    if ('rotation' in patch && patch.rotation === undefined) patch.rotation = 0
    const canvas = useStore.getState().canvas
    if (patch.pageId !== undefined && canvas) {
      const pages = canvasPages(canvas)
      if (!pages.some((page) => page.id === patch.pageId)) patch.pageId = pages[0]!.id
    }
    const frame = canvas?.frames.find((frame) => frame.id === e.frameId)
    const rollback = frame
      ? (Object.fromEntries(Object.keys(patch).map((key) => [key, frame[key as keyof Frame]])) as Patch)
      : forward
        ? e.before
        : e.after
    useStore.getState().patchFrameLocal(e.frameId, patch)
    try {
      /* a save that answers with no frame leaves the step unguarded */
      const expected = expectedVersion(e, guarded)
      const wirePatch = copiedElements ? { ...patch, copiedElements } : patch
      const saved: Frame | undefined = await (expected === undefined
        ? api.updateFrame(e.frameId, wirePatch)
        : api.updateFrame(e.frameId, wirePatch, expected))
      e.version = saved?.updatedAt
      // Remember the actual fallback so the opposite operation stays reversible.
      if (forward) e.after = patch
      else e.before = patch
    } catch (err) {
      /* the server kept the old value — put the local copy back in step
         with it rather than leave a client-only position behind. A
         conflict brings the server's frame; a newer one already here (the
         save that caused it) stays as it is. */
      const s = useStore.getState()
      const remote = isConflict(err) ? ((err as { body?: { frame?: Frame } }).body?.frame ?? null) : null
      const current = s.canvas?.frames.find((f) => f.id === e.frameId)
      const newer = (than: Frame | undefined) => !!current && !!than && current.updatedAt > than.updatedAt
      if (remote?.id === e.frameId) {
        if (!newer(remote)) s.upsertFrame(remote)
      } else if (!newer(frame)) s.patchFrameLocal(e.frameId, rollback)
      throw err
    }
  } else if ((e.type === 'create') === forward) {
    await recreate(e, copiedElements)
  } else {
    const started = epoch
    const expected = expectedVersion(e, guarded)
    await (expected === undefined ? api.deleteFrame(e.frameId) : api.deleteFrame(e.frameId, expected))
    if (epoch === started) useStore.getState().removeFrame(e.frameId)
  }
  return e
}

/* Put a guide where the entry says (or remove it), keeping the local copy
   in step with the server either way. A guide whose page is gone has
   nowhere to go back to. */
async function applyGuide(e: Extract<Entry, { type: 'guide' }>, target: CanvasGuide | null) {
  const canvas = useStore.getState().canvas
  if (!canvas || canvas.id !== e.canvasId) throw new Error('ClientCanvas changed')
  const id = (e.after ?? e.before)!.id
  if (target && !canvasPages(canvas).some((page) => page.id === target.pageId)) throw new Error('Page removed')
  const current = canvas.guides?.find((guide) => guide.id === id) ?? null
  useStore.getState().setGuideLocal(id, target)
  const started = epoch
  try {
    if (target) await api.putGuide(canvas.id, target)
    else await api.deleteGuide(canvas.id, id)
  } catch (err) {
    if (useStore.getState().canvas?.id === canvas.id && epoch === started)
      useStore.getState().setGuideLocal(id, current)
    throw err
  }
}

/* Paint the page the colour the entry says, keeping the local copy in step
   with the server either way. A page that is gone has nothing to paint. */
async function applyPageBackground(e: Extract<Entry, { type: 'page-background' }>, target: string | null) {
  const canvas = useStore.getState().canvas
  if (!canvas || canvas.id !== e.canvasId) throw new Error('ClientCanvas changed')
  if (!canvasPages(canvas).some((page) => page.id === e.pageId)) throw new Error('Page removed')
  const current = pageBackground(canvasPages(canvas).find((page) => page.id === e.pageId))
  useStore.getState().setPageBackgroundLocal(e.pageId, target)
  const started = epoch
  try {
    await api.setPageBackground(canvas.id, e.pageId, target)
  } catch (err) {
    /* the colour goes back only where this step's is still showing: a
       teammate's newer one, or a fresh visit's, is theirs to keep */
    const s = useStore.getState()
    const page = s.canvas?.id === canvas.id && epoch === started && canvasPages(s.canvas).find((p) => p.id === e.pageId)
    if (page && pageBackground(page) === target) s.setPageBackgroundLocal(e.pageId, current)
    throw err
  }
}

function withTimeout(work: () => void | Promise<unknown>, ms: number): Promise<unknown> {
  let result: void | Promise<unknown>
  try {
    result = work()
  } catch (err) {
    return Promise.reject(err)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Integration history step timed out')), ms)
    Promise.resolve(result).then(resolve, reject)
  }).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function integrationFailed({ label }: IntegrationEdit, direction: 'undo' | 'redo'): string {
  if (direction === 'undo') return label ? t('canvas.undoFailed', { label }) : t('canvas.undoFailedUnnamed')
  return label ? t('canvas.redoFailed', { label }) : t('canvas.redoFailedUnnamed')
}

async function step(direction: 'undo' | 'redo') {
  const started = epoch
  if (busyEpoch === started) return
  busyEpoch = started
  let entry: Entry | undefined
  try {
    await settleFrames()
    if (epoch !== started) return
    await inflight
    if (epoch !== started) return
    steppingEpoch = started
    const from = direction === 'undo' ? undoStack : redoStack
    entry = from.pop()
    if (!entry) return
    extendable = null
    const applied = await apply(entry, direction)
    if (epoch !== started) return
    if (applied) {
      const to = direction === 'undo' ? redoStack : undoStack
      to.push(applied)
      const ids = selectionIds(applied, direction)
      if (ids.length) useStore.getState().selectMany(ids)
      posthog.capture(direction === 'undo' ? 'canvas_undo' : 'canvas_redo')
    }
  } catch (err) {
    if (epoch !== started) return
    /* a page change that did not land stays on its stack for another try */
    const retry =
      err instanceof PrerequisiteFailed
        ? err
        : entry?.type === 'pages'
          ? new PrerequisiteFailed(entry, null, err)
          : null
    if (retry && (retry.canvasId ?? pagesCanvasId(retry.remaining)) === useStore.getState().canvas?.id) {
      const from = direction === 'undo' ? undoStack : redoStack
      from.push(retry.remaining)
      if (retry.applied) (direction === 'undo' ? redoStack : undoStack).push(retry.applied)
      useStore.getState().pushNotice(retry.message)
    }
    if (entry?.type === 'integration' && entry.canvasId === useStore.getState().canvas?.id)
      useStore.getState().pushNotice(integrationFailed(entry.edit, direction))
    /* the frame is gone or the canvas moved on — drop the entry */
    console.error(`${direction} failed`, err)
  } finally {
    if (steppingEpoch === started) steppingEpoch = null
    if (busyEpoch === started) busyEpoch = null
    if (epoch === started) {
      const landed = filedAfterStep
      filedAfterStep = []
      for (const file of landed) file()
    }
  }
}

export function undo() {
  return step('undo')
}

export function redo() {
  return step('redo')
}
