import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { extensions, type IntegrationToolRegistry, type ServerExtension } from '../server/extensions.ts'
import {
  captureTools,
  integrationTools,
  LISTING_HELPERS,
  packageToolRefusal,
  parametersOf,
  resultsOf,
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

/** The server as a package written in plain JavaScript uses it, the types unchecked: what the recorder and the rules
 *  are there for. */
const untyped = (server: IntegrationToolRegistry) => server as unknown as McpServer

function extensionRegistering(register: (server: McpServer) => unknown, id = 'sample'): ServerExtension {
  return { id, registerMcpTools: (server) => register(untyped(server)) as void }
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

describe('reading a tool’s structured answer', () => {
  it('takes none, or a shape or an object schema of Doop’s zod', () => {
    expect(resultsOf({})).toBeUndefined()
    expect(resultsOf({ outputSchema: { id: z.string() } })?.shape).toHaveProperty('id')
    const object = z.object({ id: z.string() })
    expect(resultsOf({ outputSchema: object })).toBe(object)
  })

  it('takes nothing MCP could not list or check', () => {
    for (const outputSchema of [
      z.string(),
      { type: 'object', properties: {} },
      { id: { type: 'string' } },
      { when: z.date() },
      z.object({ big: z.bigint() }),
    ])
      expect(resultsOf({ outputSchema }), JSON.stringify(outputSchema)).toBeNull()
  })
})

describe('the rules a package’s tools are held to', () => {
  const taken = new Map([
    ['get_canvas', "Doop's"],
    ['get_linear_issue', "the linear integration's"],
  ])

  it('passes a titled, annotated tool with Doop’s zod for its parameters', () => {
    expect(
      toolProblems([tool('sample_notes', { title: 'Notes', annotations: ANNOTATIONS, inputSchema: {} })], taken),
    ).toEqual([])
  })

  it('rejects non-string titles and descriptions without throwing', () => {
    expect(
      toolProblems(
        [
          tool('sample_num_title', { title: 42 as unknown as string, annotations: ANNOTATIONS }),
          tool('sample_bad_desc', { title: 'Ok', description: 42 as unknown as string, annotations: ANNOTATIONS }),
          tool('sample_null_desc', { title: 'Ok', description: null as unknown as string, annotations: ANNOTATIONS }),
        ],
        taken,
      ),
    ).toEqual([
      'the tool sample_num_title has no title',
      'the tool sample_bad_desc has a description that is not a string',
      'the tool sample_null_desc has a description that is not a string',
    ])
  })

  it('snapshots config properties in captureTools and caches validated schemas', () => {
    const schemaShape = { id: z.string() }
    const outputShape = { ok: z.boolean() }
    const annotations = { ...ANNOTATIONS }
    const config = {
      title: 'Notes',
      description: 'Read notes',
      annotations,
      inputSchema: schemaShape,
      outputSchema: outputShape,
      _meta: { version: 1 } as Record<string, unknown>,
    }
    const [captured] = captureTools(
      extensionRegistering((server) => server.registerTool('sample_notes', config, answer)),
      LISTING_HELPERS,
    )
    /* mutating the caller's objects after registration cannot bypass validation */
    config.title = ''
    config.description = 123 as unknown as string
    annotations.readOnlyHint = false
    ;(schemaShape as Record<string, unknown>).when = z.date()
    ;(outputShape as Record<string, unknown>).when = z.date()
    ;(config._meta as Record<string, unknown>).version = 2

    expect(toolProblems([captured!], taken)).toEqual([])
    expect(captured!.config.title).toBe('Notes')
    expect(captured!.config.description).toBe('Read notes')
    expect(captured!.config.annotations?.readOnlyHint).toBe(true)
    expect(captured!.config._meta).toEqual({ version: 1 })

    /* precomputed schemas are cached on the snapshotted config (same ZodObject instance returned on each read) */
    const firstInput = parametersOf(captured!.config)
    expect(firstInput?.shape).toHaveProperty('id')
    expect(parametersOf(captured!.config)).toBe(firstInput)
    const firstOutput = resultsOf(captured!.config)
    expect(firstOutput?.shape).toHaveProperty('ok')
    expect(resultsOf(captured!.config)).toBe(firstOutput)
  })

  it('isolates a throwing getter on one tool during toolProblems and packageToolRefusal', () => {
    const brokenConfig = {
      get title(): string {
        throw new Error('getter blew up')
      },
      annotations: ANNOTATIONS,
    }
    expect(toolProblems([tool('sample_broken', brokenConfig), tool('sample_good')], taken)).toEqual(['getter blew up'])
    const ext = extensionRegistering((server) => {
      server.registerTool('sample_broken', brokenConfig, answer)
      server.registerTool('sample_good', { title: 'Good', annotations: ANNOTATIONS }, answer)
    })
    expect(packageToolRefusal(ext, taken)).toEqual({
      reason: 'its MCP tools are refused: getter blew up',
      shown: 'its MCP tools are refused: getter blew up',
    })
  })

  it('says every problem', () => {
    expect(
      toolProblems(
        [
          tool('sample_notes'),
          tool('sample_notes'),
          tool('sample_bad name!'),
          tool('sample_untitled', { annotations: ANNOTATIONS }),
          tool('sample_unhinted', { title: 'Unhinted', annotations: { readOnlyHint: true } }),
          tool('sample_contrary', { title: 'Contrary', annotations: { ...ANNOTATIONS, destructiveHint: true } }),
          tool('sample_foreign', { title: 'Foreign', annotations: ANNOTATIONS, inputSchema: { type: 'object' } }),
          tool('sample_dated', { title: 'Dated', annotations: ANNOTATIONS, inputSchema: { when: z.date() } }),
          tool('sample_described', { title: 'Described', annotations: ANNOTATIONS, outputSchema: { type: 'object' } }),
          tool('sample_answers_when', { title: 'When', annotations: ANNOTATIONS, outputSchema: { at: z.date() } }),
        ],
        taken,
      ),
    ).toEqual([
      'the tool sample_notes is registered twice',
      'the tool name "sample_bad name!" is not 1 to 64 letters, digits, underscores or dashes',
      'the tool sample_untitled has no title',
      'the tool sample_unhinted does not set destructiveHint, openWorldHint',
      'the tool sample_contrary is read-only and destructive at once',
      'the tool sample_foreign takes an inputSchema that is not a shape or object schema of doop.zod, or that JSON Schema cannot say',
      'the tool sample_dated takes an inputSchema that is not a shape or object schema of doop.zod, or that JSON Schema cannot say',
      'the tool sample_described takes an outputSchema that is not a shape or object schema of doop.zod, or that JSON Schema cannot say',
      'the tool sample_answers_when takes an outputSchema that is not a shape or object schema of doop.zod, or that JSON Schema cannot say',
    ])
  })

  it('holds a package’s tool names to its id and an underscore, which no other package can take', () => {
    expect(toolProblems([tool('notes'), tool('sample'), tool('sample_'), tool('samples_notes')], taken)).toEqual([
      'the tool name notes does not start with sample_, its package’s id and an underscore',
      'the tool name sample does not start with sample_, its package’s id and an underscore',
      'the tool name sample_ does not start with sample_, its package’s id and an underscore',
      'the tool name samples_notes does not start with sample_, its package’s id and an underscore',
    ])
    /* a built-in keeps the names it had */
    const linear = { ...tool('get_linear_issue'), extension: 'linear' }
    expect(toolProblems([linear], new Map())).toEqual([])
  })

  it('says a name taken by Doop or an extension before it', () => {
    const getter = (name: string) => ({ ...tool(name), extension: 'get' })
    expect(toolProblems([getter('get_canvas'), getter('get_linear_issue'), getter('get_weather')], taken)).toEqual([
      "the tool name get_canvas is already Doop's",
      "the tool name get_linear_issue is already the linear integration's",
    ])
  })

  it('words a package’s refusal for its status, its own error for admins alone', () => {
    const untitled = extensionRegistering((server) =>
      server.registerTool('sample_x', { annotations: ANNOTATIONS }, answer),
    )
    const noTitle = 'its MCP tools are refused: the tool sample_x has no title'
    expect(packageToolRefusal(untitled, taken)).toEqual({ reason: noTitle, shown: noTitle })
    const prompt = extensionRegistering((server) => server.registerPrompt('p', {}, () => ({ messages: [] })))
    const promptRefused =
      "registerMcpTools failed: an integration's tools are registered with registerTool alone, and it used server.registerPrompt"
    expect(packageToolRefusal(prompt, taken)).toEqual({ reason: promptRefused, shown: promptRefused })
    const throwing = extensionRegistering(() => {
      throw new Error('cannot read /srv/doop/secrets.json')
    })
    expect(packageToolRefusal(throwing, taken)).toEqual({
      reason: 'registerMcpTools failed: cannot read /srv/doop/secrets.json',
      shown: 'registerMcpTools failed',
    })
    expect(packageToolRefusal({ id: 'none' }, taken)).toBeUndefined()
  })

  it('loads a package whose tool a newer Doop took, leaving only that tool out, and says so once', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const getter = extensionRegistering((server) => {
      server.registerTool('get_canvas', { title: 'Canvas weather', annotations: ANNOTATIONS }, answer)
      server.registerTool('get_weather', { title: 'Weather', annotations: ANNOTATIONS }, answer)
    }, 'get')
    expect(packageToolRefusal(getter, taken)).toBeUndefined()
    expect(packageToolRefusal(getter, taken)).toBeUndefined()
    expect(error.mock.calls).toEqual([
      ["[integrations] get's MCP tool get_canvas left out: the tool name get_canvas is already Doop's"],
    ])
    error.mockRestore()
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

  /* a registration may register tools only for some callers, which a check as the package loads never sees */
  const signedIn = { ...LISTING_HELPERS, ownerId: 'kevin' }

  it('holds every tool to every rule as it is offered, leaving out each one that breaks one, said once', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    add(
      {
        id: 'sample',
        registerMcpTools(registry, helpers) {
          const server = untyped(registry)
          server.registerTool('sample_listed', { title: 'Listed', annotations: ANNOTATIONS }, answer)
          if (!helpers.ownerId) return
          server.registerTool('sample_untitled', { annotations: ANNOTATIONS }, answer)
          server.registerTool('unprefixed', { title: 'Unprefixed', annotations: ANNOTATIONS }, answer)
          server.registerTool('sample_unhinted', { title: 'Unhinted', annotations: { readOnlyHint: true } }, answer)
          server.registerTool(
            'sample_contrary',
            { title: 'Contrary', annotations: { ...ANNOTATIONS, destructiveHint: true } },
            answer,
          )
          server.registerTool(
            'sample_dated',
            { title: 'Dated', annotations: ANNOTATIONS, inputSchema: { when: z.date() } },
            answer,
          )
          server.registerTool('sample_listed', { title: 'Again', annotations: ANNOTATIONS }, answer)
          server.registerTool('sample_kept', { title: 'Kept', annotations: ANNOTATIONS }, answer)
        },
      },
      /* a package named so that its prefix reaches a built-in's tool */
      extensionRegistering(
        (server) => server.registerTool('get_linear_issue', { title: 'Mine', annotations: ANNOTATIONS }, answer),
        'get',
      ),
    )
    const offered = () => integrationTools(signedIn, ['get_canvas']).filter((tool) => tool.extension !== 'linear')
    const names = offered().map((tool) => tool.name)
    expect(
      names.filter((name) => !['import_storybook', 'list_storybook_components', 'sync_storybook'].includes(name)),
    ).toEqual(['sample_listed', 'sample_kept'])
    expect(offered().find((tool) => tool.name === 'sample_listed')?.config.title).toBe('Listed')
    expect(error.mock.calls.map(([line]) => line)).toEqual([
      "[integrations] sample's MCP tool sample_untitled left out: the tool sample_untitled has no title",
      "[integrations] sample's MCP tool unprefixed left out: the tool name unprefixed does not start with sample_, its package’s id and an underscore",
      "[integrations] sample's MCP tool sample_unhinted left out: the tool sample_unhinted does not set destructiveHint, openWorldHint",
      "[integrations] sample's MCP tool sample_contrary left out: the tool sample_contrary is read-only and destructive at once",
      "[integrations] sample's MCP tool sample_dated left out: the tool sample_dated takes an inputSchema that is not a shape or object schema of doop.zod, or that JSON Schema cannot say",
      "[integrations] sample's MCP tool sample_listed left out: the tool sample_listed is registered twice",
      "[integrations] get's MCP tool get_linear_issue left out: the tool name get_linear_issue is already the linear integration's",
    ])
    error.mockRestore()
  })

  it('checks a package as it loads with the tools it registers for an account too', () => {
    const conditional: ServerExtension = {
      id: 'sample',
      registerMcpTools(server, helpers) {
        server.registerTool('sample_listed', { title: 'Listed', annotations: ANNOTATIONS }, answer)
        if (helpers.ownerId) untyped(server).registerTool('sample_mine', { annotations: ANNOTATIONS }, answer)
      },
    }
    const refused = 'its MCP tools are refused: the tool sample_mine has no title'
    expect(packageToolRefusal(conditional, new Map())).toEqual({ reason: refused, shown: refused })
  })

  it('logs a failing registerMcpTools once per extension even when error messages vary per request', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    let n = 0
    add(
      extensionRegistering(() => {
        throw new Error(`request failure #${++n}`)
      }, 'flaky'),
    )
    integrationTools(LISTING_HELPERS, [])
    integrationTools(LISTING_HELPERS, [])
    integrationTools(LISTING_HELPERS, [])
    expect(error.mock.calls.filter(([line]) => String(line).includes("flaky's MCP tools left out"))).toEqual([
      ["[integrations] flaky's MCP tools left out: request failure #1"],
    ])
    error.mockRestore()
  })
})
