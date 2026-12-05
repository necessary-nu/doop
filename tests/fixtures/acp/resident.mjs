import assert from 'node:assert/strict'
import { URL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

/** Fake model; real ACP process, worker, dispatcher, resident and HTTP MCP tools. */
export async function residentFixture(prompt, session, update) {
  const text = prompt
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  if (text.includes('FIXTURE_QUOTA_FAILURE')) throw new Error('Quota exhausted: private account diagnostic')
  const server = session.mcpServers[0]
  assert.equal(session.mcpServers.length, 1)
  assert.equal(server.name, 'doop')
  assert.match(session._meta.antigravity.systemPrompt.append, /screenshot_frame/)
  const client = new Client({ name: 'fake-antigravity', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) },
    }),
  )
  try {
    const listed = (await client.listTools()).tools.map((tool) => tool.name)
    assert.ok(listed.includes('create_frame') && listed.includes('screenshot_frame'))
    assert.ok(!listed.includes('run_shell_command'))
    const created = await client.callTool({
      name: 'create_frame',
      arguments: {
        name: text.includes('FIXTURE_SKIP_SCREENSHOT') ? 'Unchecked fixture' : 'Verified fixture',
        width: 240,
        height: 160,
        x: 0,
        y: 0,
        html: '<!doctype html><html><head><title>Fixture</title></head><body style="margin:0"><h1>ACP fixture</h1></body></html>',
      },
    })
    assert.ok(!created.isError, JSON.stringify(created.content))
    const id = created.content.find((part) => part.type === 'text').text.match(/created frame (\S+)/)?.[1]
    assert.ok(id)
    // Display reports are deliberately repeated: they must never execute tools again.
    for (let i = 0; i < 2; i++)
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'create',
        title: 'private raw title',
        status: 'completed',
        kind: 'edit',
      })
    if (!text.includes('FIXTURE_SKIP_SCREENSHOT')) {
      const screenshot = await client.callTool({ name: 'screenshot_frame', arguments: { frame_id: id } })
      assert.ok(!screenshot.isError)
      assert.ok(screenshot.content.some((part) => part.type === 'image'))
    }
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Fixture completed the canvas task.' },
    })
  } finally {
    await client.close()
  }
}
