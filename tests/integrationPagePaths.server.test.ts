import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mountPackage } from './integrationFixtures.ts'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { INTEGRATION_IMPORTS, isAppPage } from '../shared/integrationPage'
import { startServer, type Server } from './harness.ts'

/* The paths under /integrations a production server answers: a loaded package's files, and the
   Integrations page itself, which a direct load reaches with or without its trailing slash
   (spec: integration packages, Client loading). */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')

let server: Server
let packagesDir: string

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  server = await startServer({
    NODE_ENV: 'production',
    BETTER_AUTH_SECRET: 'only-for-the-local-page-test',
    DOOP_INTEGRATIONS_DIR: packagesDir,
  })
  /* a client build of the shape `vite build` writes, which the server reads on the first page request */
  const dist = path.join(server.dataDir, 'dist')
  mkdirSync(path.join(dist, '.vite'), { recursive: true })
  writeFileSync(
    path.join(dist, 'index.html'),
    '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
  )
  const entries = Object.values(INTEGRATION_IMPORTS).map((source, i) => [
    source,
    { file: `assets/${i}.js`, isEntry: true },
  ])
  writeFileSync(path.join(dist, '.vite', 'manifest.json'), JSON.stringify(Object.fromEntries(entries)))
})

afterAll(async () => {
  await server?.stop()
  rmSync(packagesDir, { recursive: true, force: true })
})

it('answers the app page for the Integrations page, its trailing slash included', async () => {
  for (const pathname of ['/integrations', '/integrations/']) {
    const res = await fetch(`${server.base}${pathname}`)
    expect(res.status, pathname).toBe(200)
    expect(res.headers.get('content-type'), pathname).toMatch(/^text\/html/)
    expect(isAppPage(await res.text()), pathname).toBe(true)
  }
})

it('still answers a package’s files, and nothing else under a package’s folder', async () => {
  const client = await fetch(`${server.base}/integrations/fixture/client.js`)
  expect(client.status).toBe(200)
  expect(client.headers.get('content-type')).toMatch(/^text\/javascript/)
  for (const pathname of ['/integrations/fixture/server.js', '/integrations/no-such-package/client.js']) {
    expect((await fetch(`${server.base}${pathname}`)).status, pathname).toBe(404)
  }
})
