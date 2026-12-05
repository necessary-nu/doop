import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { jsonSchemaOf, type ToolShape } from './agentToolShapes.ts'
import { frameSummary } from './canvasOverview.ts'
import {
  extensions,
  isBuiltIn,
  type IntegrationToolRegistry,
  type McpToolHelpers,
  type McpToolResult,
  type ServerExtension,
} from './extensions.ts'
import { agentName, err, text, textWithNudge } from './toolHelpers.ts'
import { env } from './env.ts'
import { settleCanvasesForRead } from './propagation.ts'
import { runWithWriteGuard, WriteRefusedError, type WriteAccessCheck } from './writeRefusal.ts'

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

/** Why the recorder refused a registration, in Doop's words: what anyone may be told, unlike an error the
 *  registration threw itself, which can name the server's paths. */
class RecorderRefusal extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

interface CachedSchemas {
  input: z.ZodObject | null
  output: z.ZodObject | undefined | null
}

/** Precomputed, validated zod schemas for each snapshotted config: avoids re-running z.toJSONSchema on every call
 *  and insulates validation from mutations to the object the extension passed to registerTool. */
const configCache = new WeakMap<ToolConfig, CachedSchemas>()
/** Error thrown while snapshotting or validating a tool's config inside captureTools: keeps sibling tools intact
 *  and lets problemsOf / integrationTools drop only the unreadable tool. */
const captureErrors = new WeakMap<IntegrationTool, string>()

/** Snapshot the plain properties of a tool's config so post-registration mutations cannot bypass validation. */
function snapshotConfig(raw: unknown): ToolConfig {
  if (!isRecord(raw)) return {}
  const config: ToolConfig = {}
  if (raw.title !== undefined) config.title = raw.title as ToolConfig['title']
  if (raw.description !== undefined) config.description = raw.description as ToolConfig['description']
  if (raw.inputSchema !== undefined) {
    const schema = raw.inputSchema
    config.inputSchema = schema instanceof z.ZodType || !isRecord(schema) ? schema : { ...schema }
  }
  if (raw.outputSchema !== undefined) {
    const schema = raw.outputSchema
    config.outputSchema = schema instanceof z.ZodType || !isRecord(schema) ? schema : { ...schema }
  }
  if (raw.annotations !== undefined) {
    config.annotations = isRecord(raw.annotations)
      ? ({ ...raw.annotations } as ToolAnnotations)
      : (raw.annotations as ToolAnnotations)
  }
  if (raw._meta !== undefined) {
    config._meta = isRecord(raw._meta) ? { ...raw._meta } : (raw._meta as Record<string, unknown>)
  }
  return config
}

/** `extension`'s tools as its `registerMcpTools` registers them with `helpers`. Throws what the registration threw,
 *  or why the recorder refused it: anything on the server but `registerTool`, anything on what that answers, a
 *  registration answering a promise (its tools must be registered before it returns). */
export function captureTools(extension: ServerExtension, helpers: McpToolHelpers): IntegrationTool[] {
  const register = extension.registerMcpTools
  if (!register) return []
  const tools: IntegrationTool[] = []
  let open = true
  const refuse = (used: string): never => {
    throw new RecorderRefusal(`an integration's tools are registered with registerTool alone, and it used ${used}`)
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
    if (typeof name !== 'string') throw new RecorderRefusal('registerTool was given no tool name')
    if (typeof callback !== 'function') throw new RecorderRefusal(`registerTool was given no callback for ${name}`)
    let snapped: ToolConfig
    let configError: string | undefined
    try {
      snapped = snapshotConfig(config)
      configCache.set(snapped, {
        input: computeParametersOf(snapped),
        output: computeResultsOf(snapped),
      })
    } catch (error) {
      snapped = {}
      configError = error instanceof Error ? error.message : String(error)
    }
    const captured: IntegrationTool = {
      extension: extension.id,
      name,
      config: snapped,
      callback: callback as IntegrationTool['callback'],
    }
    if (configError !== undefined) captureErrors.set(captured, configError)
    tools.push(captured)
    return registeredTool
  }
  const server = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'registerTool' ? registerTool : typeof key === 'symbol' ? undefined : refuse(`server.${key}`),
    },
  ) as IntegrationToolRegistry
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

/** A schema as one zod object: a shape or an object schema of zod 4, and null for anything else (zod 3, zod/mini, JSON
 *  Schema, a schema that is not an object). */
function objectOf(schema: unknown): z.ZodObject | null {
  if (schema instanceof z.ZodObject) return schema
  if (schema instanceof z.ZodType || !isRecord(schema)) return null
  return Object.values(schema).every((field) => field instanceof z.ZodType) ? z.object(schema as ToolShape) : null
}

/** Whether JSON Schema can say `schema`, on the side MCP lists (`io`): zod 4's converter throws on a date, a bigint
 *  or a custom check, here and where the MCP SDK lists the tools, which would fail the listing of every tool. */
function sayable(schema: z.ZodObject, io: 'input' | 'output'): boolean {
  try {
    if (io === 'input') jsonSchemaOf(schema)
    else z.toJSONSchema(schema, { target: 'draft-7', io })
    return true
  } catch {
    return false
  }
}

function computeParametersOf(config: ToolConfig): z.ZodObject | null {
  const parameters = config.inputSchema === undefined ? z.object({}) : objectOf(config.inputSchema)
  return parameters && sayable(parameters, 'input') ? parameters : null
}

/** A tool's parameters as one zod object (`objectOf`, an empty one for no input), or null for one a Doop Agent run
 *  cannot be shown or JSON Schema cannot say (`sayable`). */
export function parametersOf(config: ToolConfig): z.ZodObject | null {
  const cached = configCache.get(config)
  if (cached) return cached.input
  return computeParametersOf(config)
}

function computeResultsOf(config: ToolConfig): z.ZodObject | undefined | null {
  if (config.outputSchema === undefined) return undefined
  const results = objectOf(config.outputSchema)
  return results && sayable(results, 'output') ? results : null
}

/** A tool's structured answer as one zod object (`objectOf`): undefined for a tool that declares none, and null for
 *  one the MCP SDK can neither list nor check (`sayable`). MCP asks for an object there; the SDK throws as the tool is
 *  registered for anything not of zod, which would fail every request, and as it lists the tools for anything JSON
 *  Schema cannot say. */
export function resultsOf(config: ToolConfig): z.ZodObject | undefined | null {
  const cached = configCache.get(config)
  if (cached) return cached.output
  return computeResultsOf(config)
}

/** A tool's answer as the MCP SDK checks it once the tool has run, checked here first, inside the call's operation:
 *  one that does not match its outputSchema (or is not a plain object) throws a WriteRefusedError, so the operation
 *  undoes what the call wrote on the canvas and the agent hears why, rather than an error after a write that stands
 *  (and a retry writing twice). An answer marked `isError` is not checked against outputSchema, as MCP does not check
 *  it. */
async function checkedAnswer({ name, config }: IntegrationTool, result: unknown): Promise<McpToolResult> {
  if (!isRecord(result))
    throw new WriteRefusedError(`${name} answered an invalid tool result: nothing it changed on the canvas was kept`)
  const answered = result as McpToolResult
  const results = resultsOf(config)
  if (!results || answered.isError) return answered
  if (answered.structuredContent === undefined)
    throw new WriteRefusedError(
      `${name} answered no structuredContent, which its outputSchema declares: nothing it changed on the canvas was kept`,
    )
  const checked = await results.safeParseAsync(answered.structuredContent)
  if (checked.success) return answered
  const issues = checked.error.issues.map((issue) => `${issue.path.join('.') || 'answer'}: ${issue.message}`)
  throw new WriteRefusedError(
    `${name} answered structuredContent that does not match its outputSchema (${issues.join('; ')}): nothing it changed on the canvas was kept`,
  )
}

/** What a tool's callback is handed beside its arguments: the MCP SDK's request context, or a run's stand-in. */
export type ToolCallExtra = Record<string, unknown>

/**
 * One call of an integration's tool, as MCP and a Doop Agent run both make it, inside the call's own operation with
 * `canvasIds` (the canvases it names, a run's own among them) loaded and held: it waits as Doop's reads do for
 * component changes queued on those canvases (`settleCanvasesForRead`), since Doop cannot tell which tool reads a
 * frame; then the callback is called as MCP calls it (`(args, extra)`, or `(extra)` for a tool without an input
 * schema), and its answer checked against its outputSchema (`checkedAnswer`) before the operation commits.
 *
 * The callback has DOOP_INTEGRATIONS_TOOL_MS to answer, and is stopped when `signal` (a run stopped, a harness
 * closing) or the request's own (`extra.signal`, an MCP cancellation) fires: either way it is answered at once as a
 * WriteRefusedError, so its operation undoes what it wrote and lets its canvases go, and the signal it was handed
 * is aborted. What it goes on doing is its own: nothing Doop waits on, and outside any operation.
 */
export async function callIntegrationTool(
  tool: IntegrationTool,
  args: Record<string, unknown> | undefined,
  extra: ToolCallExtra,
  { canvasIds, signal, canWrite }: { canvasIds: readonly string[]; signal?: AbortSignal; canWrite?: WriteAccessCheck },
): Promise<McpToolResult> {
  const bound = env.DOOP_INTEGRATIONS_TOOL_MS
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), bound)
  const stops = [timeout.signal, signal, extra.signal].filter((stop) => stop instanceof AbortSignal)
  const stopped = AbortSignal.any(stops)
  const stopError = () =>
    new WriteRefusedError(
      timeout.signal.aborted
        ? `${tool.name} took longer than ${bound} ms, so it was stopped: nothing it changed on the canvas was kept`
        : `${tool.name} was stopped before it answered: nothing it changed on the canvas was kept`,
    )
  return runWithWriteGuard(
    stopError,
    async (stopWrites) => {
      let settled = false
      let refuse = () => {}
      const cutOff = new Promise<never>((_resolve, reject) => {
        refuse = () => {
          if (settled) return
          stopWrites()
          reject(stopError())
        }
      })
      /* may reject before we race against it (e.g. while settling canvases): keep it from going unhandled */
      cutOff.catch(() => {})
      stopped.addEventListener('abort', refuse, { once: true })
      if (stopped.aborted) refuse()
      try {
        await settleCanvasesForRead(canvasIds, stopped)
        if (stopped.aborted) {
          stopWrites()
          throw stopError()
        }
        const handed = { ...extra, signal: stopped }
        const called = Promise.resolve()
          .then(() => (tool.config.inputSchema === undefined ? tool.callback(handed) : tool.callback(args, handed)))
          .then((result) => checkedAnswer(tool, result))
          .finally(() => {
            settled = true
          })
        /* a call cut off may still fail later, with nobody waiting on it */
        called.catch(() => {})
        return await Promise.race([called, cutOff])
      } finally {
        settled = true
        clearTimeout(timer)
        stopped.removeEventListener('abort', refuse)
      }
    },
    canWrite,
  )
}

/** The tool names MCP and every model API a Doop Agent runs on accept. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/
const HINTS = ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const

/** What one tool breaks, said. `taken`: its name is Doop's or an extension's before it, which leaves that tool out
 *  and keeps its package, since a newer Doop may take a name a package had first. */
interface ToolProblem {
  tool: string
  says: string
  taken?: true
}

/** The start of every tool name of a package: its id and an underscore. An id has no underscore, so the first one
 *  ends it, and no two packages' tools can share a name. A built-in keeps the names it has. */
function namePrefix(extension: string): string | undefined {
  return isBuiltIn(extension) ? undefined : `${extension}_`
}

/** What keeps one tool from being offered, each said: a name MCP or a model API refuses, a package's without its
 *  prefix (`namePrefix`), one its extension registered before (`seen`) or `taken` (a name to whose it is,
 *  "Doop's"), no title, a hint left unset, read-only yet destructive, parameters `parametersOf` cannot read, an
 *  answer `resultsOf` cannot. */
function problemsOf(
  tool: IntegrationTool,
  taken: ReadonlyMap<string, string>,
  seen: ReadonlySet<string>,
): ToolProblem[] {
  const captureError = captureErrors.get(tool)
  if (captureError !== undefined) return [{ tool: tool.name, says: captureError }]
  const { extension, name, config } = tool
  const says: string[] = []
  let owner: string | undefined
  const prefix = namePrefix(extension)
  if (!TOOL_NAME.test(name))
    says.push(`the tool name ${JSON.stringify(name)} is not 1 to 64 letters, digits, underscores or dashes`)
  else if (prefix && !(name.startsWith(prefix) && name.length > prefix.length))
    says.push(`the tool name ${name} does not start with ${prefix}, its package’s id and an underscore`)
  else if (seen.has(name)) says.push(`the tool ${name} is registered twice`)
  else owner = taken.get(name)
  if (typeof config.title !== 'string' || !config.title.trim()) says.push(`the tool ${name} has no title`)
  if (config.description !== undefined && typeof config.description !== 'string')
    says.push(`the tool ${name} has a description that is not a string`)
  const annotations = isRecord(config.annotations) ? (config.annotations as ToolAnnotations) : undefined
  const unset = HINTS.filter((hint) => typeof annotations?.[hint] !== 'boolean')
  if (unset.length) says.push(`the tool ${name} does not set ${unset.join(', ')}`)
  else if (annotations?.readOnlyHint && annotations.destructiveHint)
    says.push(`the tool ${name} is read-only and destructive at once`)
  if (!parametersOf(config))
    says.push(
      `the tool ${name} takes an inputSchema that is not a shape or object schema of doop.zod, or that JSON Schema cannot say`,
    )
  if (resultsOf(config) === null)
    says.push(
      `the tool ${name} takes an outputSchema that is not a shape or object schema of doop.zod, or that JSON Schema cannot say`,
    )
  return [
    ...(owner ? [{ tool: name, says: `the tool name ${name} is already ${owner}`, taken: true as const }] : []),
    ...says.map((said) => ({ tool: name, says: said })),
  ]
}

/** Every problem of these tools of one extension, in order, against the names `taken` (`toolOwners`). */
function problemsOfAll(tools: readonly IntegrationTool[], taken: ReadonlyMap<string, string>): ToolProblem[] {
  const seen = new Set<string>()
  return tools.flatMap((tool) => {
    let problems: ToolProblem[]
    try {
      problems = problemsOf(tool, taken, seen)
    } catch (error) {
      problems = [{ tool: tool.name, says: error instanceof Error ? error.message : String(error) }]
    }
    seen.add(tool.name)
    return problems
  })
}

/** What keeps these tools of one extension from being offered, each said (`problemsOf`): the rules Doop's own MCP
 *  tools are held to (tests/mcp-tools.test.ts), and a package's names its prefix. */
export function toolProblems(tools: readonly IntegrationTool[], taken: ReadonlyMap<string, string>): string[] {
  return problemsOfAll(tools, taken).map((problem) => problem.says)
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

/** Helpers for the check of a package as it loads, as a signed-in caller's: a registration that registers some
 *  tools only for an account (it reads `ownerId`) is checked with those too. Its tools are never called. */
const ACCOUNT_CHECK_HELPERS: McpToolHelpers = { ...LISTING_HELPERS, ownerId: 'integration-tool-check' }

/** What a package is checked with as it loads: no caller, and a signed-in one. */
const CHECK_HELPERS = [LISTING_HELPERS, ACCOUNT_CHECK_HELPERS]

/** Whose each tool name is: Doop's (`doopToolNames`), else the extension's that registered it, of every extension
 *  in `extensions` when called, captured as a package is checked (`CHECK_HELPERS`). */
export function toolOwners(doopToolNames: Iterable<string>): Map<string, string> {
  const owners = new Map<string, string>()
  for (const name of doopToolNames) owners.set(name, "Doop's")
  for (const extension of extensions)
    for (const helpers of CHECK_HELPERS) {
      let tools: IntegrationTool[]
      try {
        tools = captureTools(extension, helpers)
      } catch {
        continue
      }
      for (const tool of tools) if (!owners.has(tool.name)) owners.set(tool.name, `the ${extension.id} integration's`)
    }
  return owners
}

/** Why a package's tools keep it from loading, or undefined: its registration throws against the recorder, or a
 *  tool has a problem (`toolProblems`) against the names `taken` (`toolOwners`), as registered for no caller and for
 *  a signed-in one (`CHECK_HELPERS`). A tool whose name is taken and has no other problem is left out alone, said
 *  once, and the package loads without it. `reason` is said in full to the log and an instance's admins; `shown`, to
 *  everyone else, leaves out what an error the registration threw itself said, as the loader's other refusals do. */
export function packageToolRefusal(
  extension: ServerExtension,
  taken: ReadonlyMap<string, string>,
): { reason: string; shown: string } | undefined {
  const refused = new Set<string>()
  for (const helpers of CHECK_HELPERS) {
    let tools: IntegrationTool[]
    try {
      tools = captureTools(extension, helpers)
    } catch (error) {
      const reason = `registerMcpTools failed: ${error instanceof Error ? error.message : String(error)}`
      return { reason, shown: error instanceof RecorderRefusal ? reason : 'registerMcpTools failed' }
    }
    for (const problem of problemsOfAll(tools, taken))
      if (problem.taken)
        warnOnce(`${extension.id}:tool:${problem.tool}`, leftOut(extension.id, problem.tool, [problem]))
      else refused.add(problem.says)
  }
  if (!refused.size) return undefined
  const reason = `its MCP tools are refused: ${[...refused].join('; ')}`
  return { reason, shown: reason }
}

const MAX_WARNED = 500
const warned = new Set<string>()
function warnOnce(key: string, message: string) {
  if (warned.has(key)) return
  if (warned.size >= MAX_WARNED) {
    const oldest = warned.values().next().value
    if (oldest !== undefined) warned.delete(oldest)
  }
  warned.add(key)
  console.error(`[integrations] ${message}`)
}

function leftOut(extension: string, tool: string, problems: readonly ToolProblem[]): string {
  return `${extension}'s MCP tool ${tool} left out: ${problems.map((problem) => problem.says).join('; ')}`
}

/** Each tool registered with `register` (on an MCP server), one at a time: one the SDK refuses as it registers is
 *  left out and said once, and the others are registered all the same, so no tool's mistake fails a request. */
export function registerEachTool(tools: readonly IntegrationTool[], register: (tool: IntegrationTool) => void): void {
  for (const tool of tools)
    try {
      register(tool)
    } catch (error) {
      const says = error instanceof Error ? error.message : String(error)
      warnOnce(`${tool.extension}:sdk:${tool.name}`, leftOut(tool.extension, tool.name, [{ tool: tool.name, says }]))
    }
}

/**
 * Every extension's tools, captured with `helpers`, in `extensions` order: what an MCP request and a Doop Agent run
 * offer. An extension whose registration throws is left out, and so is each tool that breaks a rule (`problemsOf`)
 * against the names before it (`taken`, Doop's, then the tools of the extensions before it and its own), each
 * logged once. A package was checked as it loaded, but a registration may register other tools for this caller
 * than for the check, and a built-in is held to the rules by tests alone: this keeps one tool's mistake from
 * reaching an agent, or failing a request or run for every other tool.
 */
export function integrationTools(helpers: McpToolHelpers, taken: Iterable<string>): IntegrationTool[] {
  const owners = new Map<string, string>()
  for (const name of taken) owners.set(name, "Doop's")
  return extensions.flatMap((extension) => {
    let tools: IntegrationTool[]
    try {
      tools = captureTools(extension, helpers)
    } catch (error) {
      warnOnce(
        `${extension.id}:register`,
        `${extension.id}'s MCP tools left out: ${error instanceof Error ? error.message : String(error)}`,
      )
      return []
    }
    const seen = new Set<string>()
    return tools.filter((tool) => {
      let problems: ToolProblem[]
      try {
        problems = problemsOf(tool, owners, seen)
      } catch (error) {
        problems = [{ tool: tool.name, says: error instanceof Error ? error.message : String(error) }]
      }
      seen.add(tool.name)
      if (problems.length) {
        warnOnce(`${extension.id}:tool:${tool.name}`, leftOut(extension.id, tool.name, problems))
        return false
      }
      owners.set(tool.name, `the ${extension.id} integration's`)
      return true
    })
  })
}
