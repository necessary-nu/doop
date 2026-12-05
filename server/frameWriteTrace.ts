import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Which frames a piece of work wrote itself. Each frame write the room is told of (`broadcast` in server/actions.ts)
 * is noted in the async context the write was made in, so work that runs beside it (a person's save, another agent's
 * call) is never counted as its own. A Doop Agent run counts an integration tool call's changes by it
 * (server/resident.ts), where a version moving during the call says nothing of who moved it.
 */
const tracing = new AsyncLocalStorage<Set<string> | undefined>()

/** `work`'s answer, and the ids of the frames it created or wrote. */
export async function tracingFrameWrites<T>(
  work: () => Promise<T>,
): Promise<{ result: T; written: ReadonlySet<string> }> {
  const written = new Set<string>()
  const result = await tracing.run(written, work)
  return { result, written }
}

/** Run `work` outside any frame-write trace (background ticks, detached jobs), so its writes are never counted as
 *  belonging to whichever tool call scheduled it. */
export function untraced<T>(work: () => T): T {
  return tracing.run(undefined, work)
}

/** A frame was created or written in this async context: noted for the work tracing it, if any. */
export function noteFrameWritten(frameId: string): void {
  tracing.getStore()?.add(frameId)
}
