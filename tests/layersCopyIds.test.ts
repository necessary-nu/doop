// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isElementId } from '../shared/elementId'
import type { ElementCopyClaim, FrameCopyClaim } from '../shared/frameCopy'
import type { Canvas, Frame } from '../shared/types'

let nextFrameId = 0
let version = 100

type UpdatePatch = Partial<Frame> & { copiedElements?: ElementCopyClaim }
type CreateInput = Partial<Frame> & { name: string; copiedFrom?: FrameCopyClaim; copiedElements?: ElementCopyClaim }

const updateFrame = vi.fn((id: string, patch: UpdatePatch, _expected?: number) =>
  Promise.resolve({ ...frameWith(id, ''), ...patch, updatedAt: ++version } as Frame),
)
const deleteFrame = vi.fn((_id: string, _expected?: number) => Promise.resolve())
const createFrame = vi.fn((canvasId: string, input: CreateInput) =>
  Promise.resolve({ ...frameWith(`new${++nextFrameId}`, ''), canvasId, ...input, updatedAt: ++version } as Frame),
)

vi.mock('../src/lib/api', () => ({
  api: {
    updateFrame: (id: string, patch: UpdatePatch, expected?: number) => updateFrame(id, patch, expected),
    deleteFrame: (id: string, expected?: number) => deleteFrame(id, expected),
    createFrame: (canvasId: string, input: CreateInput) => createFrame(canvasId, input),
  },
  errorMessage: (_err: unknown, fallback: string) => fallback,
  ApiError: class extends Error {},
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/frameBridge', () => ({
  requestFrame: () => Promise.resolve(null),
  settleFrames: () => Promise.resolve([]),
  inspectElement: () => Promise.resolve({ rect: { x: 10, y: 20, width: 80, height: 40 } }),
}))

const { useStore } = await import('../src/lib/store')
const { ELEMENT_CLIP_KEY, ELEMENT_CLIP_STYLE_KEY } = await import('../src/lib/clipboardKeys')
const { duplicateElements, elementIdsIn, insertElements, placeElement, replaceElementsWith, uniqueIdsWithCopies } =
  await import('../src/lib/layers')
const {
  copyLayerOut,
  detachLayer,
  dropLayerCopy,
  duplicateLayers,
  elementCopyClaimOf,
  layerCopyDocument,
  remapElementIds,
  transferLayer,
  transferLayers,
} = await import('../src/lib/layerEdits')
const { copyLayer, copyLayers, pasteLayer, replaceWithClip } = await import('../src/lib/elementClipboard')
const { groupCanvasShapes, ungroupCanvasGroup } = await import('../src/lib/canvasGroups')
const { clearHistory, redo, undo } = await import('../src/lib/history')

const page = (body: string) => `<!doctype html>\n<html><head></head><body>${body}</body></html>`
const shell = (inner: string) =>
  `<!doctype html>\n<html><head></head><body style="width:100%;height:100%;margin:0" data-doop-canvas-element="true">${inner}</body></html>`
const rect = (attrs = '', style = 'position:absolute;left:0;top:0;width:100%;height:100%') =>
  shell(`<div data-doop-drawing="rect" data-name="Rectangle" ${attrs} style="${style}"></div>`)

function frameWith(id: string, html: string, extra: Partial<Frame> = {}): Frame {
  return {
    id,
    canvasId: 'c1',
    pageId: 'p1',
    name: id,
    x: 0,
    y: 0,
    width: 200,
    height: 120,
    html,
    createdAt: 0,
    updatedAt: 1,
    updatedBy: 'me',
    ...extra,
  }
}

function hold(...frames: Frame[]) {
  const canvas: Canvas = { id: 'c1', name: 'Canvas', frames, pages: [{ id: 'p1', name: 'Page 1' }] } as Canvas
  useStore.setState({
    canvas,
    activePageId: 'p1',
    selectedId: null,
    selectedIds: [],
    selectedElement: null,
    selectedElements: [],
    comments: [],
  })
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html')

beforeEach(() => {
  nextFrameId = 0
  version = 100
  updateFrame.mockClear()
  deleteFrame.mockClear()
  createFrame.mockClear()
  localStorage.clear()
  clearHistory()
})

describe('renameIds through layer operations', () => {
  it('assigns fresh ids across nested hierarchies in duplicateElements while leaving originals and unstamped nodes alone', () => {
    const html = page(
      '<section data-doop-id="sec001"><p data-doop-id="par001">one</p><span data-doop-id="BAD">bad</span><i>plain</i></section>',
    )
    const section = 'body:nth-of-type(1) > section:nth-of-type(1)'
    const dup = duplicateElements(html, [section])!
    const doc = parse(dup.html)
    const sections = [...doc.querySelectorAll('section')]
    const paragraphs = [...doc.querySelectorAll('p')]
    const spans = [...doc.querySelectorAll('span')]
    const italics = [...doc.querySelectorAll('i')]

    expect(sections[0]!.getAttribute('data-doop-id')).toBe('sec001')
    expect(paragraphs[0]!.getAttribute('data-doop-id')).toBe('par001')

    const secCopy = sections[1]!.getAttribute('data-doop-id')
    const parCopy = paragraphs[1]!.getAttribute('data-doop-id')
    expect(isElementId(secCopy)).toBe(true)
    expect(isElementId(parCopy)).toBe(true)
    expect(new Set(['sec001', 'par001', secCopy, parCopy]).size).toBe(4)

    /* invalid data-doop-id is stripped and omitted; unstamped elements stay unstamped */
    expect(spans[1]!.hasAttribute('data-doop-id')).toBe(false)
    expect(italics[1]!.hasAttribute('data-doop-id')).toBe(false)

    expect(dup.copiedIds).toEqual([
      { fromElementId: 'sec001', toElementId: secCopy },
      { fromElementId: 'par001', toElementId: parCopy },
    ])
  })

  it('assigns fresh ids in insertElements and replaceElementsWith', () => {
    const html = page('<div data-doop-id="tgt001"><p data-doop-id="old001">x</p></div>')
    const target = 'body:nth-of-type(1) > div:nth-of-type(1)'

    const inserted = insertElements(
      html,
      target,
      '<article data-doop-id="old001"><b data-doop-id="sub001">y</b></article>',
    )!
    expect(inserted.copiedIds).toHaveLength(2)
    expect(inserted.copiedIds[0]!.fromElementId).toBe('old001')
    expect(inserted.copiedIds[1]!.fromElementId).toBe('sub001')
    for (const pair of inserted.copiedIds) {
      expect(isElementId(pair.toElementId)).toBe(true)
      expect(pair.toElementId).not.toBe(pair.fromElementId)
      expect(elementIdsIn(inserted.html)).toContain(pair.toElementId)
    }

    const replaced = replaceElementsWith(html, [target], '<section data-doop-id="tgt001">new</section>')!
    expect(replaced.copiedIds).toHaveLength(1)
    expect(replaced.copiedIds[0]!.fromElementId).toBe('tgt001')
    expect(isElementId(replaced.copiedIds[0]!.toElementId)).toBe(true)
    expect(replaced.copiedIds[0]!.toElementId).not.toBe('tgt001')
    expect(elementIdsIn(replaced.html)).toEqual([replaced.copiedIds[0]!.toElementId])
  })

  it('keeps free ids and remaps clashing ids in placeElement (cross-frame move)', () => {
    const dest = page('<section><p data-doop-id="taken1">existing</p></section>')
    const section = 'body:nth-of-type(1) > section:nth-of-type(1)'

    const free = placeElement(
      dest,
      { selector: section, place: 'inside' },
      '<div data-doop-id="free01"><span data-doop-id="free02">ok</span></div>',
    )!
    expect(free.copiedIds).toEqual([
      { fromElementId: 'free01', toElementId: 'free01' },
      { fromElementId: 'free02', toElementId: 'free02' },
    ])
    expect(elementIdsIn(free.html)).toEqual(['free01', 'free02', 'taken1'])

    const clash = placeElement(
      dest,
      { selector: section, place: 'inside' },
      '<div data-doop-id="taken1"><span data-doop-id="free02">ok</span></div>',
    )!
    expect(clash.copiedIds).toHaveLength(2)
    const [first, second] = clash.copiedIds!
    expect(first!.fromElementId).toBe('taken1')
    expect(isElementId(first!.toElementId)).toBe(true)
    expect(first!.toElementId).not.toBe('taken1')
    expect(second).toEqual({ fromElementId: 'free02', toElementId: 'free02' })
    expect(elementIdsIn(clash.html)).toEqual([first!.toElementId, 'free02', 'taken1'])
  })

  it('keeps free ids and remaps clashing ids in uniqueIdsWithCopies', () => {
    const destDoc = parse(page('<div id="box" data-doop-id="clash1">existing</div>'))
    const incomingDoc = parse(
      page('<div id="box" data-doop-id="clash1"><span data-doop-id="free99">child</span></div>'),
    )
    const incoming = incomingDoc.body.firstElementChild!
    const { renamed, copiedIds } = uniqueIdsWithCopies(destDoc, incoming)
    expect(renamed.box).toBeTruthy()
    expect(copiedIds).toHaveLength(2)
    expect(copiedIds[0]!.fromElementId).toBe('clash1')
    expect(isElementId(copiedIds[0]!.toElementId)).toBe(true)
    expect(copiedIds[0]!.toElementId).not.toBe('clash1')
    expect(copiedIds[1]).toEqual({ fromElementId: 'free99', toElementId: 'free99' })
    expect(incoming.getAttribute('data-doop-id')).toBe(copiedIds[0]!.toElementId)
    expect(incoming.querySelector('span')!.getAttribute('data-doop-id')).toBe('free99')
  })
})

describe('remapElementIds and elementCopyClaimOf', () => {
  it('remaps valid ids avoiding reserved ids, strips invalid ones, and leaves unstamped elements alone', () => {
    const avoid = new Set(['res001'])
    const { html, copiedIds } = remapElementIds(
      '<div data-doop-id="aaa111"><p data-doop-id="bbb222">hi</p><span data-doop-id="nope!">x</span><i>plain</i></div>',
      avoid,
    )
    expect(copiedIds).toHaveLength(2)
    expect(copiedIds[0]!.fromElementId).toBe('aaa111')
    expect(copiedIds[1]!.fromElementId).toBe('bbb222')
    const [a, b] = copiedIds.map((c) => c.toElementId)
    expect(isElementId(a)).toBe(true)
    expect(isElementId(b)).toBe(true)
    expect(new Set(['aaa111', 'bbb222', 'res001', a, b]).size).toBe(5)
    expect(html).toContain(`data-doop-id="${a}"`)
    expect(html).toContain(`data-doop-id="${b}"`)
    expect(html).not.toContain('nope!')
    expect(html).toContain('<i>plain</i>')
  })

  it('gives layerCopyDocument fresh ids distinct from the source', () => {
    const src = page('<div data-doop-id="src001"><p data-doop-id="src002">hi</p></div>')
    const doc = layerCopyDocument(src, 'body:nth-of-type(1) > div:nth-of-type(1)')!
    const ids = elementIdsIn(doc)
    expect(ids).toHaveLength(2)
    expect(ids).not.toContain('src001')
    expect(ids).not.toContain('src002')
  })

  it('drops empty claims and preserves all entries without truncation', () => {
    expect(elementCopyClaimOf('duplicate', [])).toBeUndefined()
    const many = Array.from({ length: 650 }, (_, i) => ({
      fromFrameId: 'f1',
      fromElementId: `a${String(i).padStart(5, '0')}`,
      toElementId: `b${String(i).padStart(5, '0')}`,
    }))
    const claim = elementCopyClaimOf('duplicate', many)!
    expect(claim.reason).toBe('duplicate')
    expect(claim.elements).toHaveLength(650)
  })
})

describe('editor copy provenance wiring', () => {
  it('sends duplicate copiedElements for duplicateLayers and omits it when unstamped', () => {
    const f = frameWith('f1', page('<div data-doop-id="box001"><p data-doop-id="txt001">Hi</p></div><p>plain</p>'))
    hold(f)
    duplicateLayers(f, ['body:nth-of-type(1) > div:nth-of-type(1)'])
    expect(updateFrame).toHaveBeenCalledTimes(1)
    const [id, patch] = updateFrame.mock.calls[0]!
    expect(id).toBe('f1')
    expect(patch.copiedElements?.reason).toBe('duplicate')
    expect(patch.copiedElements?.elements).toHaveLength(2)
    for (const entry of patch.copiedElements!.elements) {
      expect(entry.fromFrameId).toBe('f1')
      expect(isElementId(entry.toElementId)).toBe(true)
      expect(entry.toElementId).not.toBe(entry.fromElementId)
      expect(elementIdsIn(patch.html!)).toContain(entry.toElementId)
    }

    updateFrame.mockClear()
    const live = useStore.getState().canvas!.frames[0]!
    duplicateLayers(live, ['body:nth-of-type(1) > p:nth-of-type(1)'])
    expect(updateFrame).toHaveBeenCalledTimes(1)
    expect(updateFrame.mock.calls[0]![1].copiedElements).toBeUndefined()
  })

  it('sends duplicate copiedElements for dropLayerCopy', () => {
    const f = frameWith('f1', page('<p data-doop-id="drg001">A</p><section></section>'))
    hold(f)
    expect(
      dropLayerCopy(f, 'body:nth-of-type(1) > p:nth-of-type(1)', {
        selector: 'body:nth-of-type(1) > section:nth-of-type(1)',
        place: 'inside',
      }),
    ).toBe(true)
    expect(updateFrame).toHaveBeenCalledTimes(1)
    const claim = updateFrame.mock.calls[0]![1].copiedElements!
    expect(claim.reason).toBe('duplicate')
    expect(claim.elements).toHaveLength(1)
    expect(claim.elements[0]!.fromFrameId).toBe('f1')
    expect(claim.elements[0]!.fromElementId).toBe('drg001')
    expect(claim.elements[0]!.toElementId).not.toBe('drg001')
    expect(elementIdsIn(updateFrame.mock.calls[0]![1].html!)).toContain(claim.elements[0]!.toElementId)
  })

  it('sends duplicate copiedElements for copyLayerOut into another frame and onto the canvas', async () => {
    const src = frameWith('f1', page('<div data-doop-id="out001"><span data-doop-id="out002">hi</span></div>'))
    const dest = frameWith('f2', page('<p data-doop-id="dst001">dest</p>'))
    hold(src, dest)
    const selector = 'body:nth-of-type(1) > div:nth-of-type(1)'

    expect(await copyLayerOut(src, selector, { x: 10, y: 20, width: 100, height: 50 }, dest)).toBe(true)
    expect(updateFrame).toHaveBeenCalledTimes(1)
    const [destId, patch] = updateFrame.mock.calls[0]!
    expect(destId).toBe('f2')
    expect(patch.copiedElements?.reason).toBe('duplicate')
    expect(patch.copiedElements?.elements.map((e) => [e.fromFrameId, e.fromElementId])).toEqual([
      ['f1', 'out001'],
      ['f1', 'out002'],
    ])
    for (const e of patch.copiedElements!.elements) {
      expect(e.toElementId).not.toBe('dst001')
      expect(elementIdsIn(patch.html!)).toContain(e.toElementId)
    }

    /* onto canvas (no `into`) */
    expect(await copyLayerOut(src, selector, { x: 50, y: 60, width: 100, height: 50 })).toBe(true)
    expect(createFrame).toHaveBeenCalledTimes(1)
    const createdInput = createFrame.mock.calls[0]![1]
    expect(createdInput.copiedElements?.reason).toBe('duplicate')
    expect(createdInput.copiedElements?.elements.map((e) => [e.fromFrameId, e.fromElementId])).toEqual([
      ['f1', 'out001'],
      ['f1', 'out002'],
    ])
    for (const e of createdInput.copiedElements!.elements) {
      expect(elementIdsIn(createdInput.html!)).toContain(e.toElementId)
    }
  })

  it('sends paste copiedElements for pasteLayer and replaceWithClip, and omits when clip has no frameId', () => {
    const src = frameWith('f1', page('<div data-doop-id="clp001"><p data-doop-id="clp002">hi</p></div>'))
    const dest = frameWith('f2', page('<p data-doop-id="tgt001">target</p>'))
    hold(src, dest)

    expect(copyLayer(src, 'body:nth-of-type(1) > div:nth-of-type(1)')).toBe(true)
    expect(pasteLayer(dest, 'body:nth-of-type(1) > p:nth-of-type(1)')).toBe(true)
    const pasteClaim = updateFrame.mock.calls[0]![1].copiedElements!
    expect(pasteClaim.reason).toBe('paste')
    expect(pasteClaim.elements.map((e) => [e.fromFrameId, e.fromElementId])).toEqual([
      ['f1', 'clp001'],
      ['f1', 'clp002'],
    ])
    for (const e of pasteClaim.elements) {
      expect(elementIdsIn(updateFrame.mock.calls[0]![1].html!)).toContain(e.toElementId)
    }

    updateFrame.mockClear()
    expect(copyLayers(src, ['body:nth-of-type(1) > div:nth-of-type(1)'])).toBe(true)
    const liveDest = useStore.getState().canvas!.frames.find((f) => f.id === 'f2')!
    expect(replaceWithClip(liveDest, ['body:nth-of-type(1) > p:nth-of-type(1)'])).toBe(true)
    const replaceClaim = updateFrame.mock.calls[0]![1].copiedElements!
    expect(replaceClaim.reason).toBe('paste')
    expect(replaceClaim.elements.map((e) => [e.fromFrameId, e.fromElementId])).toEqual([
      ['f1', 'clp001'],
      ['f1', 'clp002'],
    ])

    /* legacy clip without frameId sends no claim */
    updateFrame.mockClear()
    localStorage.setItem(ELEMENT_CLIP_KEY, '<p data-doop-id="old001">legacy</p>')
    localStorage.setItem(ELEMENT_CLIP_STYLE_KEY, JSON.stringify({ css: '' }))
    const liveDest2 = useStore.getState().canvas!.frames.find((f) => f.id === 'f2')!
    expect(pasteLayer(liveDest2, null)).toBe(true)
    expect(updateFrame.mock.calls[0]![1].copiedElements).toBeUndefined()
  })
})

describe('cross-frame move provenance and undo/redo', () => {
  it('sends move copiedElements for transferLayer (free & clashing ids) and moves back on undo/redo', async () => {
    const src = frameWith('f1', page('<div><p data-doop-id="mov001">A</p><p data-doop-id="cls001">B</p></div>'))
    const dest = frameWith('f2', page('<section><i data-doop-id="cls001">existing</i></section>'))
    hold(src, dest)

    /* move clashing element B from f1 into f2 */
    const pB = 'body:nth-of-type(1) > div:nth-of-type(1) > p:nth-of-type(2)'
    const section = 'body:nth-of-type(1) > section:nth-of-type(1)'
    expect(transferLayer(src, pB, dest, { selector: section, place: 'inside' })).toBe(true)
    await settle()

    /* destination saved first with move claim before source is updated */
    expect(updateFrame.mock.calls.map(([id]) => id)).toEqual(['f2', 'f1'])
    const forwardClaim = updateFrame.mock.calls[0]![1].copiedElements!
    expect(forwardClaim.reason).toBe('move')
    expect(forwardClaim.elements).toHaveLength(1)
    const movedId = forwardClaim.elements[0]!.toElementId
    expect(forwardClaim.elements[0]!.fromFrameId).toBe('f1')
    expect(forwardClaim.elements[0]!.fromElementId).toBe('cls001')
    expect(isElementId(movedId)).toBe(true)
    expect(movedId).not.toBe('cls001')
    expect(updateFrame.mock.calls[1]![1].copiedElements).toBeUndefined()

    /* undo restores f1 FIRST with move claim pointing from f2's remapped id back to f1's original id */
    updateFrame.mockClear()
    await undo()
    expect(updateFrame.mock.calls.map(([id]) => id)).toEqual(['f1', 'f2'])
    expect(updateFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [{ fromFrameId: 'f2', fromElementId: movedId, toElementId: 'cls001' }],
    })
    expect(updateFrame.mock.calls[1]![1].copiedElements).toBeUndefined()

    /* redo moves back to f2 with move claim */
    updateFrame.mockClear()
    await redo()
    expect(updateFrame.mock.calls.map(([id]) => id)).toEqual(['f2', 'f1'])
    expect(updateFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [{ fromFrameId: 'f1', fromElementId: 'cls001', toElementId: movedId }],
    })
  })

  it('sends move copiedElements for transferLayers across multiple sources', async () => {
    const s1 = frameWith('f1', page('<p data-doop-id="one001">1</p>'))
    const s2 = frameWith('f2', page('<p data-doop-id="two002">2</p>'))
    const dest = frameWith('f3', page('<section></section>'))
    hold(s1, s2, dest)
    expect(
      transferLayers(
        [
          { pressed: s1, selectors: ['body:nth-of-type(1) > p:nth-of-type(1)'] },
          { pressed: s2, selectors: ['body:nth-of-type(1) > p:nth-of-type(1)'] },
        ],
        dest,
        { selector: 'body:nth-of-type(1) > section:nth-of-type(1)', place: 'inside' },
      ),
    ).toBe(true)
    await settle()
    expect(updateFrame.mock.calls[0]![0]).toBe('f3')
    expect(updateFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [
        { fromFrameId: 'f1', fromElementId: 'one001', toElementId: 'one001' },
        { fromFrameId: 'f2', fromElementId: 'two002', toElementId: 'two002' },
      ],
    })
  })

  it('sends move copiedElements for detachLayer and on undo/redo', async () => {
    const src = frameWith('f1', page('<div><p data-doop-id="det001"><b data-doop-id="det002">B</b></p></div>'))
    hold(src)
    const p = 'body:nth-of-type(1) > div:nth-of-type(1) > p:nth-of-type(1)'
    expect(await detachLayer(src, p)).toBe(true)
    await settle()

    expect(createFrame).toHaveBeenCalledTimes(1)
    expect(createFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [
        { fromFrameId: 'f1', fromElementId: 'det001', toElementId: 'det001' },
        { fromFrameId: 'f1', fromElementId: 'det002', toElementId: 'det002' },
      ],
    })

    /* undo restores f1 first while new1 is live, then deletes new1 */
    updateFrame.mockClear()
    deleteFrame.mockClear()
    await undo()
    expect(updateFrame).toHaveBeenCalledTimes(1)
    expect(updateFrame.mock.calls[0]![0]).toBe('f1')
    expect(updateFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [
        { fromFrameId: 'new1', fromElementId: 'det001', toElementId: 'det001' },
        { fromFrameId: 'new1', fromElementId: 'det002', toElementId: 'det002' },
      ],
    })
    expect(deleteFrame.mock.calls.map(([id]) => id)).toEqual(['new1'])

    /* redo recreates standalone frame with move claim from f1 */
    createFrame.mockClear()
    await redo()
    expect(createFrame).toHaveBeenCalledTimes(1)
    expect(createFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [
        { fromFrameId: 'f1', fromElementId: 'det001', toElementId: 'det001' },
        { fromFrameId: 'f1', fromElementId: 'det002', toElementId: 'det002' },
      ],
    })
  })

  it('sends move copiedElements for groupCanvasShapes (resolving clashes) and on undo/redo', async () => {
    const a = frameWith('a', rect('data-doop-id="sh0001"'), { x: 0, y: 0, width: 100, height: 50, z: 1 })
    const c = frameWith('c', rect('data-doop-id="sh0002"'), { x: 120, y: 0, width: 100, height: 50, z: 2 })
    const b = frameWith('b', rect('data-doop-id="sh0002"'), { x: 240, y: 0, width: 100, height: 50, z: 3 })
    hold(a, c, b)

    expect(groupCanvasShapes([a, c, b], 'Group')).toBe(true)
    await settle()

    /* host 'b' is saved before 'a' and 'c' are deleted */
    expect(updateFrame).toHaveBeenCalledTimes(1)
    expect(updateFrame.mock.calls[0]![0]).toBe('b')
    const claim = updateFrame.mock.calls[0]![1].copiedElements!
    expect(claim.reason).toBe('move')
    /* c clashed with host b's sh0002 so c got a fresh id; a kept sh0001; host b itself is not listed */
    expect(claim.elements).toHaveLength(2)
    const fromC = claim.elements.find((e) => e.fromFrameId === 'c')!
    const fromA = claim.elements.find((e) => e.fromFrameId === 'a')!
    expect(fromA).toEqual({ fromFrameId: 'a', fromElementId: 'sh0001', toElementId: 'sh0001' })
    expect(fromC.fromElementId).toBe('sh0002')
    expect(isElementId(fromC.toElementId)).toBe(true)
    expect(fromC.toElementId).not.toBe('sh0002')
    expect(deleteFrame.mock.calls.map(([id]) => id)).toEqual(['a', 'c'])

    /* undo recreates 'c' and 'a' with move claims from host 'b', then restores 'b' */
    createFrame.mockClear()
    updateFrame.mockClear()
    await undo()
    expect(createFrame).toHaveBeenCalledTimes(2)
    const createdByOrigin = createFrame.mock.calls.map(([, input]) => input.copiedElements)
    expect(createdByOrigin).toContainEqual({
      reason: 'move',
      elements: [{ fromFrameId: 'b', fromElementId: fromC.toElementId, toElementId: 'sh0002' }],
    })
    expect(createdByOrigin).toContainEqual({
      reason: 'move',
      elements: [{ fromFrameId: 'b', fromElementId: 'sh0001', toElementId: 'sh0001' }],
    })

    /* redo uses the recreated frame ids as fromFrameId */
    updateFrame.mockClear()
    const restoredIds = useStore
      .getState()
      .canvas!.frames.filter((f) => f.id !== 'b')
      .map((f) => f.id)
    await redo()
    const redoClaim = updateFrame.mock.calls[0]![1].copiedElements!
    expect(redoClaim.reason).toBe('move')
    expect(redoClaim.elements.map((e) => e.fromFrameId).sort()).toEqual([...restoredIds].sort())
  })

  it('sends move copiedElements for ungroupCanvasGroup and on undo/redo', async () => {
    const a = frameWith('a', rect('data-doop-id="ug0001"'), { x: 0, y: 0, width: 100, height: 50, z: 1, name: 'Back' })
    const b = frameWith('b', rect('data-doop-id="ug0002"'), { x: 200, y: 0, width: 100, height: 50, z: 2 })
    hold(a, b)
    expect(groupCanvasShapes([a, b], 'Group')).toBe(true)
    await settle()
    clearHistory()
    createFrame.mockClear()
    updateFrame.mockClear()

    const host = useStore.getState().canvas!.frames.find((f) => f.id === 'b')!
    expect(await ungroupCanvasGroup(host)).toBe(true)
    await settle()

    expect(createFrame).toHaveBeenCalledTimes(1)
    expect(createFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [{ fromFrameId: 'b', fromElementId: 'ug0001', toElementId: 'ug0001' }],
    })
    /* host keeps front shape only, no copiedElements on host update */
    expect(updateFrame.mock.calls[0]![1].copiedElements).toBeUndefined()

    /* undo restores group in host 'b' with move claim from 'new1' before deleting 'new1' */
    updateFrame.mockClear()
    deleteFrame.mockClear()
    await undo()
    expect(updateFrame.mock.calls[0]![0]).toBe('b')
    expect(updateFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [{ fromFrameId: 'new1', fromElementId: 'ug0001', toElementId: 'ug0001' }],
    })
    expect(deleteFrame).toHaveBeenCalledWith('new1', expect.any(Number))

    /* redo recreates the ungrouped shape with move claim from 'b' */
    createFrame.mockClear()
    await redo()
    expect(createFrame).toHaveBeenCalledTimes(1)
    expect(createFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [{ fromFrameId: 'b', fromElementId: 'ug0001', toElementId: 'ug0001' }],
    })
  })

  it('omits undo move claim when the moved id was removed from the destination before undo', async () => {
    const src = frameWith('f1', page('<div><p>A</p><p data-doop-id="rm0001">B</p></div>'))
    const dest = frameWith('f2', page('<section></section>'))
    hold(src, dest)
    expect(
      transferLayer(src, 'body:nth-of-type(1) > div:nth-of-type(1) > p:nth-of-type(2)', dest, {
        selector: 'body:nth-of-type(1) > section:nth-of-type(1)',
        place: 'inside',
      }),
    ).toBe(true)
    await settle()

    /* strip the id from f2 before undoing */
    useStore.getState().patchFrameLocal('f2', { html: page('<section><p>edited</p></section>') })
    updateFrame.mockClear()
    await undo()
    expect(updateFrame.mock.calls[0]![0]).toBe('f1')
    expect(updateFrame.mock.calls[0]![1].copiedElements).toBeUndefined()
  })

  it('sends a reverse move claim to the source before rolling back a failed transferLayer or detachLayer', async () => {
    const src = frameWith('f1', page('<div><p data-doop-id="rb0001">A</p></div>'))
    const dest = frameWith('f2', page('<section></section>'))
    hold(src, dest)

    /* transferLayer: destination succeeds, source update rejects -> reverse move to f1 before rolling back f2 */
    updateFrame
      .mockResolvedValueOnce({ ...dest, html: page('<section><p data-doop-id="rb0001">A</p></section>'), updatedAt: 2 })
      .mockRejectedValueOnce(new Error('network'))
    expect(
      transferLayer(src, 'body:nth-of-type(1) > div:nth-of-type(1) > p:nth-of-type(1)', dest, {
        selector: 'body:nth-of-type(1) > section:nth-of-type(1)',
        place: 'inside',
      }),
    ).toBe(true)
    await settle()
    expect(updateFrame.mock.calls.map(([id]) => id)).toEqual(['f2', 'f1', 'f1', 'f2'])
    expect(updateFrame.mock.calls[2]![1]).toEqual({
      copiedElements: {
        reason: 'move',
        elements: [{ fromFrameId: 'f2', fromElementId: 'rb0001', toElementId: 'rb0001' }],
      },
    })

    /* detachLayer: create succeeds, source update rejects -> reverse move to f1 before deleting new1 */
    updateFrame.mockClear()
    deleteFrame.mockClear()
    createFrame.mockClear()
    const order: string[] = []
    updateFrame
      .mockImplementationOnce(() => {
        order.push('remove-src')
        return Promise.reject(new Error('network'))
      })
      .mockImplementationOnce((id, patch) => {
        order.push(`reverse:${id}`)
        return Promise.resolve({ ...src, ...patch, updatedAt: ++version } as Frame)
      })
    deleteFrame.mockImplementationOnce((id) => {
      order.push(`delete:${id}`)
      return Promise.resolve()
    })
    hold(src)
    expect(await detachLayer(src, 'body:nth-of-type(1) > div:nth-of-type(1) > p:nth-of-type(1)')).toBe(true)
    await settle()
    expect(order).toEqual(['remove-src', 'reverse:f1', 'delete:new1'])
    expect(updateFrame.mock.calls[1]![1]).toEqual({
      copiedElements: {
        reason: 'move',
        elements: [{ fromFrameId: 'new1', fromElementId: 'rb0001', toElementId: 'rb0001' }],
      },
    })
  })

  it('restores moved links when reversing a partially failed transfer undo', async () => {
    const src = frameWith('f1', page('<div><p data-doop-id="pt0001">A</p></div>'))
    const dest = frameWith('f2', page('<section></section>'))
    hold(src, dest)

    expect(
      transferLayer(src, 'body:nth-of-type(1) > div:nth-of-type(1) > p:nth-of-type(1)', dest, {
        selector: 'body:nth-of-type(1) > section:nth-of-type(1)',
        place: 'inside',
      }),
    ).toBe(true)
    await settle()

    /* undo restores f1 (moving pt0001 from f2 -> f1), then fails to revert f2 */
    updateFrame.mockClear()
    updateFrame
      .mockResolvedValueOnce({ ...src, updatedAt: ++version } as Frame)
      .mockRejectedValueOnce(new Error('f2 conflict'))
    await undo()
    expect(updateFrame.mock.calls.map(([id]) => id)).toEqual(['f1', 'f2'])
    expect(updateFrame.mock.calls[0]![1].copiedElements).toEqual({
      reason: 'move',
      elements: [{ fromFrameId: 'f2', fromElementId: 'pt0001', toElementId: 'pt0001' }],
    })

    /* redoing the partial entry reverts f1: must send reverse move f1 -> f2 to f2 strictly before reverting f1 */
    updateFrame.mockClear()
    const order: string[] = []
    updateFrame.mockImplementation((id, patch) => {
      order.push(`${id}:${patch.copiedElements ? 'claim' : 'html'}`)
      return Promise.resolve({ ...frameWith(id, ''), ...patch, updatedAt: ++version } as Frame)
    })
    await redo()
    expect(order).toEqual(['f2:claim', 'f1:html'])
    expect(updateFrame.mock.calls[0]![1]).toEqual({
      copiedElements: {
        reason: 'move',
        elements: [{ fromFrameId: 'f1', fromElementId: 'pt0001', toElementId: 'pt0001' }],
      },
    })
  })
})
