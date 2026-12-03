/**
 * The fixture integration package's server side, written by hand as a package's build would
 * emit it: a plain ES module that imports nothing, since a mounted folder cannot resolve Doop's
 * modules. Everything it uses comes through `doop`, the IntegrationServerApi
 * (server/integrationApi.ts). Exercised by tests/integrationLoader.server.test.ts,
 * tests/integrationRoom.server.test.ts, tests/integrationCompose.server.test.ts,
 * tests/integrationLifecycle.server.test.ts, tests/automations.server.test.ts,
 * tests/residentIntegrationTools.test.ts, tests/integrationElementIds.server.test.ts,
 * tests/integrationCanvasRoutes.server.test.ts and tests/integrationFrameCopies.server.test.ts.
 */

/* ---- Frame pipeline (tests/integrationCompose.server.test.ts) ----
   The fixture composes into a frame by upper-casing the text of the elements its data names
   (by `data-doop-id`), marking each with the text it had so `strip` can put it back. Its data
   is the ids per frame: `stored` stands for its table, `loaded` for what it keeps in memory.
   `loadPages` reads one into the other a moment late, so a load that did not wait for it
   would compose without it. */

const UPPER = 'data-fixture-upper'
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const toAttribute = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
const fromAttribute = (text) => text.replace(/&quot;/g, '"').replace(/&amp;/g, '&')

/** The document with the text of each element `ids` names upper-cased: idempotent, since an
 *  element already marked is left alone. */
function apply(html, ids) {
  let composed = html
  for (const id of ids) {
    const element = new RegExp(`<([a-z][\\w-]*)([^>]*\\sdata-doop-id="${escapeRegExp(id)}"[^>]*)>([^<]*)</\\1>`, 'g')
    composed = composed.replace(element, (whole, tag, attributes, text) =>
      attributes.includes(UPPER)
        ? whole
        : `<${tag}${attributes} ${UPPER}="${toAttribute(text)}">${text.toUpperCase()}</${tag}>`,
    )
  }
  return composed
}

/** The document with every marked element's text as it was before `apply`. */
function strip(html) {
  if (!html.includes(UPPER)) return html
  const marked = new RegExp(`<([a-z][\\w-]*)([^>]*?) ${UPPER}="([^"]*)"([^>]*)>[^<]*</\\1>`, 'g')
  return html.replace(
    marked,
    (_whole, tag, before, original, after) => `<${tag}${before}${after}>${fromAttribute(original)}</${tag}>`,
  )
}

/* ---- Lifecycle (tests/integrationLifecycle.server.test.ts) ----
   The fixture keeps a note per canvas and a secret per person, in the tables of
   migrations/0001_fixture_lifecycle.sql, and forgets them as Doop deletes what they belong to. Each
   hook call is logged in `fixture_hook_calls`, with, for an account, those of its canvases the
   fixture knows that are still there as it is asked. */
function lifecycleOf(doop) {
  const { jsonb, pgTable, serial, text } = doop.drizzle.pgCore
  const { eq, sql } = doop.drizzle.orm
  const secrets = pgTable('fixture_secrets', {
    userId: text('user_id').primaryKey(),
    token: doop.sealedText('token').notNull(),
  })
  /* `text` from migrations/0002_fixture_note_text.sql, written by the MCP tools below */
  const notes = pgTable('fixture_notes', {
    canvasId: text('canvas_id').primaryKey(),
    userId: text('user_id').notNull(),
    text: text('text'),
  })
  const hookCalls = pgTable('fixture_hook_calls', {
    seq: serial('seq').primaryKey(),
    hook: text('hook').notNull(),
    subject: text('subject').notNull(),
    canvases: jsonb('canvases'),
  })

  return {
    notes,
    connectRoutes(router) {
      router.put('/secret', async (req, res) => {
        const token = String(req.body.token)
        await doop.db
          .insert(secrets)
          .values({ userId: req.user.id, token })
          .onConflictDoUpdate({ target: secrets.userId, set: { token } })
        res.sendStatus(204)
      })
      /* `stored` is read around the column's decoder: what the table holds */
      router.get('/secret', async (req, res) => {
        const [row] = await doop.db
          .select({ stored: sql`${secrets.token}`, token: secrets.token })
          .from(secrets)
          .where(eq(secrets.userId, req.user.id))
        res.json(row ?? null)
      })
    },
    canvasRoutes(router, requireCanvas) {
      router.put('/note', async (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        await doop.db.insert(notes).values({ canvasId: canvas.id, userId: req.user.id }).onConflictDoNothing()
        res.sendStatus(204)
      })
    },
    hooks: {
      async onCanvasDeleted(canvasId) {
        await doop.db.delete(notes).where(eq(notes.canvasId, canvasId))
        await doop.db.insert(hookCalls).values({ hook: 'onCanvasDeleted', subject: canvasId })
      },
      async onUserDeleted(userId) {
        const noted = await doop.db.select({ canvasId: notes.canvasId }).from(notes).where(eq(notes.userId, userId))
        const canvases = noted.map((note) => note.canvasId).filter((canvasId) => doop.getCanvas(canvasId))
        await doop.db.delete(secrets).where(eq(secrets.userId, userId))
        await doop.db.insert(hookCalls).values({ hook: 'onUserDeleted', subject: userId, canvases })
      },
      sealedColumns: [{ table: secrets, key: secrets.userId, columns: [secrets.token] }],
    },
  }
}

/* ---- Elements and loads (tests/integrationElementIds.server.test.ts,
   tests/integrationCanvasRoutes.server.test.ts) ----
   Element ids stamped in bulk, answered with the frame's row as Doop stored it the moment the
   stamp answers; and how many of a canvas's frames have their HTML in memory as a route runs,
   for one route declared to read no frame HTML and its undeclared twin. */
function elementsOf(doop) {
  const { sql } = doop.drizzle.orm
  /** has the frame its HTML in memory? Read without reading `html`, which would start a load */
  const holdsHtml = (frame) => 'value' in (Object.getOwnPropertyDescriptor(frame, 'html') ?? {})

  return {
    htmlFreeCanvasRoutes: [['GET', /^\/in-memory$/]],
    canvasRoutes(router, requireCanvas) {
      router.post('/element-ids', async (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const { frameId, selectors } = req.body
        const stamped = await doop.ensureElementIds(frameId, selectors, req.user.name)
        if (!stamped) return res.status(409).json({ error: 'not stamped' })
        /* Doop's own table, which no package reads: a check only a test makes */
        const { rows } = await doop.db.execute(sql`select html from frames where id = ${frameId}`)
        res.json({ ids: stamped.ids, frameId: stamped.frame.id, stored: rows[0]?.html ?? null })
      })
      const inMemory = (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'view')
        if (!canvas) return
        res.json({ frames: canvas.frames.length, inMemory: canvas.frames.filter(holdsHtml).length })
      }
      router.get('/in-memory', inMemory)
      router.get('/in-memory-loaded', inMemory)
    },
  }
}

/* ---- Automation step (tests/automations.server.test.ts) ----
   A step `{ id, type: 'fixture', canvasId, label }`: its label is checked and trimmed on save, a
   step without one cannot run yet, and running it answers a summary naming it. */
function automationOf(doop) {
  const fields = doop.zod.object({ label: doop.zod.string().trim().max(40) })
  return {
    automationStep: {
      schema: fields,
      incomplete: (step) => (step.label ? undefined : 'Name the fixture step'),
    },
    async runAutomationAction(step) {
      if (step.label === 'reconnect')
        throw new doop.errors.AutomationPullError('Connect Fixture in Integrations first.', 'reconnect')
      return { summary: `Fixture ran “${step.label}”` }
    },
  }
}

/* ---- MCP tools (tests/integrationLoader.server.test.ts, tests/residentIntegrationTools.test.ts) ----
   One note per canvas, in `fixture_notes`: `fixture_note` writes it, `get_fixture_note` reads it, each
   through `helpers.canvasFor` with the role it needs, answering who wrote it as the helpers say. */
function mcpOf(doop, notes) {
  const z = doop.zod
  const { eq } = doop.drizzle.orm
  return {
    registerMcpTools(server, helpers) {
      server.registerTool(
        'fixture_note',
        {
          title: 'Leave the fixture note',
          description: "Write a canvas's fixture note, replacing the one it had.",
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            canvas_id: z.string(),
            text: z.string().trim().min(1).max(200),
            agent_name: helpers.agentName,
          },
        },
        async ({ canvas_id, text, agent_name }) => {
          const canvas = helpers.canvasFor(canvas_id, 'edit')
          if (!canvas) return helpers.noCanvas(canvas_id)
          if (!helpers.ownerId) return helpers.err('a fixture note needs an account')
          const actor = helpers.actorFrom(agent_name)
          const row = { canvasId: canvas.id, userId: helpers.ownerId, text }
          await doop.db.insert(notes).values(row).onConflictDoUpdate({ target: notes.canvasId, set: row })
          const answer = { canvas_id: canvas.id, text, user_id: helpers.ownerId, agent: actor.name }
          return helpers.withFeedback(helpers.text(answer), canvas.id, actor)
        },
      )
      server.registerTool(
        'get_fixture_note',
        {
          title: 'Read the fixture note',
          description: "Read a canvas's fixture note and who left it.",
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: { canvas_id: z.string(), agent_name: helpers.agentName.optional() },
        },
        async ({ canvas_id }) => {
          const canvas = helpers.canvasFor(canvas_id, 'view')
          if (!canvas) return helpers.noCanvas(canvas_id)
          const [row] = await doop.db.select().from(notes).where(eq(notes.canvasId, canvas.id))
          return helpers.text({ canvas_id: canvas.id, text: row?.text ?? null, user_id: row?.userId ?? null })
        },
      )
    },
    mcpGuideLines: [
      '- Fixture: fixture_note leaves a canvas one note (it replaces the last); get_fixture_note reads it back.',
    ],
  }
}

export default function fixture(doop) {
  const { pgTable, text } = doop.drizzle.pgCore
  const { asc } = doop.drizzle.orm
  /* created by migrations/0000_fixture_items.sql */
  const items = pgTable('fixture_items', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
  })
  const item = doop.zod.object({ id: doop.zod.string().min(1), name: doop.zod.string().min(1) })

  /** frame id → { canvasId, ids }: the fixture's "table" */
  const stored = new Map()
  /** frame id → ids: what compose reads */
  const loaded = new Map()
  /** what Doop called, for the tests to read back */
  const calls = { loads: [], evictions: [], written: [], copied: [], renderKeys: {} }
  const actor = { name: 'Fixture', kind: 'user', color: '#888888' }
  const lifecycle = lifecycleOf(doop)
  const elements = elementsOf(doop)
  /* the canvas events the fixture heard, subscribed to as its factory runs: held until the
     loader accepts the package (tests/integrationLoader.server.test.ts) */
  const heard = []
  doop.onCanvasEvent((canvasId, event) => heard.push({ canvasId, type: event.type }))

  return {
    id: 'fixture',
    ...lifecycle.hooks,
    ...automationOf(doop),
    ...mcpOf(doop, lifecycle.notes),
    htmlFreeCanvasRoutes: elements.htmlFreeCanvasRoutes,
    async initData(canvasId, userId) {
      const name = doop.getCanvas(canvasId)?.name
      if (name === 'initData throws') throw new Error('the fixture refuses this canvas')
      if (name === 'initData answers nothing') return undefined
      if (name === 'initData never settles') return new Promise(() => {})
      return { canvasId, userId }
    },
    connectRouter() {
      const router = doop.express.Router()
      router.get('/api', (_req, res) => res.json(Object.keys(doop).sort()))
      router.get('/config', (_req, res) => res.json(doop.config))
      router.get('/heard', (req, res) => res.json(heard.filter((event) => event.canvasId === req.query.canvas)))
      router.get('/items', async (_req, res) => {
        res.json(await doop.db.select().from(items).orderBy(asc(items.id)))
      })
      router.post('/items', async (req, res) => {
        const parsed = item.safeParse(req.body)
        if (!parsed.success) return res.status(400).json({ error: 'an item is an id and a name' })
        await doop.db.insert(items).values(parsed.data)
        res.status(201).json(parsed.data)
      })
      lifecycle.connectRoutes(router)
      return router
    },
    canvasRouter({ requireCanvas, undoRequest }) {
      const router = doop.express.Router({ mergeParams: true })
      lifecycle.canvasRoutes(router, requireCanvas)
      elements.canvasRoutes(router, requireCanvas)
      router.get('/summary', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'view')
        if (!canvas) return
        const role = doop.canvasRole(req.user.id, doop.getCanvas(canvas.id))
        res.json({ id: canvas.id, name: canvas.name, role })
      })
      /* the elements of a frame shown upper-cased: changes nothing on screen until a restyle */
      router.put('/upper', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const { frameId, elementIds } = req.body
        stored.set(frameId, { canvasId: canvas.id, ids: elementIds })
        loaded.set(frameId, elementIds)
        res.sendStatus(204)
      })
      /* what is in memory goes, as after an eviction or a restart */
      router.post('/forget', (req, res) => {
        if (!requireCanvas(req, res, req.params.id, 'edit')) return
        loaded.clear()
        res.sendStatus(204)
      })
      router.post('/bump', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        doop.bumpRender(canvas.id, req.body.key)
        res.sendStatus(204)
      })
      router.post('/restyle', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        doop.restyle(canvas.id, req.body.frameIds)
        res.sendStatus(204)
      })
      /* a write the request then takes back: the room never hears of it */
      router.post('/refused-write', async (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const patch = { name: req.body.name }
        await doop.runCanvasWrite(canvas.id, { type: 'frame-meta', frameId: req.body.frameId, patch, actor })
        undoRequest(res)
        res.status(409).json({ refused: true })
      })
      router.get('/calls', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'view')
        if (!canvas) return
        const mine = (list) => list.filter((call) => call.canvasId === canvas.id)
        const touches = (copy) =>
          copy.frames.some(({ from, to }) => from.canvasId === canvas.id || to.canvasId === canvas.id)
        res.json({
          loads: mine(calls.loads),
          evictions: mine(calls.evictions),
          written: mine(calls.written),
          copied: calls.copied.filter(touches),
          renderKeys: calls.renderKeys,
        })
      })
      /* tells the room `said` before and after renaming a frame, inside the request's write
         boundary: refused (`ifUpdatedAt` stale), the request is undone and the room told nothing */
      router.post('/rename', async (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const { frameId, name, said, ifUpdatedAt } = req.body
        doop.broadcast(canvas.id, { said, at: 'before' })
        const frame = await doop.runCanvasWrite(canvas.id, {
          type: 'write-frame',
          frameId,
          patch: { name },
          actor: { name: req.user.name, kind: 'user', color: '#888888' },
          ifUpdatedAt,
        })
        doop.broadcast(canvas.id, { said, at: 'after' })
        res.json({ updatedAt: frame.updatedAt })
      })
      /* tells the room `said` once the answer is sent, when the request's operation is over */
      router.post('/later', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'view')
        if (!canvas) return
        res.once('finish', () => doop.broadcast(canvas.id, { said: req.body.said, at: 'later' }))
        res.status(202).end()
      })
      return router
    },
    async loadPages(canvasId, pageIds, frameIds) {
      calls.loads.push({ canvasId, pageIds: [...pageIds], frameIds: [...frameIds] })
      if (doop.getCanvas(canvasId)?.name === 'loadPages never settles') return new Promise(() => {})
      const missing = [...stored].filter(([frameId, entry]) => entry.canvasId === canvasId && !loaded.has(frameId))
      if (!missing.length) return
      await new Promise((resolve) => globalThis.setTimeout(resolve, 200))
      for (const [frameId, entry] of missing) loaded.set(frameId, entry.ids)
    },
    evictPages(canvasId, pageIds) {
      calls.evictions.push({ canvasId, pageIds: [...pageIds] })
      for (const frame of doop.getCanvas(canvasId)?.frames ?? [])
        if (pageIds.includes(frame.pageId)) loaded.delete(frame.id)
    },
    compose: {
      frameData: (_canvasId, frameId) => loaded.get(frameId),
      apply,
      strip,
      renderKeys(frame) {
        calls.renderKeys[frame.id] = (calls.renderKeys[frame.id] ?? 0) + 1
        return [frame.id]
      },
    },
    onFramesCopied(copied) {
      calls.copied.push(copied)
    },
    onFrameWritten(change) {
      calls.written.push(
        'deleted' in change
          ? { canvasId: change.canvasId, frameId: change.frameId, deleted: true }
          : { canvasId: change.canvasId, frameId: change.frame.id, name: change.frame.name },
      )
    },
  }
}
