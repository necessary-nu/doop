import type Anthropic from '@anthropic-ai/sdk'
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { roleAllows } from '../shared/canvasRole.ts'
import type { Actor } from '../shared/types.ts'
import { canEditCanvas, canvasRole } from './access.ts'
import { checkedCall, jsonSchemaOf, type ToolShape } from './agentToolShapes.ts'
import { frameSummary } from './canvasOverview.ts'
import { extensions, type McpToolHelpers, type McpToolResult } from './extensions.ts'
import { callIntegrationTool, integrationTools, parametersOf } from './integrationTools.ts'
import { store } from './store.ts'
import { argsCanvases } from './toolLoads.ts'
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
  check(input: unknown): Promise<{ ok: true; input: Record<string, unknown> } | { ok: false; error: string }>
  /** one call (`callIntegrationTool`), with `canvasIds` (the run's canvas, and the others the call reads) loaded and
   *  held; `signal` stops it (the run stopped, its harness closing) */
  run(
    input: Record<string, unknown>,
    call: { id: string; canvasIds: readonly string[]; signal?: AbortSignal },
  ): Promise<McpToolResult>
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
  const editable = (id: string) => {
    if (id !== canvasId) return false
    const canvas = store.getCanvas(id)
    if (!canvas) return false
    return !reader || canEditCanvas(reader, canvas)
  }
  const canvasFor = (id: string, need: 'view' | 'comment' | 'edit') =>
    (need === 'view' ? readable(id) : editable(id)) ? store.getCanvas(id) : undefined
  return {
    ownerId: reader,
    agentName,
    actorFrom: () => actor,
    canvasFor,
    frameFor: (frameId, need) => {
      const frame = store.getFrame(frameId)
      return frame && canvasFor(frame.canvasId, need) ? frame : undefined
    },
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
  return integrationTools(runHelpers(run), taken).flatMap((captured) => {
    const { extension, name, config } = captured
    const parameters = parametersOf(config)
    if (!parameters) return []
    const shape: Readonly<ToolShape> = parameters.shape
    const shown: ToolShape = {}
    for (const [key, field] of Object.entries(shape)) {
      if (key === 'agent_name') continue
      shown[key] = key === 'canvas_id' ? RUN_CANVAS : field
    }
    let shownSchema: z.ZodObject = z.object(shown)
    if (parameters.def.catchall instanceof z.ZodType) shownSchema = shownSchema.catchall(parameters.def.catchall)
    if (parameters.description !== undefined) shownSchema = shownSchema.describe(parameters.description)
    return [
      {
        extension,
        tool: {
          name,
          description: config.description ?? config.title ?? name,
          input_schema: jsonSchemaOf(shownSchema),
        },
        ...(config.title ? { title: config.title } : {}),
        ...(config.annotations ? { annotations: config.annotations } : {}),
        readOnly: config.annotations?.readOnlyHint === true,
        check: (input) => {
          const given: Record<string, unknown> = { ...(typeof input === 'object' && input !== null ? input : {}) }
          if (Object.hasOwn(shape, 'agent_name')) given.agent_name = run.actor.name
          if (Object.hasOwn(shape, 'canvas_id') && given.canvas_id == null) given.canvas_id = run.canvasId
          return checkedCall(name, parameters, given)
        },
        run: (input, { id, canvasIds, signal }) =>
          callIntegrationTool(
            captured,
            input,
            {
              requestId: id,
              sendNotification: async () => {},
              sendRequest: () => Promise.reject(new Error('a Doop Agent run sends its tools no requests')),
            },
            {
              canvasIds,
              ...(signal ? { signal } : {}),
              canWrite: (targetCanvasId) => {
                if (targetCanvasId !== run.canvasId) {
                  return `canvas ${targetCanvasId} is only for reading: you change only the canvas you work on (${run.canvasId})`
                }
                const target = store.getCanvas(targetCanvasId)
                if (!target || (run.reader && !canEditCanvas(run.reader, target))) {
                  return 'Your access to this canvas changed — work stopped.'
                }
                return undefined
              },
            },
          ),
      },
    ]
  })
}

/** The other canvases a call names (`canvas_id`, and the canvases of `frame_id` and `frame_ids`, read as MCP reads
 *  them, `argsCanvases`) that the reader can view: a run loads and holds every one for the call, as MCP holds the
 *  canvases a call names. One the reader cannot view is left alone: the tool's `canvasFor` refuses it. */
export function canvasesReadByCall(
  input: Record<string, unknown>,
  { canvasId, reader }: Omit<IntegrationRun, 'actor'>,
): string[] {
  return argsCanvases(input).filter((other) => other !== canvasId && !!reader && canReadCanvas(reader, other))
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
  return [{ type: 'text', text: stringifyStructured(result.structuredContent) }]
}

function stringifyStructured(structured: unknown): string {
  if (structured === undefined) return '(no answer)'
  try {
    return JSON.stringify(structured) ?? String(structured)
  } catch {
    return '(unserializable structuredContent)'
  }
}

/** A run's system block on its integration tools: what each integration's guide lines say, and how canvas_id reads
 *  in a run. Undefined when it has none. */
export function integrationsBrief(tools: readonly RunIntegrationTool[]): string | undefined {
  if (!tools.length) return undefined
  const ids = new Set(tools.map((tool) => tool.extension))
  const lines = extensions.filter((extension) => ids.has(extension.id)).flatMap((e) => e.mcpGuideLines ?? [])
  return [
    `# Integration tools\nThis server's integrations add ${tools.map((tool) => tool.tool.name).join(', ')} to your tools. Where one takes canvas_id, leave it out for the canvas you work on; another canvas's id only reads it. If an integration's guide lines or tool responses mention MCP tool names, use your equivalents: get_component_preview → screenshot_component, get_frame → get_frame_html, and get_frame_screenshot → screenshot_frame.`,
    ...lines,
  ].join('\n')
}
