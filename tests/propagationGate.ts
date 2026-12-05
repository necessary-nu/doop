import * as propagation from '../server/propagation.ts'

/* Holds every frame's turn of the propagation queue's `propagate` task until the test lets it go, so a test can have
   component changes queued on a canvas for as long as it needs, without racing the queue's ticks. Each turn then
   does nothing. `restore` puts the canvas write entry's own turn back. */
export function gatePropagation() {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  let open = false
  const was = propagation.routeFrameTask('propagate', async () => {
    await released
    return {}
  })
  return {
    get open() {
      return open
    },
    release() {
      open = true
      release()
    },
    restore() {
      if (was) propagation.routeFrameTask('propagate', was)
    },
  }
}
