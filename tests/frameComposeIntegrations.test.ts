// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { DesignToken } from '../shared/designTokens'
import { DOOP_ATTR } from '../shared/doopAttrs'
import type { ClientCanvas } from '../shared/types'
import type { FrameCompose } from '../src/integrations'

/* The browser's composition of a frame (src/lib/frameCompose.ts; spec: integration packages,
   Frame pipeline): the integrations' parts go in after the canvas's, in the order the page has
   the integrations, never into a document still streaming in, and come out again the last one's
   first, ahead of the canvas's blocks. A hook that fails is left out and said once. */

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
const { composeFrame, composeFramesThrough, frameSource, IntegrationStripError, useComposedFrame } =
  await import('../src/lib/frameCompose')
const { useStore } = await import('../src/lib/store')

const INK: DesignToken = { name: '--ink', type: 'color', value: 'red', order: 1, updatedAt: 0, updatedBy: 'Tester' }
const SOURCE = '<html><head></head><body><h1 style="color:var(--ink)">Title</h1></body></html>'

/** A package that adds its mark at the end of the body, noting what each hook was handed. */
function marking(mark: string, seen: string[], data: unknown = { mark }): FrameCompose {
  const comment = `<!--${mark}-->`
  return {
    frameData: (frameId) => (frameId === 'f' ? data : undefined),
    subscribe: () => () => {},
    apply: (html) => {
      seen.push(`apply ${mark}: ${html}`)
      return html.includes(comment) ? html : html.replace('</body>', `${comment}</body>`)
    },
    strip: (html, frameId) => {
      seen.push(`strip ${mark} ${frameId}: ${html}`)
      return html.replace(comment, '')
    },
  }
}

describe('composing a frame with the integrations', () => {
  let seen: string[]
  let errors: MockInstance<typeof console.error>

  beforeEach(() => {
    seen = []
    errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    useStore.setState({ canvas: { id: 'c', tokens: [INK] } as ClientCanvas, streams: {} })
  })

  afterEach(() => {
    composeFramesThrough(() => [])
    errors.mockRestore()
  })

  it('puts each part in after the canvas’s, in the order the integrations are listed', () => {
    composeFramesThrough(() => [
      { id: 'linear' },
      { id: 'alpha', compose: marking('a', seen) },
      { id: 'beta', compose: marking('b', seen) },
    ])
    const composed = composeFrame(SOURCE, 'f')
    expect(composed).toContain(DOOP_ATTR.tokens)
    expect(composed).toMatch(/<!--a--><!--b--><\/body>/)
    /* the first package was handed the canvas's composition */
    expect(seen[0]).toContain(DOOP_ATTR.tokens)
    expect(seen[1]).toContain('<!--a-->')
  })

  it('composes nothing of a package without data for the frame, nor into a document still streaming in', () => {
    composeFramesThrough(() => [{ id: 'alpha', compose: marking('a', seen) }])
    expect(composeFrame(SOURCE, 'other')).not.toContain('<!--a-->')
    const partial = composeFrame(SOURCE, 'f', { partial: true })
    expect(partial).toContain(DOOP_ATTR.tokens)
    expect(partial).not.toContain('<!--a-->')
    expect(seen).toEqual([])
  })

  it('composes no package’s part into a frame streaming in, wherever the document is composed', async () => {
    composeFramesThrough(() => [{ id: 'alpha', compose: marking('a', seen) }])
    const agent = { name: 'Claude', color: '#e5533c' }
    /* the room said an agent is streaming into the frame (or playing back its write) */
    useStore.setState({ streams: { f: agent } })
    /* the HTML download, a client-drawn export, a drag's preview */
    expect(composeFrame(SOURCE, 'f')).not.toContain('<!--a-->')
    /* the prototype player's screen */
    const shown: string[] = []
    function Screen() {
      shown.push(useComposedFrame(SOURCE, 'f').html)
      return null
    }
    const root = createRoot(document.createElement('div'))
    await act(async () => root.render(createElement(Screen)))
    expect(shown.at(-1)).not.toContain('<!--a-->')
    /* once it ends, the whole document gets every part */
    await act(async () => useStore.setState({ streams: {} }))
    expect(shown.at(-1)).toMatch(/<!--a--><\/body>/)
    expect(composeFrame(SOURCE, 'f')).toMatch(/<!--a--><\/body>/)
    await act(async () => root.unmount())
  })

  it('takes the parts out the last one’s first, then the canvas’s blocks', () => {
    composeFramesThrough(() => [
      { id: 'alpha', compose: marking('a', seen) },
      { id: 'beta', compose: marking('b', seen) },
    ])
    const composed = composeFrame(SOURCE, 'f')
    seen.length = 0
    expect(frameSource(composed, 'f')).toBe(SOURCE)
    expect(seen.map((line) => line.split(':')[0])).toEqual(['strip b f', 'strip a f'])
    /* the last package was handed the document as composed, the canvas's blocks still in */
    expect(seen[0]).toContain(DOOP_ATTR.tokens)
    expect(seen[0]).toContain('<!--a--><!--b-->')
  })

  it('leaves out a part that adds, removes or moves an element of the body, and says so once', () => {
    const wrapping: FrameCompose = {
      ...marking('w', seen),
      apply: (html) => html.replace(/<h1[^>]*>Title<\/h1>/, (heading) => `<div>${heading}</div>`),
    }
    composeFramesThrough(() => [
      { id: 'wrapping', compose: wrapping },
      { id: 'alpha', compose: marking('a', seen) },
    ])
    const composed = composeFrame(SOURCE, 'f')
    expect(composed).not.toContain('<div>')
    expect(composed).toMatch(/<!--a--><\/body>/)
    composeFrame(SOURCE, 'f')
    expect(errors.mock.calls.map(([line]) => String(line))).toEqual([
      "[integrations] wrapping compose.apply added, removed or moved elements in a frame's body: its part is left out of that document",
    ])
  })

  it('leaves out an apply that throws or does not answer a document, and says so once per package', () => {
    const throwing: FrameCompose = {
      ...marking('t', seen),
      apply: () => {
        throw new Error('apply broke')
      },
    }
    composeFramesThrough(() => [
      { id: 'thrower', compose: throwing },
      { id: 'alpha', compose: marking('a', seen) },
    ])
    expect(composeFrame(SOURCE, 'f')).toMatch(/<!--a--><\/body>/)
    composeFrame(SOURCE, 'f')
    const composed = composeFrame(SOURCE, 'f')
    expect(frameSource(composed, 'f')).toBe(SOURCE)
    const said = errors.mock.calls.map(([line]) => String(line))
    expect(said).toEqual(['[integrations] thrower compose.apply failed:'])
  })

  it('refuses a save whose strip fails rather than send the part, and logs it', () => {
    const mute: FrameCompose = { ...marking('m', seen), strip: () => 42 as unknown as string }
    composeFramesThrough(() => [{ id: 'mute', compose: mute }])
    const composed = composeFrame(SOURCE, 'f')
    expect(() => frameSource(composed, 'f')).toThrow(IntegrationStripError)
    expect(() => frameSource(composed, 'f')).toThrow('Not saved: the mute integration could not take its part out')
    expect(errors.mock.calls.map(([line]) => String(line))).toEqual([
      '[integrations] mute strip failed; the save was refused:',
    ])
  })
})
