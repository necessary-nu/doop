import type express from 'express'
import type { z } from 'zod'
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core'
import type { Actor, Canvas, Frame } from '../shared/types.ts'
import type { CanvasRole } from '../shared/canvasRole.ts'
import type { ElementCopyReason } from '../shared/frameCopy.ts'
import type { IntegrationStep, PullStep } from '../shared/automations.ts'
import { linearExtension } from './linear/extension.ts'
import { slackExtension } from './slack/extension.ts'
import { storybookExtension } from './storybook/extension.ts'

/**
 * Server extensions: integrations that are removable as a unit. The core
 * never names an integration — it iterates `extensions` and offers each
 * one the hooks below. The dependency rule is one-way: an extension may
 * import anything from the core, the core imports extensions only here.
 *
 * Removing an integration from a build (a fork that must not ship it) is:
 * delete its folder, delete its line in `extensions` and its schema file in
 * `drizzle.config.ts`, and let the compiler point at anything left — there
 * should be nothing. Its tables stay in the migration history.
 *
 * Integration packages a self-hosting operator mounts are appended to
 * `extensions` at boot (`server/integrationLoader.ts`).
 */

/** What an automation pull step throws when the user can fix it with one
 *  click — the run surfaces `failure` as that click. */
export class AutomationPullError extends Error {
  failure?: 'reconnect'
  constructor(message: string, failure?: 'reconnect') {
    super(message)
    this.failure = failure
  }
}

/** What an extension's tool answers — the SDK accepts exactly this, and a Doop Agent run reads its text and images. */
export interface McpToolResult {
  [key: string]: unknown
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]
  isError?: boolean
}

/** What a tool's callback is handed beside its arguments, over MCP and in a Doop Agent run alike.
 *  @public named for packages: `@doop-design/integration-api/server` exports it (scripts/pack-integration-api.mjs) */
export interface IntegrationToolExtra {
  /** aborted when the call is stopped: past DOOP_INTEGRATIONS_TOOL_MS, cancelled by the agent, or its run stopped */
  signal: AbortSignal
  requestId: string | number
}

/** An object schema of Doop's zod (zod 4, `doop.zod`), or its shape: never JSON Schema, which the recorder refuses. */
type ObjectSchema<Shape extends z.ZodRawShape> = Shape | z.ZodObject<Shape, z.core.$ZodObjectConfig>

/** What a tool is registered with, besides its schemas: every one of the three hints set. */
interface IntegrationToolInfo {
  title: string
  description?: string
  annotations: ToolAnnotations & { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean }
  _meta?: Record<string, unknown>
}

type ToolAnswer = McpToolResult | Promise<McpToolResult>

/** The server an extension's `registerMcpTools` registers its tools on: `registerTool`, and nothing else, as the
 *  recorder standing in for the McpServer takes it (server/integrationTools.ts). A tool with an input schema is
 *  called with its checked arguments and the extra, one without with the extra alone; an `outputSchema` is for a tool
 *  answering `structuredContent`, checked against it before the call's writes are kept. */
export interface IntegrationToolRegistry {
  registerTool<Input extends z.ZodRawShape, Output extends z.ZodRawShape = z.ZodRawShape>(
    name: string,
    config: IntegrationToolInfo & { inputSchema: ObjectSchema<Input>; outputSchema?: ObjectSchema<Output> },
    callback: (args: z.output<z.ZodObject<Input>>, extra: IntegrationToolExtra) => ToolAnswer,
  ): void
  registerTool<Output extends z.ZodRawShape = z.ZodRawShape>(
    name: string,
    config: IntegrationToolInfo & { inputSchema?: undefined; outputSchema?: ObjectSchema<Output> },
    callback: (extra: IntegrationToolExtra) => ToolAnswer,
  ): void
}

/** Handed to an extension's connect routes. */
interface ConnectRouteHelpers {
  /** answer with the whole Integrations status object — what the page shows */
  respondWithStatus(req: express.Request, res: express.Response): Promise<void>
}

/** The query a provider's OAuth redirect carries, string values only. */
export type OAuthCallbackQuery = Record<string, string>

/** Thrown by an OAuth start the person cannot get past (the provider app
 *  is not configured on this server): the core answers `status` with the
 *  message. Any other error with a numeric `status` is answered the same. */
export class OAuthStartError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

/** An integration that connects through an OAuth round trip. The core owns
 *  the routes (/start, /callback, and /complete for the desktop app, see
 *  shared/desktopConnect.ts); the integration only knows its provider. */
export interface OAuthConnect {
  /** the provider's authorize URL, with a state bound to this user */
  start(userId: string): Promise<string>
  /** finish the round trip for this user, checking the state is theirs;
   *  resolves to the in-app path to land on, carrying success or a
   *  visible reason (`/integrations?<id>=connected`, `?<id>Error=…`) */
  finish(userId: string, query: OAuthCallbackQuery): Promise<string>
}

/** The core's request helpers, handed to an extension's canvas routes.
 *  Both helpers answer the response themselves when they refuse. */
export interface CanvasRouteHelpers {
  /** resolves the canvas when the caller's role covers `need` ('view' to
   *  read or export, 'edit' to change or import into it) */
  requireCanvas(req: express.Request, res: express.Response, canvasId: string, need: CanvasRole): Canvas | null
  /** the shared import rate slot (websites, repos, design files alike) */
  takeImportSlot(userId: string): boolean
  /** undo what the request has written so far, before answering a failure itself */
  undoRequest(res: express.Response): void
}

/** What an extension's tools close over, so they answer, attribute and rate-limit like Doop's own. Handed to
 *  `registerMcpTools` for each MCP request and each Doop Agent run, each time for whoever is calling then: read
 *  them as a tool runs, or as it is registered, alike (server/integrationTools.ts). */
export interface McpToolHelpers {
  /** whose tool call this is: over MCP the connected user, undefined for a session without one; in a Doop Agent
   *  run the person who asked, else the account the run is billed to */
  ownerId?: string
  /** the `agent_name` parameter an MCP agent passes; a run is named by its role and is never asked for it */
  agentName: z.ZodType<string>
  /** who the call is attributed to: over MCP the agent of that name; in a run the run's role, whatever the name */
  actorFrom(agentName?: string): Actor
  /** the canvas when the caller's role covers `need`. A Doop Agent run views any canvas its person can view, and
   *  comments on or edits only the canvas it works on */
  canvasFor(canvasId: string, need: CanvasRole): Canvas | undefined
  /** the frame when the caller's role on its canvas covers `need` */
  frameFor?(frameId: string, need: CanvasRole): Frame | undefined
  noCanvas(id: string): McpToolResult
  err(message: string): McpToolResult
  text(data: unknown): McpToolResult
  textWithNudge(data: unknown, nudge: string): McpToolResult
  /** over MCP, the human feedback waiting for the agent, claimed and appended; a run answers the result as it is,
   *  since its feedback came in its request */
  withFeedback<T extends McpToolResult>(result: T, canvasId: string, actor?: Actor): T
  /** over MCP, a nudge to call set_status; a run answers the result as it is, since it says its own status */
  withStatusNudge<T extends McpToolResult>(result: T, canvasId: string, actor?: Actor): T
  frameSummary(frame: Frame): Record<string, unknown>
  /** the MCP import rate (MCP_IMPORTS_PER_MIN) for `key`, shared by every surface */
  takeImportSlot(key: string): boolean
}

/** Credential columns of one table (`sealedText`, server/db/schema.ts), with the column that keys
 *  its rows: the boot backfill (server/secretBackfill.ts) seals what is stored there in plaintext or
 *  under a key that was rotated out. */
export interface SealedColumns {
  table: PgTable
  key: AnyPgColumn
  columns: AnyPgColumn[]
}

/** What an integration composes into frames without writing them (spec: Frame pipeline); a throwing hook is skipped */
export interface FrameCompose {
  /** its data for one frame, from memory (`loadPages` put it there); undefined: nothing to compose into it */
  frameData(canvasId: string, frameId: string): unknown
  /** the document with its part in, after Doop's: string-level, deterministic, idempotent, handed whole documents.
   *  It may change text, attributes and the head, never add, remove or reorder the body's elements: a part that
   *  does is left out of that document */
  apply(html: string, data: unknown): string
  /** the document without what `apply` added: pure and idempotent, run on every write a client sends, and on each
   *  chunk of an agent's stream joined to what came before, a document cut off part way: string level, leaving what
   *  it does not recognise (a marked element not yet closed), never parsing and serializing it. `frameId` is the
   *  frame the document was composed for: for a new frame, the one it was made from, else `''`, when `strip` must
   *  find its part by what `apply` marked alone, never by data it reads for a frame */
  strip(html: string, frameId: string): string
  /** what a render of this frame read, each retired by `doop.bumpRender(canvasId, key)`; without it, the frame's id.
   *  The package bumps each key whose data changes (and restyles the frames for clients), or a render made before
   *  is served as current */
  renderKeys?(frame: Frame): string[]
}

/** A frame write the room was told of: the frame as the store holds it after the commit, or the deleted one's id */
export type FrameWrite = { canvasId: string; frame: Frame } | { canvasId: string; frameId: string; deleted: true }

/** A frame, by the canvas it is on and its id */
export interface FrameRef {
  canvasId: string
  frameId: string
}

/** Why frames were made from others:
 *  - `page`: a page duplicated, on the same canvas;
 *  - `canvas`: a canvas duplicated by someone who may open it;
 *  - `community`: a canvas copied from the Community gallery, by someone who may not open the source;
 *  - `frame`: a frame duplicated (⌘D) or pasted, perhaps from another canvas the person may read;
 *  - `restore`: a deleted frame the editor's undo or redo brought back under a new id (`from` is gone). */
type FrameCopyReason = 'page' | 'canvas' | 'community' | 'frame' | 'restore'

/** New frames made from others, each beside the frame it was made from. The copy's HTML is its
 *  source's as it was, so every element keeps its `data-doop-id` (a page or canvas copy changes only
 *  prototype links between the copied frames). */
export interface FramesCopied {
  reason: FrameCopyReason
  frames: { from: FrameRef; to: FrameRef }[]
}

/** An element, by the canvas and frame it lives in and its `data-doop-id` */
export interface ElementRef {
  canvasId: string
  frameId: string
  elementId: string
}

/** Stamped elements copied or moved into a frame, each beside the element it came from. */
export interface ElementsCopied {
  reason: ElementCopyReason
  elements: { from: ElementRef; to: ElementRef }[]
}

/** A hook that throws (or rejects) costs only what it gives: a router not mounted, no worker, a failed
 *  connection status; logged once (server/integrationHooks.ts). */
export interface ServerExtension {
  /** URL segment and status key: /api/integrations/<id>/…, status[<id>] */
  id: string
  /** Public, signed provider webhooks; mounted before the JSON/session middleware. */
  webhookRouter?(): express.Router
  /** Start durable background work after boot hydration: a package's long-running work goes here, not
   *  in its factory, since only an accepted package's worker is started */
  startWorker?(): void
  /** merged into GET /api/integrations under `id`, asked beside every other extension's within
   *  DOOP_INTEGRATIONS_HOOK_MS and copied as JSON; one that fails, runs past the bound or answers what JSON
   *  cannot carry is `{ error }` there */
  connectionStatus?(userId: string): Promise<unknown>
  /** the OAuth round trip; the core mounts /start, /callback, /complete */
  oauth?: OAuthConnect
  /** mounted at /api/integrations/<id> (behind the session gate) */
  connectRouter?(helpers: ConnectRouteHelpers): express.Router
  /** mounted at /api/canvases/:id/<id> (behind the session gate); Doop reads the canvas's frame HTML
   *  into memory before any of its routes runs, except those in `htmlFreeCanvasRoutes` */
  canvasRouter?(helpers: CanvasRouteHelpers): express.Router
  /** the routes of `canvasRouter` that read no frame HTML, each a method and a pattern `test` reads (no
   *  `g` or `y` flag) of the path below the router's mount: `['GET', /^\/export$/]` is
   *  `GET /api/canvases/:id/<id>/export`, and the mount itself is `/`. The canvas's frames are not read
   *  into memory before these run, as for Doop's own such routes, so a frame's `html` throws there unless
   *  `doop.loadFrame` read it */
  htmlFreeCanvasRoutes?: readonly (readonly [method: string, path: RegExp])[]
  /** tools offered to every connected MCP agent and every Doop Agent run, registered with `server.registerTool`
   *  alone, each named `<id>_…` (a package's), with a `title`, the `readOnlyHint`, `destructiveHint` and
   *  `openWorldHint` annotations, an input schema made with Doop's zod and, for a tool answering
   *  `structuredContent`, an output schema of it, which its answer is checked against before its writes commit;
   *  anything else on `server` throws (server/integrationTools.ts) */
  registerMcpTools?(server: IntegrationToolRegistry, helpers: McpToolHelpers): void
  /** bullet lines describing the tools, for the agent guide (get_guide) and a Doop Agent run's system prompt */
  mcpGuideLines?: string[]
  /** run this integration's automation pull step; resolves to the run
   *  summary line ("3 new frames (9 already here)") */
  runAutomationPull?(
    step: Extract<PullStep, { provider: string }>,
    ctx: { ownerId: string; actor: Actor },
  ): Promise<string>
  /** this integration's automation step, `{ id, type: <id>, canvasId, …fields }`
   *  (`IntegrationStep`), under the shared step rules (shared/automations.ts):
   *  `schema` checks and cleans its fields as an automation is saved, and
   *  `incomplete` says in English why a saved one cannot run yet, which keeps
   *  the automation off the schedule until it can. Taken only with
   *  `runAutomationAction`: without it the step counts as not installed */
  automationStep?: {
    schema: z.ZodType<Record<string, unknown>>
    incomplete?(step: IntegrationStep): string | undefined
  }
  /** run this integration's `automationStep`: `context` is the earlier steps'
   *  sources and results as text to pass on; resolves to the run summary line
   *  and a link to what it made */
  runAutomationAction?(
    step: IntegrationStep,
    ctx: { ownerId: string; context: string },
  ): Promise<{ summary: string; url?: string }>
  /** delete what this integration keeps about a canvas, once the canvas's rows are deleted from the database
   *  (server/db/persist.ts). A notice: told in turn, after what this integration was told before
   *  has settled, a failure or a promise past DOOP_INTEGRATIONS_HOOK_MS logged; waited for at shutdown.
   *  A package that was not loaded is told at its next load (server/integrationAbsence.ts) */
  onCanvasDeleted?(canvasId: string): Promise<void> | void
  /** delete what this integration keeps for an account, before the account's canvases go
   *  (server/accountDeletion.ts), within DOOP_INTEGRATIONS_HOOK_MS; a failure stops the account's deletion.
   *  A package that was not loaded is told at its next load, after the account is gone
   *  (server/integrationAbsence.ts) */
  onUserDeleted?(userId: string): Promise<void>
  /** the credential columns of this integration's own tables */
  sealedColumns?: SealedColumns[]
  /** what this integration composes into frames (spec: Frame pipeline) */
  compose?: FrameCompose
  /** this integration's data for a person joining a canvas's room, sent in the room's `init`
   *  under `id` (the browser's `onRoomData`): JSON, or a promise of it; undefined sends none.
   *  Asked while the canvas loads for the join, so its frames' HTML may not be in memory yet,
   *  and never for a signed-out guest. A failure, or no answer within
   *  DOOP_INTEGRATIONS_HOOK_MS (5 s), is logged and the room opens without it. */
  initData?(canvasId: string, userId: string): unknown
  /** read what `compose` needs for these pages and frames; awaited by every load and one-frame render, so be quick */
  loadPages?(canvasId: string, pageIds: readonly string[], frameIds: readonly string[]): Promise<void>
  /** these pages' frame HTML left memory (store.evictIdle): drop what `loadPages` read for them */
  evictPages?(canvasId: string, pageIds: readonly string[]): void
  /** a frame was created, written or deleted: told once committed, sent to the room and stored (its row as that
   *  version was in the database, or its deletion), once per version, with the frame as that version was. A
   *  crash before the row lands means this is never told: a row this integration writes on hearing of a version
   *  never names one the database lacks. A notice, as `onCanvasDeleted` is: in turn, one at a time */
  onFrameWritten?(change: FrameWrite): Promise<void> | void
  /** frames were made from others: told once they are stored. A notice: `onFrameWritten` tells of them only
   *  once this has settled, so rows it copies are there by then */
  onFramesCopied?(copied: FramesCopied): Promise<void> | void
  /** stamped elements were copied or moved into a frame: told once the destination frame is stored.
   *  A notice: `onFrameWritten` tells of that write only once this has settled, so rows it copies or
   *  moves are there by then */
  onElementsCopied?(copied: ElementsCopied): Promise<void> | void
}

/** Doop's own integrations, compiled in. */
const BUILT_INS: readonly ServerExtension[] = [linearExtension, slackExtension, storybookExtension]

/** The built-ins, then the integration packages, which join at boot once the database is open
 *  (server/integrationLoader.ts): read it when it is used, never as a module loads. */
export const extensions: ServerExtension[] = [...BUILT_INS]

/** Is `id` one of Doop's own integrations rather than a package an operator mounted? A package cannot take a
 *  built-in's id (RESERVED_INTEGRATION_IDS). */
export function isBuiltIn(id: string): boolean {
  return BUILT_INS.some((extension) => extension.id === id)
}

/** Is this request below `/api/canvases/:id` (`path`, as `/<id>/…`) for an integration's canvas route
 *  declared in its `htmlFreeCanvasRoutes`? */
export function htmlFreeIntegrationRoute(method: string, path: string): boolean {
  const extension = extensions.find(({ id }) => path === `/${id}` || path.startsWith(`/${id}/`))
  const below = path.slice((extension?.id.length ?? 0) + 1) || '/'
  return !!extension?.htmlFreeCanvasRoutes?.some(
    ([routeMethod, pattern]) => routeMethod.toUpperCase() === method && pattern.test(below),
  )
}

/** What an extension is refused for as a package loads (server/integrationLoader.ts), beyond its MCP tools
 *  (server/integrationTools.ts), each in a few words; a test holds the built-ins to them. */
export function extensionProblems(extension: ServerExtension): string[] {
  const problems = [...routerHookProblems(extension), ...htmlFreeRouteProblems(extension.htmlFreeCanvasRoutes ?? [])]
  if (extension.automationStep && !extension.runAutomationAction)
    problems.push('automationStep has no runAutomationAction to run it')
  return problems
}

/** A router hook Express could not mount, told from the hook itself: not a function, or an async one, whose
 *  answer is a promise of a router. One that answers something else when called is found as it is mounted
 *  (`routerHook`, server/integrationHooks.ts). */
function routerHookProblems(extension: ServerExtension): string[] {
  return (['webhookRouter', 'connectRouter', 'canvasRouter'] as const).flatMap((hook) => {
    const value: unknown = extension[hook]
    if (value === undefined) return []
    if (typeof value !== 'function') return [`${hook} is not a function`]
    if (Object.prototype.toString.call(value) === '[object AsyncFunction]')
      return [`${hook} is an async function, which answers a promise of a router rather than the router`]
    return []
  })
}

/** A pattern with the `g` or `y` flag keeps its place between `test` calls, so its route would read as
 *  HTML-free only every other request. */
function htmlFreeRouteProblems(routes: NonNullable<ServerExtension['htmlFreeCanvasRoutes']>): string[] {
  return routes.flatMap((route, index) => {
    const [method, pattern] = Array.isArray(route) ? route : []
    if (typeof method !== 'string' || !(pattern instanceof RegExp))
      return [`htmlFreeCanvasRoutes entry ${index + 1} is not a method and a RegExp`]
    return ['g', 'y']
      .filter((flag) => pattern.flags.includes(flag))
      .map((flag) => `htmlFreeCanvasRoutes pattern ${String(pattern)} has the ${flag} flag`)
  })
}
