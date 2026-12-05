import { expect, it } from 'vitest'
import type { IntegrationServerApi } from '../server/integrationApi.ts'

/* `doop.getCanvas`, `getFrame` and `loadFrame` answer the store's own canvas and frame, live (spec:
   .context/specs/integration-packages.md, Server API): typed deeply read-only, so a package that
   changes one fails to type-check rather than changing Doop's memory behind its write boundary.
   What is checked here is checked by `bun run typecheck`: each line marked must not compile. */

function changesWhatItRead(doop: IntegrationServerApi) {
  const canvas = doop.getCanvas('canvas')!
  // @ts-expect-error a canvas is a live view, read-only
  canvas.name = 'Renamed'
  // @ts-expect-error and so are its lists
  canvas.frames.push(canvas.frames[0]!)
  // @ts-expect-error and what is in them
  canvas.frames[0]!.name = 'Renamed'
  const frame = doop.getFrame('frame')!
  // @ts-expect-error a frame is too
  frame.html = '<p>changed</p>'
  void doop.loadFrame('frame').then((loaded) => {
    // @ts-expect-error and one read into memory
    loaded!.name = 'Renamed'
  })
  const scoped: Promise<string | undefined> = doop.withFrames('canvas', ['frame'], async () => {
    const inside = doop.getFrame('frame')
    // @ts-expect-error and one held inside withFrames
    inside!.html = '<p>changed</p>'
    return inside?.html
  })
  /* reading, and handing what was read back to the API, still compile */
  return [canvas.frames.map((f) => f.name), frame.html, doop.canvasRole('user', canvas), scoped]
}

it('types what doop.getCanvas and doop.getFrame answer as read-only', () => {
  expect(changesWhatItRead).toBeTypeOf('function')
})
