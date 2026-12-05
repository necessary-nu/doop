import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, type Server } from './harness.ts'

/* Regression tests for access-control boundaries fixed across auth,
   workspaces, WebSockets, previews, sync flow, skills, and account deletion. */

let server: Server

beforeAll(async () => {
  server = await startServer({ RESIDENT_TASK_LIMIT: '10' })
}, 70_000)

afterAll(() => server?.stop())

function connectRoom(canvasId: string, cookie: string): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${server.base.replace(/^http/, 'ws')}/ws`, { headers: { Cookie: cookie } })
    const closed = new Promise<number>((res) => ws.once('close', (code) => res(code)))
    ws.once('error', reject)
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'join',
          canvasId,
          clientId: `c-${Math.random().toString(36).slice(2)}`,
          name: 'Collab',
          kind: 'user',
        }),
      )
    })
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string }
      if (msg.type === 'init') resolve({ ws, closed })
    })
  })
}

describe('access-control regressions', () => {
  it('hides emails on /members and skills on /skills from share-link editors (#3, #13)', async () => {
    const owner = await new Client(server).signUp('ac-owner@test.dev', 'AC Owner')
    const visitor = await new Client(server).signUp('ac-visitor@test.dev', 'AC Visitor')
    const canvas = (await (await owner.post('/api/canvases', { name: 'Shared' })).json()) as { id: string }

    expect(
      (
        await owner.post('/api/skills', {
          handle: 'secret-skill',
          description: 'Private team skill',
          body: 'Top secret instructions for the team',
        })
      ).status,
    ).toBe(200)
    expect((await owner.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'edit' })).status).toBe(200)

    const ownerMembers = (await (await owner.get(`/api/canvases/${canvas.id}/members`)).json()) as { email: string }[]
    expect(ownerMembers[0]?.email).toBe('ac-owner@test.dev')

    const visitorMembers = (await (await visitor.get(`/api/canvases/${canvas.id}/members`)).json()) as {
      email: string
    }[]
    expect(visitorMembers[0]?.email).toBe('')

    const ownerSkills = (await (await owner.get(`/api/canvases/${canvas.id}/skills`)).json()) as {
      skills: { handle: string }[]
    }
    expect(ownerSkills.skills.map((s) => s.handle)).toContain('secret-skill')

    const visitorSkills = (await (await visitor.get(`/api/canvases/${canvas.id}/skills`)).json()) as {
      skills: { handle: string }[]
    }
    expect(visitorSkills.skills).toEqual([])
  })

  it('blocks non-member share-link editors from publishing workspace libraries (#5)', async () => {
    const owner = await new Client(server).signUp('lib-owner@test.dev', 'Lib Owner')
    const outsider = await new Client(server).signUp('lib-outsider@test.dev', 'Lib Outsider')
    const ws = (await (await owner.post('/api/workspaces', { name: 'Team Lib' })).json()) as { id: string }
    const canvas = (await (await owner.post('/api/canvases', { name: 'Kit', workspaceId: ws.id })).json()) as {
      id: string
    }
    expect((await owner.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'edit' })).status).toBe(200)

    const pub = await outsider.post(`/api/canvases/${canvas.id}/library/publish`, {})
    expect(pub.status).toBe(403)
    const unpub = await outsider.delete(`/api/canvases/${canvas.id}/library`)
    expect(unpub.status).toBe(403)
  })

  it('disconnects an active WebSocket when a collaborator is removed (#4)', async () => {
    const owner = await new Client(server).signUp('ws-owner@test.dev', 'WS Owner')
    const collab = await new Client(server).signUp('ws-collab@test.dev', 'WS Collab')
    const collabId = ((await (await collab.get('/api/me')).json()) as { id: string }).id
    const canvas = (await (await owner.post('/api/canvases', { name: 'Live Room' })).json()) as { id: string }

    expect((await owner.post(`/api/canvases/${canvas.id}/members`, { email: 'ws-collab@test.dev' })).status).toBe(200)
    const { ws, closed } = await connectRoom(canvas.id, collab.header())
    try {
      expect((await owner.delete(`/api/canvases/${canvas.id}/members/${collabId}`)).status).toBe(200)
      expect(await closed).toBe(4403)
    } finally {
      ws.close()
    }
  })

  it('gates /i/:id.png behind auth when workspace linkSharing is off (#12)', async () => {
    const owner = await new Client(server).signUp('priv-owner@test.dev', 'Priv Owner')
    const outsider = await new Client(server).signUp('priv-outsider@test.dev', 'Priv Outsider')
    const ws = (await (await owner.post('/api/workspaces', { name: 'Private WS' })).json()) as { id: string }
    expect((await owner.patch(`/api/workspaces/${ws.id}`, { linkSharing: 'off' })).status).toBe(200)
    const canvas = (await (await owner.post('/api/canvases', { name: 'Secret', workspaceId: ws.id })).json()) as {
      id: string
    }
    const frame = (await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, {
        name: 'TopSecret',
        html: '<!doctype html><html><body>secret</body></html>',
        width: 200,
        height: 200,
      })
    ).json()) as { id: string }

    expect((await fetch(`${server.base}/i/${frame.id}.png`)).status).toBe(404)
    expect((await outsider.get(`/i/${frame.id}.png`)).status).toBe(404)
  })

  it('prevents cross-canvas sync-flow reads using another canvas keyId (#11)', async () => {
    const victim = await new Client(server).signUp('sync-victim@test.dev', 'Sync Victim')
    const attacker = await new Client(server).signUp('sync-attacker@test.dev', 'Sync Attacker')
    const victimCanvas = (await (await victim.post('/api/canvases', { name: 'Victim' })).json()) as { id: string }
    const attackerCanvas = (await (await attacker.post('/api/canvases', { name: 'Attacker' })).json()) as { id: string }

    const key = (await (await victim.post(`/api/canvases/${victimCanvas.id}/sync-keys`, { name: 'Prod' })).json()) as {
      id: string
      secret: string
    }
    const ingestRes = await fetch(`${server.base}/ingest/${key.secret}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        page: '/dashboard',
        html: '<!doctype html><html><body>Dashboard</body></html>',
        links: [{ toPage: '/billing', x: 10, y: 10, width: 100, height: 30, label: 'Billing' }],
        fromPage: '/login',
      }),
    })
    expect(ingestRes.status).toBe(200)

    await attacker.post(`/api/canvases/${attackerCanvas.id}/frames`, {
      name: 'Spoofed A',
      html: `<!doctype html><html><head><meta name="doop-sync-page" content="${key.id}/dashboard"></head><body>A</body></html>`,
      width: 300,
      height: 200,
    })
    await attacker.post(`/api/canvases/${attackerCanvas.id}/frames`, {
      name: 'Spoofed B',
      html: `<!doctype html><html><head><meta name="doop-sync-page" content="${key.id}/billing"></head><body>B</body></html>`,
      width: 300,
      height: 200,
    })

    const flow = (await (await attacker.get(`/api/canvases/${attackerCanvas.id}/sync-flow`)).json()) as {
      links: unknown[]
      edges: unknown[]
    }
    expect(flow).toEqual({ links: [], edges: [] })
  })

  it('reassigns queuedByUserId when another editor retries a failed card (#2)', async () => {
    const alice = await new Client(server).signUp('retry-alice@test.dev', 'Alice')
    const bob = await new Client(server).signUp('retry-bob@test.dev', 'Bob')
    const bobId = ((await (await bob.get('/api/me')).json()) as { id: string }).id
    const canvas = (await (await alice.post('/api/canvases', { name: 'Retry' })).json()) as { id: string }
    expect((await alice.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'edit' })).status).toBe(200)

    const card = (await (await alice.post(`/api/canvases/${canvas.id}/cards`, { title: 'Draft hero' })).json()) as {
      id: string
    }
    expect((await bob.post(`/api/canvases/${canvas.id}/cards/${card.id}/stop`)).status).toBe(200)
    const retried = (await (await bob.post(`/api/canvases/${canvas.id}/cards/${card.id}/retry`)).json()) as {
      queuedByUserId?: string
      queuedBy?: string
    }
    expect(retried.queuedByUserId).toBe(bobId)
    expect(retried.queuedBy).toBe('Bob')
  })

  it('transfers workspace ownership when the owner deletes their account (#24)', async () => {
    const owner = await new Client(server).signUp('del-owner@test.dev', 'Del Owner')
    const member = await new Client(server).signUp('del-member@test.dev', 'Del Member')
    const ws = (await (await owner.post('/api/workspaces', { name: 'Transfer WS' })).json()) as { id: string }
    expect(
      (await owner.post(`/api/workspaces/${ws.id}/members`, { email: 'del-member@test.dev', role: 'admin' })).status,
    ).toBe(200)

    expect((await owner.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)

    /* the remaining admin is now the owner and can delete the workspace */
    expect((await member.delete(`/api/workspaces/${ws.id}`)).status).toBe(200)
  })
})
