/* A package whose registerMcpTools uses the McpServer for more than registerTool. */
export default function registersPrompt() {
  return {
    id: 'registers-prompt',
    registerMcpTools(server) {
      server.registerPrompt('fixture_prompt', { title: 'A prompt' }, () => ({ messages: [] }))
    },
  }
}
