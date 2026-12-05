import { appendFileSync } from 'node:fs'

/* A package whose factory subscribes to canvas events and which the loader then refuses, for a
   tool whose name is not its own (Doop's get_canvas): its listener must never hear an event. Each
   one it heard would be a line in the file DOOP_INTEGRATION_REFUSED_LISTENER__EVENTS names. */
export default function refusedListener(doop) {
  doop.onCanvasEvent((canvasId, event) => appendFileSync(doop.config.EVENTS, `${canvasId} ${event.type}\n`))
  return {
    id: 'refused-listener',
    registerMcpTools(server, helpers) {
      server.registerTool(
        'get_canvas',
        {
          title: 'Refused tool',
          description: 'A tool the loader refuses.',
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: { canvas_id: doop.zod.string() },
        },
        () => helpers.text('never called'),
      )
    },
  }
}
