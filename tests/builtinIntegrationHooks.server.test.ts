import { afterAll, beforeAll, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'
import { sql } from './stoppedDatabase.ts'

/*
 * The built-in integrations on the ServerExtension hooks (.context/specs/integration-packages.md,
 * "Built-ins on the same hooks"), on a real server and database: a deleted canvas takes its
 * Storybook sources with it (onCanvasDeleted, called from persist.deleteCanvas), and a deleted
 * account its Slack and Linear installations and unfinished installs (onUserDeleted, called from
 * purgeUserData). Everyone else's rows stay. The rows are written and read with the server stopped
 * (the embedded database takes one process at a time).
 */

let server: Server
let leaving: Client
let staying: Client
let leavingId = ''
let stayingId = ''
let deletedCanvas = ''
let keptCanvas = ''

const idOf = async (client: Client) => ((await (await client.get('/api/me')).json()) as { id: string }).id
const newCanvas = async (client: Client, name: string) =>
  ((await (await client.post('/api/canvases', { name })).json()) as { id: string }).id

/** One user's Slack and Linear agent installations and an install of each they never finished. */
const agentRows = (userId: string): [string, unknown[]][] => [
  [
    'insert into slack_installations (team_id, user_id, bot_user_id, name, bot_token, connected_at) values ($1, $2, $3, $4, $5, 1)',
    [`T-${userId}`, userId, 'B1', 'Slack workspace', 'xoxb-token'],
  ],
  ['insert into slack_oauth_states (hash, user_id, expires_at) values ($1, $2, $3)', [`s-${userId}`, userId, 2e12]],
  [
    'insert into linear_installations (organization_id, user_id, app_user_id, name, access_token, refresh_token, expires_at, connected_at) values ($1, $2, $3, $4, $5, $6, $7, 1)',
    [`O-${userId}`, userId, 'A1', 'Linear workspace', 'lin-access', 'lin-refresh', 2e12],
  ],
  [
    'insert into linear_oauth_states (hash, user_id, verifier, expires_at) values ($1, $2, $3, $4)',
    [`l-${userId}`, userId, 'verifier', 2e12],
  ],
]

const sourceRow = (canvasId: string): [string, unknown[]] => [
  "insert into storybook_sources (id, canvas_id, url, components, tokens, created_by, created_at) values ($1, $2, 'http://localhost:6006/', '[]', '[]', $3, 1)",
  [`sb-${canvasId}`, canvasId, stayingId],
]

beforeAll(async () => {
  server = await startServer()
  leaving = await new Client(server).signUp('hooks-leaving@test.dev', 'Leaving')
  staying = await new Client(server).signUp('hooks-staying@test.dev', 'Staying')
  leavingId = await idOf(leaving)
  stayingId = await idOf(staying)
  deletedCanvas = await newCanvas(staying, 'Deleted')
  keptCanvas = await newCanvas(staying, 'Kept')
  await server.settleWrites()
  await server.stop({ keepData: true })
  sql(server.dataDir, [
    ...agentRows(leavingId),
    ...agentRows(stayingId),
    sourceRow(deletedCanvas),
    sourceRow(keptCanvas),
  ])
  server = await startServer({}, server.dataDir)

  expect((await staying.delete(`/api/canvases/${deletedCanvas}`)).status).toBe(200)
  expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
  await server.settleWrites()
  await server.stop({ keepData: true })
}, 90_000)

afterAll(() => server?.stop())

it("deletes a canvas's Storybook sources with it, and no other canvas's", () => {
  const [sources] = sql(server.dataDir, [['select canvas_id from storybook_sources']])
  expect(sources).toEqual([{ canvas_id: keptCanvas }])
})

it("deletes a leaving account's agent installations and unfinished installs, and nobody else's", () => {
  const owners = sql(
    server.dataDir,
    ['slack_installations', 'slack_oauth_states', 'linear_installations', 'linear_oauth_states'].map((table) => [
      `select user_id from ${table}`,
    ]),
  )
  expect(owners).toEqual(Array.from({ length: 4 }, () => [{ user_id: stayingId }]))
})
