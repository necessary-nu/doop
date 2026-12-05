/* A package whose id, `get`, starts names Doop has: its get_canvas, as a tool Doop added after the package was
   written would be, is Doop's. It loads without that tool, and its get_weather is offered. */
export default function colliding(doop) {
  const tool = (name, title) => (server, helpers) =>
    server.registerTool(
      name,
      {
        title,
        description: `${title}, from the colliding package.`,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        inputSchema: { canvas_id: doop.zod.string() },
      },
      () => helpers.text({ from: 'get' }),
    )
  return {
    id: 'get',
    registerMcpTools(server, helpers) {
      tool('get_canvas', 'Colliding canvas')(server, helpers)
      tool('get_weather', 'Read the weather')(server, helpers)
    },
  }
}
