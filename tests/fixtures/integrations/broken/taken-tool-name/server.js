/* A package whose MCP tools take the names of other integrations' tools: the built-in Linear's, and the fixture package's, which loads before it. */
export default function takenToolName(doop) {
  return {
    id: 'taken-tool-name',
    registerMcpTools(server, helpers) {
      server.registerTool(
        'get_linear_issue',
        {
          title: 'Refused tool',
          description: 'A tool the loader refuses.',
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: { canvas_id: doop.zod.string() },
        },
        () => helpers.text('never called'),
      )
      server.registerTool(
        'fixture_note',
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
