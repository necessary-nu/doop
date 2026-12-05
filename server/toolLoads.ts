import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { settleForRead } from './propagation.ts'
import { store } from './store.ts'
import { detached } from './journal.ts'
import { runOperation } from './workBudget.ts'
import { WriteRefusedError } from './writeRefusal.ts'

/** The canvases a tool call names: `canvas_id`, and the canvases of
 *  `frame_id` / `frame_ids`. */
export function argsCanvases(args: unknown): string[] {
  if (!args || typeof args !== 'object') return []
  const { canvas_id, frame_id, frame_ids } = args as Record<string, unknown>
  const ids = new Set<string>()
  if (typeof canvas_id === 'string') ids.add(canvas_id)
  for (const id of [frame_id, ...(Array.isArray(frame_ids) ? frame_ids : [])]) {
    const canvasId = typeof id === 'string' ? store.getFrame(id)?.canvasId : undefined
    if (canvasId) ids.add(canvasId)
  }
  return [...ids]
}

/** Load the canvases a tool call names and hold them while `run` works, so
 *  tools keep reading the store synchronously and a slow one (an import
 *  waiting on another service) keeps its canvas (store.load, store.hold). */
export async function withArgsCanvases<T>(
  args: unknown,
  run: () => T | Promise<T>,
  tool = '',
  canRead?: (canvasId: string) => boolean,
): Promise<T> {
  const canvasIds = argsCanvases(args).filter((id) => !canRead || canRead(id))
  await Promise.all(canvasIds.map((id) => store.load(id)))
  const releases = canvasIds.map((id) => store.hold(id))
  try {
    /* a check right after a component change sees it, not the frame as it was queued */
    await settleForRead(tool, canvasIds)
    /* one tool call is one operation: a work budget of its own (server/workBudget.ts) and a
       write boundary of its own (server/journal.ts), committed when the tool returns.
       Detached from the HTTP request that carries it, so the calls of one batch never
       share a boundary and none waits on the response to be sent */
    return await detached(() => runOperation(`mcp ${tool || 'tool'}`, canvasIds[0], run))
  } finally {
    for (const release of releases) release()
  }
}

const registered = new WeakMap<McpServer, string[]>()

/** Every tool registered on `server` from here on runs each call as an
 *  operation of its own that loads and holds its canvases
 *  (`withArgsCanvases`), and is named by `registeredTools`. A tool with an
 *  input schema is called with (args, extra), one without with (extra) alone,
 *  and its call is an operation all the same. */
export function loadToolTargets(server: McpServer, canRead?: (canvasId: string) => boolean): void {
  type Register = typeof server.registerTool
  type Callback = Parameters<Register>[2]
  const register: Register = server.registerTool.bind(server)
  const names: string[] = []
  registered.set(server, names)
  server.registerTool = ((name: string, config: Parameters<Register>[1], callback: Callback) => {
    const takesArgs = (config as { inputSchema?: unknown }).inputSchema !== undefined
    const tool = register(name, config, (async (...params: unknown[]) => {
      const forward = () => (callback as (...forwarded: unknown[]) => unknown)(...params)
      try {
        return await withArgsCanvases(takesArgs ? params[0] : undefined, forward, name, canRead)
      } catch (error) {
        /* thrown out of the operation, which undid the write: the agent hears why */
        if (error instanceof WriteRefusedError)
          return { content: [{ type: 'text' as const, text: `Error: ${error.message}` }], isError: true }
        throw error
      }
    }) as unknown as Callback)
    names.push(name)
    return tool
  }) as Register
}

/** The names of the tools registered on `server` since `loadToolTargets`, in order. */
export function registeredTools(server: McpServer): readonly string[] {
  return registered.get(server) ?? []
}
