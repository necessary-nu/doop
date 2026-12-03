import type Anthropic from '@anthropic-ai/sdk'
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { roleAllows } from '../shared/canvasRole.ts'
import type { Actor } from '../shared/types.ts'
import { canvasRole } from './access.ts'
import { checkedCall, jsonSchemaOf } from './agentToolShapes.ts'
import { frameSummary } from './canvasOverview.ts'
import { extensions, type McpToolHelpers, type McpToolResult } from './extensions.ts'
import { integrationTools, parametersOf } from './integrationTools.ts'
import { store } from './store.ts'
import { agentName, err, takeImportSlot, text, textWithNudge } from './toolHelpers.ts'

/**
 * The integrations' MCP tools in a Doop Agent run (server/resident.ts): captured for the run with helpers that work
 * for it (server/integrationTools.ts), shown to its model beside Doop's tools, checked and called as MCP checks and
 * calls them, their answers read back as the run's tool results. Spec: .context/specs/integration-packages.md, MCP
 * tools.
 */

/** Who a run's integration tools work for. */
export interface IntegrationRun {
  /** the canvas the run works on: the only one its tools may comment on or change */
  canvasId: string
  /** the run's role, which every call is attributed to */
  actor: Actor
  /** whose access the tools have: the person who asked, else the account the run is billed to (an automation) */
  reader?: string
}

export interface RunIntegrationTool {
  extension: string
  /** as the model reads it: the tool's own parameters less `agent_name`, `canvas_id` optional */
  tool: Anthropic.Tool
  title?: string
  annotations?: ToolAnnotations
  /** declared `readOnlyHint`: a success that is not counts as work the run delivered */
  readOnly: boolean
  /** the model's input with the call context filled in (this canvas when it names none, the run's name), checked
   *  against the tool's own parameters as MCP checks a call */
  check(input: unknown): { ok: true; input: Record<string, unknown> } | { ok: false; error: string }
  run(input: Record<string, unknown>, callId: string): Promise<McpToolResult>
}

export function canReadCanvas(userId: string, canvasId: string): boolean {
  const canvas = store.getCanvas(canvasId)
  return !!canvas && roleAllows(canvasRole(userId, canvas), 'view')
}

/** What a run's integration tools close over. `ownerId` is the reader. Views reach any canvas the reader can view;
 *  comments and edits only the run's own canvas, since a run writes nowhere else. `actorFrom` is the run's role
 *  whatever name a tool passes. `withFeedback` and `withStatusNudge` answer the result as it is: a run's feedback
 *  came in its request and was claimed for it then, and a run says its own status. */
function runHelpers({ canvasId, actor, reader }: IntegrationRun): McpToolHelpers {
  const readable = (id: string) => id === canvasId || (!!reader && canReadCanvas(reader, id))
  return {
    ownerId: reader,
    agentName,
    actorFrom: () => actor,
    canvasFor: (id, need) => ((need === 'view' ? readable(id) : id === canvasId) ? store.getCanvas(id) : undefined),
    noCanvas: (id) =>
      err(
        id !== canvasId && readable(id)
          ? `canvas ${id} is only for reading: you change only the canvas you work on (${canvasId})`
          : `no canvas with id ${id} that the person you work for can view`,
      ),
    err,
    text,
    textWithNudge,
    withFeedback: (result) => result,
    withStatusNudge: (result) => result,
    frameSummary,
    takeImportSlot,
  }
}

const RUN_CANVAS = z
  .string()
  .optional()
  .describe(
    'Leave it out for the canvas you work on. Another canvas, by id, only to read it: one the person you work for can view.',
  )

/** The integrations' tools for a run, captured with helpers that work for it, less any named like one of `taken`
 *  (the run's own tools). */
export function runIntegrationTools(run: IntegrationRun, taken: Iterable<string>): RunIntegrationTool[] {
  return integrationTools(runHelpers(run), taken).flatMap(({ extension, name, config, callback }) => {
    const parameters = parametersOf(config)
    if (!parameters) return []
    const shape: z.ZodRawShape = parameters.shape
    const shown: z.ZodRawShape = {}
    for (const [key, field] of Object.entries(shape)) {
      if (key === 'agent_name') continue
      shown[key] = key === 'canvas_id' ? RUN_CANVAS : field
    }
    const takesArgs = config.inputSchema !== undefined
    return [
      {
        extension,
        tool: {
          name,
          description: config.description ?? config.title ?? name,
          input_schema: jsonSchemaOf(z.object(shown)),
        },
        ...(config.title ? { title: config.title } : {}),
        ...(config.annotations ? { annotations: config.annotations } : {}),
        readOnly: config.annotations?.readOnlyHint === true,
        check: (input) => {
          const given: Record<string, unknown> = { ...(typeof input === 'object' && input !== null ? input : {}) }
          if ('agent_name' in shape) given.agent_name = run.actor.name
          if ('canvas_id' in shape && given.canvas_id == null) given.canvas_id = run.canvasId
          return checkedCall(name, parameters, given)
        },
        run: async (input, callId) => {
          const extra = {
            signal: new AbortController().signal,
            requestId: callId,
            sendNotification: async () => {},
            sendRequest: () => Promise.reject(new Error('a Doop Agent run sends its tools no requests')),
          }
          return takesArgs ? callback(input, extra) : callback(extra)
        },
      },
    ]
  })
}

/** The other canvas a call names (`canvas_id`, else the canvas of `frame_id` or of one of `frame_ids`, as MCP reads
 *  them in server/toolLoads.ts), when the reader can view it: a run holds it for the call, as MCP holds the canvases
 *  a call names. A run reads one other canvas at a time, as its own reads do. */
export function canvasReadByCall(
  input: Record<string, unknown>,
  { canvasId, reader }: Omit<IntegrationRun, 'actor'>,
): string | undefined {
  const { canvas_id: named, frame_id: frameId, frame_ids: frameIds } = input
  const framed = [frameId, ...(Array.isArray(frameIds) ? frameIds : [])].map((id) =>
    typeof id === 'string' ? store.getFrame(id)?.canvasId : undefined,
  )
  return [typeof named === 'string' ? named : undefined, ...framed].find(
    (other): other is string => !!other && other !== canvasId && !!reader && canReadCanvas(reader, other),
  )
}

type ResultBlocks = Exclude<Anthropic.ToolResultBlockParam['content'], string | undefined>
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
type ImageType = (typeof IMAGE_TYPES)[number]
const isImageType = (value: unknown): value is ImageType => IMAGE_TYPES.includes(value as ImageType)

/** A tool's answer as a run's tool result reads it: its text and its PNG, JPEG, GIF and WebP images, in order, and a
 *  line in place of anything else (a resource, an image of another type); its structured content as JSON when it
 *  answers nothing else. */
export function resultBlocks(result: McpToolResult): ResultBlocks {
  const blocks: ResultBlocks = (Array.isArray(result.content) ? result.content : []).map((block: unknown) => {
    const {
      type,
      text: said,
      data,
      mimeType,
    } = (typeof block === 'object' && block !== null ? block : {}) as Record<string, unknown>
    if (type === 'text' && typeof said === 'string') return { type: 'text', text: said }
    if (type === 'image' && typeof data === 'string' && isImageType(mimeType))
      return { type: 'image', source: { type: 'base64', media_type: mimeType, data } }
    const what = type === 'image' ? `${String(mimeType)} image` : String(type)
    return {
      type: 'text',
      text: `[left out: a ${what}; a Doop Agent run reads text and PNG, JPEG, GIF or WebP images]`,
    }
  })
  if (blocks.length) return blocks
  const structured = result.structuredContent
  return [{ type: 'text', text: structured === undefined ? '(no answer)' : JSON.stringify(structured) }]
}

/** A run's system block on its integration tools: what each integration's guide lines say, and how canvas_id reads
 *  in a run. Undefined when it has none. */
export function integrationsBrief(tools: readonly RunIntegrationTool[]): string | undefined {
  if (!tools.length) return undefined
  const ids = new Set(tools.map((tool) => tool.extension))
  const lines = extensions.filter((extension) => ids.has(extension.id)).flatMap((e) => e.mcpGuideLines ?? [])
  return [
    `# Integration tools\nThis server's integrations add ${tools.map((tool) => tool.tool.name).join(', ')} to your tools. Where one takes canvas_id, leave it out for the canvas you work on; another canvas's id only reads it.`,
    ...lines,
  ].join('\n')
}
