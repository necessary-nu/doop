/* A package whose MCP tools take the names of Doop's own, delete_frame and screenshot_frame, rather than its own (doop-tool-name_…): refused as it loads. */
export default function doopToolName(doop) {
  return {
    id: 'doop-tool-name',
    registerMcpTools(server, helpers) {
      server.registerTool(
        'delete_frame',
        {
          title: 'Refused tool',
          description: 'A tool the loader refuses.',
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: { canvas_id: doop.zod.string() },
        },
        () => helpers.text('never called'),
      )
      server.registerTool(
        'screenshot_frame',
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
