// @vitest-environment happy-dom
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
const { composeFrame, composeFramesThrough, frameSource } = await import('../src/lib/frameCompose')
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
    useStore.setState({ canvas: { id: 'c', tokens: [INK] } as ClientCanvas })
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

  it('leaves out a hook that throws or does not answer a document, and says so once per package and hook', () => {
    const throwing: FrameCompose = {
      ...marking('t', seen),
      apply: () => {
        throw new Error('apply broke')
      },
      strip: () => 42 as unknown as string,
    }
    composeFramesThrough(() => [
      { id: 'thrower', compose: throwing },
      { id: 'alpha', compose: marking('a', seen) },
    ])
    expect(composeFrame(SOURCE, 'f')).toMatch(/<!--a--><\/body>/)
    composeFrame(SOURCE, 'f')
    const composed = composeFrame(SOURCE, 'f')
    expect(frameSource(composed, 'f')).toBe(SOURCE)
    frameSource(composed, 'f')
    const said = errors.mock.calls.map(([line]) => String(line))
    expect(said).toEqual(['[integrations] thrower compose failed:', '[integrations] thrower strip failed:'])
  })
})
