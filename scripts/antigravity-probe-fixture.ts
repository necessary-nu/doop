import express from 'express'
import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import sharp from 'sharp'

/** Local, disposable compatibility fixture; stores only tool names and a harmless counter. */
export async function probeFixture() {
  const token = randomBytes(32).toString('hex')
  const calls: string[] = []
  let mutations = 0
  const image = (
    await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ee3300' } })
      .png()
      .toBuffer()
  ).toString('base64')
  const app = express()
  app.use(express.json())
  app.post('/mcp', async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.status(403).end()
      return
    }
    const server = new Server({ name: 'doop', version: '1' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          name: 'read_canvas',
          description: 'Read the disposable probe canvas.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'edit_canvas',
          description: 'Increment a disposable in-memory counter once.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'screenshot',
          description: 'View a screenshot of the disposable probe canvas.',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    }))
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      calls.push(params.name)
      if (params.name === 'screenshot') return { content: [{ type: 'image', data: image, mimeType: 'image/png' }] }
      if (params.name === 'edit_canvas') mutations++
      return { content: [{ type: 'text', text: JSON.stringify({ canvas: 'probe', mutations }) }] }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  return {
    mcp: {
      type: 'http' as const,
      name: 'doop',
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    },
    summary: () => ({ calls, mutations }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}
