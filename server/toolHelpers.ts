import { z } from 'zod'
import { env } from './env.ts'

/**
 * What a tool answers with and the call context it names, the same for Doop's MCP tools (server/mcp.ts) and for the
 * integrations' tools wherever they run (server/integrationTools.ts, over MCP and in a Doop Agent run), so a tool
 * answers alike on every surface.
 */

/** Data as JSON, a string as it is. */
export function text(data: unknown) {
  return { content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] }
}

/** Result payload plus a workflow nudge the agent reads at its decision point. */
export function textWithNudge(data: unknown, nudge: string) {
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify(data, null, 2) },
      { type: 'text' as const, text: nudge },
    ],
  }
}

export function err(message: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true }
}

/** The name an MCP agent passes on every call; a Doop Agent run is named by its role instead. */
export const agentName = z
  .string()
  .describe(
    'Your display name, shown live to everyone on the canvas (e.g. "Claude", "Codex"). Reuse the SAME name on every call so your work is attributed consistently.',
  )

/* importing writes a potentially large HTML frame, so keep it at the same
   conservative per-user rate as the browser UI's import endpoint */
const importHits = new Map<string, number[]>()

/** One import for `key` (an account, else an agent's name), or false past MCP_IMPORTS_PER_MIN in the last minute. */
export function takeImportSlot(key: string): boolean {
  const now = Date.now()
  const hits = (importHits.get(key) ?? []).filter((t) => now - t < 60_000)
  if (hits.length >= env.MCP_IMPORTS_PER_MIN) return false
  hits.push(now)
  importHits.set(key, hits)
  return true
}
