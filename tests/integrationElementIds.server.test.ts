import { mkdtempSync, rmSync } from 'node:fs'
import { mountPackage } from './integrationFixtures.ts'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { COMPOSES_HEADER, COMPOSES_INTEGRATIONS_HEADER } from '../shared/frameCompose.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * `doop.ensureElementIds` (spec: .context/specs/integration-packages.md, Server API): a package
 * makes many elements of one frame addressable at once, in one annotation write, and is answered
 * only once the frame carrying the ids is stored, so the rows it writes next never name an id the
 * stored frame lacks. The fixture package answers the frame's row as it reads it the moment the
 * stamp answers.
 */

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'integrations', 'fixture')
const DESIGN =
  '<!doctype html><html><head></head><body><h1>Title</h1><p>One</p><p data-doop-id="kept01">Two</p></body></html>'
const SELECTORS = ['body > h1', 'body > p:nth-of-type(1)', 'body > p:nth-of-type(2)', 'body > section']

let server: Server
let packagesDir: string
let owner: Client
let canvas: Canvas
let frame: Frame

const stamp = (selectors: string[]) =>
  owner.post(`/api/canvases/${canvas.id}/fixture/element-ids`, { frameId: frame.id, selectors })
const current = async (): Promise<Frame> =>
  ((await (await owner.get(`/api/canvases/${canvas.id}`)).json()) as Canvas).frames.find((f) => f.id === frame.id)!
const versions = async (): Promise<unknown[]> => (await owner.get(`/api/frames/${frame.id}/versions`)).json()

beforeAll(async () => {
  packagesDir = mkdtempSync(path.join(tmpdir(), 'doop-integrations-'))
  mountPackage(FIXTURE, path.join(packagesDir, 'fixture'))
  server = await startServer({ DOOP_INTEGRATIONS_DIR: packagesDir })
  owner = await new Client(server).signUp('integration-element-ids@test.dev', 'Owner')
  canvas = await (await owner.post('/api/canvases', { name: 'Stamped' })).json()
  frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Home', html: DESIGN })).json()
  const approved = await owner.put(`/api/frames/${frame.id}/approval`, {
    status: 'ready_for_dev',
    expectedUpdatedAt: frame.updatedAt,
  })
  expect(approved.status).toBe(200)
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (packagesDir) rmSync(packagesDir, { recursive: true, force: true })
})

it('stamps every element in one annotation write, answering once the frame is stored', async () => {
  const before = await current()
  const versionsBefore = (await versions()).length
  const res = await stamp(SELECTORS)
  expect(res.status).toBe(200)
  const { ids, frameId, stored } = (await res.json()) as { ids: (string | null)[]; frameId: string; stored: string }
  expect(frameId).toBe(frame.id)
  /* a new id for each element without one, the one it wears otherwise, null where nothing is */
  expect(ids).toEqual([expect.stringMatching(/^[a-z0-9]{6}$/), expect.stringMatching(/^[a-z0-9]{6}$/), 'kept01', null])
  expect(new Set(ids).size).toBe(4)
  /* read the moment it answered: the row already carries every id, the frame's debounced
     write would not have */
  for (const id of ids.slice(0, 3)) expect(stored).toContain(`data-doop-id="${id}"`)

  const after = await current()
  for (const id of ids.slice(0, 3)) expect(after.html).toContain(`data-doop-id="${id}"`)
  /* one annotation: a step past the version before, the author and sign-off as they were, no version */
  expect(after.updatedAt).toBe(before.updatedAt + 1)
  expect(after.updatedBy).toBe(before.updatedBy)
  expect(after.approval?.status).toBe('ready_for_dev')
  expect((await versions()).length).toBe(versionsBefore)
})

it('answers the same ids when asked again, writing nothing', async () => {
  const first = (await (await stamp(SELECTORS)).json()) as { ids: (string | null)[] }
  const before = await current()
  const again = (await (await stamp([...SELECTORS].reverse())).json()) as { ids: (string | null)[] }
  expect(again.ids).toEqual([...first.ids].reverse())
  expect((await current()).updatedAt).toBe(before.updatedAt)
})

it('answers nothing for a frame that is not there', async () => {
  const res = await owner.post(`/api/canvases/${canvas.id}/fixture/element-ids`, {
    frameId: 'no-such-frame',
    selectors: SELECTORS,
  })
  expect(res.status).toBe(409)
})

it('stamps an element the live document shows with a package’s part composed in', async () => {
  const shown = (await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, {
      name: 'Shown',
      html: '<!doctype html><html><head></head><body><div class="card"><h1 data-doop-id="title">Hello world</h1></div></body></html>',
    })
  ).json()) as Frame
  const upper = await owner.put(`/api/canvases/${canvas.id}/fixture/upper`, {
    frameId: shown.id,
    elementIds: ['title'],
  })
  expect(upper.status).toBe(204)
  const stampCard = (snippet: string) =>
    owner.post(`/api/frames/${shown.id}/element-id`, { selector: 'body > div', snippet })

  /* an excerpt of another element, in neither the source nor the composed document: refused */
  expect((await stampCard('<div class="card"><h1 data-doop-id="title">Goodbye</h1></div>')).status).toBe(409)
  /* the runtime's excerpt of the card as the fixture composed it: its title upper-cased and marked */
  const res = await stampCard(
    '<div class="card"><h1 data-doop-id="title" data-fixture-upper="Hello world">HELLO WORLD</h1></div>',
  )
  expect(res.status).toBe(200)
  const { elementId } = (await res.json()) as { elementId: string }
  /* read as a browser that composes the fixture's part itself is sent it: the source */
  const sources = await owner.req(`/api/canvases/${canvas.id}`, {
    headers: { [COMPOSES_HEADER]: '1', [COMPOSES_INTEGRATIONS_HEADER]: 'fixture' },
  })
  const stored = ((await sources.json()) as Canvas).frames.find((f) => f.id === shown.id)!
  expect(stored.html).toContain(`<div class="card" data-doop-id="${elementId}">`)
  expect(stored.html).toContain('>Hello world</h1>')
})
