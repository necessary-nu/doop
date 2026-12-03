import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { extensionProblems, extensions, type ServerExtension } from '../server/extensions.ts'

vi.mock('../server/db/persist.ts', () => ({ saveCanvas: () => {}, saveFrame: () => {}, saveActivity: () => {} }))

/* What a package's extension is refused for as it loads (spec: integration packages, Server
   loading), beyond its MCP tools: the built-ins are held to the same rules here. */

describe('extensionProblems', () => {
  it('finds nothing wrong with the built-ins', () => {
    for (const extension of extensions) expect(extensionProblems(extension), extension.id).toEqual([])
  })

  it('refuses an HTML-free route pattern that keeps its place between tests', () => {
    const sticky: ServerExtension = {
      id: 'sticky',
      htmlFreeCanvasRoutes: [
        ['GET', /^\/state$/],
        ['GET', /^\/export$/g],
        ['POST', /^\/sync$/y],
        ['GET', '/plain' as unknown as RegExp],
      ],
    }
    expect(extensionProblems(sticky)).toEqual([
      'htmlFreeCanvasRoutes pattern /^\\/export$/g has the g flag',
      'htmlFreeCanvasRoutes pattern /^\\/sync$/y has the y flag',
      'htmlFreeCanvasRoutes entry 4 is not a method and a RegExp',
    ])
  })

  it('refuses an automation step with nothing to run it', () => {
    const automationStep = { schema: z.object({}) }
    expect(extensionProblems({ id: 'half', automationStep })).toEqual([
      'automationStep has no runAutomationAction to run it',
    ])
    expect(
      extensionProblems({ id: 'whole', automationStep, runAutomationAction: async () => ({ summary: '' }) }),
    ).toEqual([])
  })
})
