/** How long the page waits for each listed client.js before the app mounts without it (src/main.tsx). */
export const INTEGRATION_CLIENT_LOAD_MS = 5_000

/** A package's client.js, or a rejection once it has not loaded within `INTEGRATION_CLIENT_LOAD_MS`:
 *  a response that never completes, or a module that awaits forever, would otherwise keep the app
 *  from mounting. A module arriving later still runs but is never handed back, so it is never
 *  registered: the app has mounted without it, and a slot read as the app mounts (the marker
 *  chain) would have it only in part. The page says it timed out until the next load. */
export function importClient(url: string): Promise<{ default?: unknown }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`client.js timed out after ${INTEGRATION_CLIENT_LOAD_MS / 1000} s`)),
      INTEGRATION_CLIENT_LOAD_MS,
    )
    void (import(/* @vite-ignore */ url) as Promise<{ default?: unknown }>)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer))
  })
}
