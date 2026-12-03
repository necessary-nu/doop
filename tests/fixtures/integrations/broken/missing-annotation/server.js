/* A package one of whose MCP tools leaves openWorldHint unset, and another has no title. */
export default function missingAnnotation(doop) {
  return {
    id: 'missing-annotation',
    registerMcpTools(server, helpers) {
      server.registerTool(
        'half_annotated',
        {
          title: 'Refused tool',
          description: 'A tool the loader refuses.',
          annotations: { readOnlyHint: true, destructiveHint: false },
          inputSchema: { canvas_id: doop.zod.string() },
        },
        () => helpers.text('never called'),
      )
      server.registerTool(
        'untitled',
        {
          description: 'A tool the loader refuses.',
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: { canvas_id: doop.zod.string() },
        },
        () => helpers.text('never called'),
      )
    },
  }
}
