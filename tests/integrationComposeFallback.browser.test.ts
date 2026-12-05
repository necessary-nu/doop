import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { mountPackage } from './integrationFixtures.ts'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Page } from 'puppeteer-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/screenshot'
import type { ClientMessage, Frame, ServerMessage } from '../shared/types'
import { browserRig, pagePerTest } from './browser'
import { Client, startServer, type Server } from './harness'

/* A package's part of what a frame shows, in the real app against a server with the fixture package
   mounted (spec: integration packages, Frame pipeline). The fixture upper-cases the text of the
   elements its data names, on the server and, with the data the room hands it, in the browser.
   Where its client composes, the browser is sent the frame's source and composes the part itself;
   where its client did not load, or for a signed-out guest, who is sent no package's data, the
   server sends the frame with the part composed in. Either way the frame shows it. */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')
const DESIGN =
  '<!doctype html><html><head></head><body style="margin:0"><h1 data-doop-id="title">Hello world</h1><p data-doop-id="note">quiet note</p></body></html>'

describe.skipIf(!findBrowserPath())('a package’s part of a frame, whether or not its client composes', () => {
  const pages = pagePerTest()
  let server: Server
  let packagesDir: string
  let owner: Client
  let canvasId: string

  beforeAll(async () => {
    packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
    mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
    server = await startServer({
      NODE_ENV: 'production',
      BETTER_AUTH_SECRET: 'only-for-the-local-browser-test',
      DOOP_INTEGRATIONS_DIR: packagesDir,
    })
    symlinkSync(browserRig().builtDir, path.join(server.dataDir, 'dist'), 'junction')
    owner = await new Client(server).signUp('compose-fallback@test.dev', 'Owner')
    const canvas = await (await owner.post('/api/canvases', { name: 'Composed' })).json()
    canvasId = canvas.id
    const frame = (await (
      await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Page', html: DESIGN, width: 400, height: 200 })
    ).json()) as Frame
    const upper = await owner.put(`/api/canvases/${canvasId}/fixture/upper`, {
      frameId: frame.id,
      elementIds: ['title'],
    })
    expect(upper.status).toBe(204)
    expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
  }, 60_000)

  afterAll(async () => {
    await server?.stop()
    if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
  })

  /** The room's traffic as the page sends and gets it. */
  async function watchRoom(page: Page) {
    const sent: ClientMessage[] = []
    const received: ServerMessage[] = []
    const cdp = await page.createCDPSession()
    await cdp.send('Network.enable')
    cdp.on('Network.webSocketFrameSent', ({ response }) => sent.push(JSON.parse(response.payloadData) as ClientMessage))
    cdp.on('Network.webSocketFrameReceived', ({ response }) =>
      received.push(JSON.parse(response.payloadData) as ServerMessage),
    )
    return {
      join: () => sent.find((message) => message.type === 'join'),
      /** the HTML the room's `init` carried for the frame */
      sentHtml: () => {
        const init = received.find((message) => message.type === 'init')
        return init?.type === 'init' ? init.canvas.frames.find((frame) => frame.name === 'Page')?.html : undefined
      },
    }
  }

  /** Open the canvas, signed in as the owner unless `guest`, with `before` done before the page loads. */
  async function open({ guest = false, before }: { guest?: boolean; before?: (page: Page) => Promise<void> } = {}) {
    const page = await pages.open()
    await page.setViewport({ width: 1280, height: 900 })
    const logged: string[] = []
    page.on('console', (message) => {
      if (message.type() === 'error') logged.push(message.text())
    })
    /* the file's pages share one browser context, and so its cookies */
    const context = page.browserContext()
    if (guest) await context.deleteCookie(...(await context.cookies()))
    else
      await context.setCookie(...Array.from(owner.cookies, ([name, value]) => ({ name, value, domain: 'localhost' })))
    const room = await watchRoom(page)
    await before?.(page)
    await page.goto(`${server.base}/c/${canvasId}`)
    const iframe = await page.waitForSelector('iframe[title="Page"]')
    const doc = (await iframe!.contentFrame())!
    await doc.waitForFunction(() => document.querySelector('h1')?.textContent === 'HELLO WORLD')
    expect(await doc.$eval('p', (el) => el.textContent)).toBe('quiet note')
    return { page, room, logged }
  }

  it('composes the part in the browser where the package’s client loaded, sent the frame’s source', async () => {
    const { room, logged } = await open()
    expect(room.join()).toMatchObject({ composesFrames: true, composesIntegrations: ['fixture'] })
    expect(room.sentHtml()).toContain('>Hello world</h1>')
    expect(room.sentHtml()).not.toContain('data-fixture-upper')
    expect(logged.filter((line) => line.includes('[integrations]'))).toEqual([])
  })

  it('shows the part the server composed in where the package’s client did not load', async () => {
    const { room, logged } = await open({
      before: async (page) => {
        await page.setRequestInterception(true)
        page.on('request', (request) => {
          if (new URL(request.url()).pathname === '/integrations/fixture/client.js')
            return void request.respond({ status: 500, body: '' })
          void request.continue()
        })
      },
    })
    expect(logged).toContainEqual(expect.stringContaining('[integrations] fixture did not load in this browser'))
    expect(room.join()).toMatchObject({ composesFrames: true, composesIntegrations: [] })
    expect(room.sentHtml()).toContain('>HELLO WORLD</h1>')
  })

  it('shows a signed-out guest the part the server composed in', async () => {
    const { room } = await open({ guest: true })
    expect(room.join()).toMatchObject({ composesFrames: true, composesIntegrations: [] })
    expect(room.sentHtml()).toContain('>HELLO WORLD</h1>')
  })
})
