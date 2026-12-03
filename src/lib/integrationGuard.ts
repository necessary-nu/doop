/* What an integration gets wrong stays its own: the core calls a package's hooks through `guarded`,
   so one that throws never stops a frame from showing or saving, a menu or the palette from
   opening, the keyboard from working or a page from rendering. */

/* a hook that failed once is said once, not on every frame, render or key it is asked about */
const failed = new Set<string>()

/** `run`, or `fallback` when it throws, which is logged the first time per integration and hook. */
export function guarded<T>(integrationId: string, hook: string, fallback: T, run: () => T): T {
  try {
    return run()
  } catch (error) {
    const said = `${integrationId}:${hook}`
    if (!failed.has(said)) {
      failed.add(said)
      console.error(`[integrations] ${integrationId} ${hook} failed:`, error)
    }
    return fallback
  }
}
