import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { frameSummary } from './canvasOverview.ts'
import { extensions, type McpToolHelpers, type McpToolResult, type ServerExtension } from './extensions.ts'
import { agentName, err, text, textWithNudge } from './toolHelpers.ts'

/**
 * The MCP tools an integration registers (`ServerExtension.registerMcpTools`), captured: its registration runs
 * against a recorder standing in for the McpServer, which keeps each `registerTool` and refuses everything else.
 *
 * A tool's callback closes over the helpers it was registered with, and those carry who is calling, so tools are
 * captured where they are used, with that use's helpers: once per MCP request (server/mcp.ts registers the capture
 * on the server it builds for the request), once per Doop Agent run (server/residentIntegrationTools.ts), and once at boot with `LISTING_HELPERS`, whose tools are never called, to
 * check a package before it loads (server/integrationLoader.ts). Capturing once at boot for every use would need
 * helpers that look the caller up as a tool runs, which a registration reading `helpers.ownerId` once (Storybook
 * destructures it) would get wrong without a sound. Spec: .context/specs/integration-packages.md, MCP tools.
 */

/** A tool's registration, as `registerTool` is given it. */
export interface ToolConfig {
  title?: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
  annotations?: ToolAnnotations
  _meta?: Record<string, unknown>
}

export interface IntegrationTool {
  /** the id of the extension that registered it */
  extension: string
  name: string
  config: ToolConfig
  /** called as MCP calls it: `(args, extra)`, or `(extra)` alone for a tool without an input schema */
  callback: (...args: unknown[]) => McpToolResult | Promise<McpToolResult>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** `extension`'s tools as its `registerMcpTools` registers them with `helpers`. Throws what the registration threw,
 *  or why the recorder refused it: anything on the server but `registerTool`, anything on what that answers, a
 *  registration answering a promise (its tools must be registered before it returns). */
export function captureTools(extension: ServerExtension, helpers: McpToolHelpers): IntegrationTool[] {
  const register = extension.registerMcpTools
  if (!register) return []
  const tools: IntegrationTool[] = []
  let open = true
  const refuse = (used: string): never => {
    throw new Error(`an integration's tools are registered with registerTool alone, and it used ${used}`)
  }
  /* what the SDK's registerTool answers (enable, disable, update, remove) is not the integration's to use. It is
     not a promise either: a registration written `(server) => server.registerTool(…)` answers it, and is asked */
  const registeredTool = new Proxy(
    {},
    {
      get: (_target, key) =>
        typeof key === 'symbol' || key === 'then' ? undefined : refuse(`the registered tool's ${key}`),
    },
  )
  const registerTool = (name: unknown, config: unknown, callback: unknown) => {
    if (!open) refuse('registerTool after registerMcpTools returned')
    if (typeof name !== 'string') throw new Error('registerTool was given no tool name')
    if (typeof callback !== 'function') throw new Error(`registerTool was given no callback for ${name}`)
    tools.push({
      extension: extension.id,
      name,
      config: isRecord(config) ? config : {},
      callback: callback as IntegrationTool['callback'],
    })
    return registeredTool
  }
  const server = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'registerTool' ? registerTool : typeof key === 'symbol' ? undefined : refuse(`server.${key}`),
    },
  ) as McpServer
  try {
    const answered: unknown = register.call(extension, server, helpers)
    if (isRecord(answered) && typeof answered.then === 'function') {
      /* its later registerTool calls are refused: kept from going unhandled */
      Promise.resolve(answered).catch(() => {})
      refuse('a promise (registerMcpTools registers every tool before it returns)')
    }
  } finally {
    open = false
  }
  return tools
}

/** A tool's parameters as one zod object: a shape or an object schema of Doop's zod, an empty one when it takes no
 *  input, and null for anything else (another zod, a schema that is not an object), which a Doop Agent run cannot
 *  be shown. */
export function parametersOf(config: ToolConfig): z.AnyZodObject | null {
  const schema = config.inputSchema
  if (schema === undefined) return z.object({})
  if (schema instanceof z.ZodObject) return schema
  if (schema instanceof z.ZodType || !isRecord(schema)) return null
  const fields = Object.values(schema)
  return fields.every((field) => field instanceof z.ZodType) ? z.object(schema as z.ZodRawShape) : null
}

/** The tool names MCP and every model API a Doop Agent runs on accept. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/
const HINTS = ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const

/** What keeps these tools of one extension from being offered, each said: a name MCP or a model API refuses, one
 *  registered twice or `taken` (a name to whose it is, "Doop's"), no title, a hint left unset, read-only yet
 *  destructive, parameters `parametersOf` cannot read. The rules Doop's own MCP tools are held to
 *  (tests/mcp-tools.test.ts). */
export function toolProblems(tools: readonly IntegrationTool[], taken: ReadonlyMap<string, string>): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  for (const { name, config } of tools) {
    if (!TOOL_NAME.test(name))
      problems.push(`the tool name ${JSON.stringify(name)} is not 1 to 64 letters, digits, underscores or dashes`)
    else if (seen.has(name)) problems.push(`the tool ${name} is registered twice`)
    else if (taken.has(name)) problems.push(`the tool name ${name} is already ${taken.get(name)}`)
    seen.add(name)
    if (!config.title?.trim()) problems.push(`the tool ${name} has no title`)
    const unset = HINTS.filter((hint) => typeof config.annotations?.[hint] !== 'boolean')
    if (unset.length) problems.push(`the tool ${name} does not set ${unset.join(', ')}`)
    else if (config.annotations?.readOnlyHint && config.annotations.destructiveHint)
      problems.push(`the tool ${name} is read-only and destructive at once`)
    if (!parametersOf(config))
      problems.push(`the tool ${name} takes an inputSchema that is not a shape or object schema of doop.zod`)
  }
  return problems
}

/** Helpers for a capture whose tools are never called: the checks at boot, and what tests list. */
export const LISTING_HELPERS: McpToolHelpers = {
  agentName,
  actorFrom: (name) => ({ name: name ?? 'Agent', kind: 'agent', color: '#888888' }),
  canvasFor: () => undefined,
  noCanvas: (id) => err(`no canvas with id ${id}`),
  err,
  text,
  textWithNudge,
  withFeedback: (result) => result,
  withStatusNudge: (result) => result,
  frameSummary,
  takeImportSlot: () => false,
}

/** Whose each tool name is: Doop's (`doopToolNames`), else the extension's that registered it, of every extension
 *  in `extensions` now, captured with `LISTING_HELPERS`. */
export function toolOwners(doopToolNames: Iterable<string>): Map<string, string> {
  const owners = new Map<string, string>()
  for (const name of doopToolNames) owners.set(name, "Doop's")
  for (const extension of extensions) {
    let tools: IntegrationTool[]
    try {
      tools = captureTools(extension, LISTING_HELPERS)
    } catch {
      continue
    }
    for (const tool of tools) if (!owners.has(tool.name)) owners.set(tool.name, `the ${extension.id} integration's`)
  }
  return owners
}

/** Why a package's tools keep it from loading, or undefined: its registration throws against the recorder, or a
 *  tool has a problem (`toolProblems`) against the names `taken` (`toolOwners`). */
export function packageToolRefusal(extension: ServerExtension, taken: ReadonlyMap<string, string>): string | undefined {
  let tools: IntegrationTool[]
  try {
    tools = captureTools(extension, LISTING_HELPERS)
  } catch (error) {
    return `registerMcpTools failed: ${error instanceof Error ? error.message : String(error)}`
  }
  const problems = toolProblems(tools, taken)
  return problems.length ? `its MCP tools are refused: ${problems.join('; ')}` : undefined
}

const warned = new Set<string>()
function warnOnce(message: string) {
  if (warned.has(message)) return
  warned.add(message)
  console.error(`[integrations] ${message}`)
}

/**
 * Every extension's tools, captured with `helpers`, in `extensions` order: what an MCP request and a Doop Agent run
 * offer. An extension whose registration throws is left out, as is a tool named like one before it (`taken`, then
 * the extensions before it) or whose parameters a run cannot be shown, each logged once. A package with any of
 * these was refused as it loaded, so what this leaves out is a built-in's mistake, which tests catch; it keeps the
 * mistake from failing every request.
 */
export function integrationTools(helpers: McpToolHelpers, taken: Iterable<string>): IntegrationTool[] {
  const names = new Set(taken)
  return extensions.flatMap((extension) => {
    let tools: IntegrationTool[]
    try {
      tools = captureTools(extension, helpers)
    } catch (error) {
      warnOnce(`${extension.id}'s MCP tools left out: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    return tools.filter((tool) => {
      if (names.has(tool.name)) {
        warnOnce(`${extension.id}'s tool ${tool.name} left out: the name is taken`)
        return false
      }
      if (!parametersOf(tool.config)) {
        warnOnce(`${extension.id}'s tool ${tool.name} left out: its inputSchema is not of doop.zod`)
        return false
      }
      names.add(tool.name)
      return true
    })
  })
}
