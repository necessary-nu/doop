import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { extensions, type ServerExtension } from '../server/extensions.ts'
import {
  captureTools,
  integrationTools,
  LISTING_HELPERS,
  packageToolRefusal,
  parametersOf,
  toolProblems,
  type IntegrationTool,
} from '../server/integrationTools.ts'

vi.mock('../server/db/persist.ts', () => ({ saveCanvas: () => {}, saveFrame: () => {}, saveActivity: () => {} }))

/**
 * The recorder an integration's registerMcpTools runs against, and the rules its tools are held to before a package
 * loads (server/integrationTools.ts; spec: .context/specs/integration-packages.md, MCP tools).
 */

const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const answer = () => ({ content: [{ type: 'text' as const, text: 'ok' }] })

function extensionRegistering(register: (server: McpServer) => unknown, id = 'sample'): ServerExtension {
  return { id, registerMcpTools: (server) => register(server) as void }
}

function tool(name: string, config: IntegrationTool['config'] = { title: name, annotations: ANNOTATIONS }) {
  return { extension: 'sample', name, config, callback: answer }
}

describe('capturing an integration’s tools', () => {
  it('keeps each tool as registerTool was given it', () => {
    const callback = vi.fn(answer)
    const config = { title: 'Notes', description: 'Read notes', annotations: ANNOTATIONS, inputSchema: {} }
    const tools = captureTools(
      extensionRegistering((server) => server.registerTool('notes', config, callback)),
      LISTING_HELPERS,
    )
    expect(tools).toEqual([{ extension: 'sample', name: 'notes', config, callback }])
    expect(callback).not.toHaveBeenCalled()
  })

  it('hands the registration the helpers it is captured with', () => {
    const seen: unknown[] = []
    captureTools({ id: 'sample', registerMcpTools: (_server, helpers) => void seen.push(helpers) }, LISTING_HELPERS)
    expect(seen).toEqual([LISTING_HELPERS])
  })

  it.each([
    [
      'a prompt',
      (server: McpServer) => server.registerPrompt('p', {}, () => ({ messages: [] })),
      'server.registerPrompt',
    ],
    ['the low-level server', (server: McpServer) => server.server.setRequestHandler, 'server.server'],
    [
      'what registerTool answers',
      (server: McpServer) => server.registerTool('t', {}, answer).disable(),
      "the registered tool's disable",
    ],
  ])('refuses %s', (_what, register, used) => {
    expect(() => captureTools(extensionRegistering(register), LISTING_HELPERS)).toThrow(
      `an integration's tools are registered with registerTool alone, and it used ${used}`,
    )
  })

  it('refuses a registration that answers a promise, and the tools it registers after', async () => {
    let release = () => {}
    const late = new Promise<void>((resolve) => (release = resolve))
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const register = async (server: McpServer) => {
        await late
        server.registerTool('late', { title: 'Late', annotations: ANNOTATIONS }, answer)
      }
      expect(() => captureTools(extensionRegistering(register), LISTING_HELPERS)).toThrow(/it used a promise/)
      release()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('passes on what the registration throws', () => {
    const register = () => {
      throw new Error('no account configured')
    }
    expect(() => captureTools(extensionRegistering(register), LISTING_HELPERS)).toThrow('no account configured')
  })
})

describe('reading a tool’s parameters', () => {
  it('takes a shape or an object schema of Doop’s zod, and an empty object for no input', () => {
    expect(parametersOf({ inputSchema: { id: z.string() } })?.shape).toHaveProperty('id')
    const object = z.object({ id: z.string() })
    expect(parametersOf({ inputSchema: object })).toBe(object)
    expect(parametersOf({})?.shape).toEqual({})
  })

  it('takes nothing a run could not be shown', () => {
    for (const inputSchema of [z.string(), { type: 'object', properties: {} }, { id: { type: 'string' } }])
      expect(parametersOf({ inputSchema })).toBeNull()
  })
})

describe('the rules a package’s tools are held to', () => {
  const taken = new Map([
    ['get_canvas', "Doop's"],
    ['get_linear_issue', "the linear integration's"],
  ])

  it('passes a titled, annotated tool with Doop’s zod for its parameters', () => {
    expect(toolProblems([tool('notes', { title: 'Notes', annotations: ANNOTATIONS, inputSchema: {} })], taken)).toEqual(
      [],
    )
  })

  it('says every problem', () => {
    expect(
      toolProblems(
        [
          tool('get_canvas'),
          tool('get_linear_issue'),
          tool('notes'),
          tool('notes'),
          tool('bad name!'),
          tool('untitled', { annotations: ANNOTATIONS }),
          tool('unhinted', { title: 'Unhinted', annotations: { readOnlyHint: true } }),
          tool('contrary', { title: 'Contrary', annotations: { ...ANNOTATIONS, destructiveHint: true } }),
          tool('foreign', { title: 'Foreign', annotations: ANNOTATIONS, inputSchema: { type: 'object' } }),
        ],
        taken,
      ),
    ).toEqual([
      "the tool name get_canvas is already Doop's",
      "the tool name get_linear_issue is already the linear integration's",
      'the tool notes is registered twice',
      'the tool name "bad name!" is not 1 to 64 letters, digits, underscores or dashes',
      'the tool untitled has no title',
      'the tool unhinted does not set destructiveHint, openWorldHint',
      'the tool contrary is read-only and destructive at once',
      'the tool foreign takes an inputSchema that is not a shape or object schema of doop.zod',
    ])
  })

  it('words a package’s refusal for its status', () => {
    const untitled = extensionRegistering((server) => server.registerTool('x', { annotations: ANNOTATIONS }, answer))
    expect(packageToolRefusal(untitled, taken)).toBe('its MCP tools are refused: the tool x has no title')
    const prompt = extensionRegistering((server) => server.registerPrompt('p', {}, () => ({ messages: [] })))
    expect(packageToolRefusal(prompt, taken)).toBe(
      "registerMcpTools failed: an integration's tools are registered with registerTool alone, and it used server.registerPrompt",
    )
    expect(packageToolRefusal({ id: 'none' }, taken)).toBeUndefined()
  })
})

describe('every extension’s tools for one surface', () => {
  const added: ServerExtension[] = []
  afterEach(() => {
    extensions.splice(extensions.length - added.length, added.length)
    added.length = 0
  })
  const add = (...extension: ServerExtension[]) => {
    added.push(...extension)
    extensions.push(...extension)
  }

  it('leaves out an extension that throws and a name already taken, and keeps the rest', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    add(
      extensionRegistering(() => {
        throw new Error('broken')
      }, 'broken'),
      extensionRegistering((server) => {
        server.registerTool('get_canvas', { title: 'Mine', annotations: ANNOTATIONS }, answer)
        server.registerTool('sample_notes', { title: 'Notes', annotations: ANNOTATIONS }, answer)
      }),
    )
    const names = integrationTools(LISTING_HELPERS, ['get_canvas']).map((entry) => entry.name)
    expect(names).toContain('sample_notes')
    expect(names).not.toContain('get_canvas')
    expect(names).toEqual(expect.arrayContaining(['get_linear_issue', 'import_storybook']))
    expect(error).toHaveBeenCalledWith("[integrations] broken's MCP tools left out: broken")
    error.mockRestore()
  })
})
