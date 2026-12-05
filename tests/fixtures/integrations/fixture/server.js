/**
 * The fixture integration package's server side, written by hand as a package's build would
 * emit it: a plain ES module that imports nothing, since a mounted folder cannot resolve Doop's
 * modules. Everything it uses comes through `doop`, the IntegrationServerApi
 * (server/integrationApi.ts). Exercised by tests/integrationLoader.server.test.ts,
 * tests/integrationRoom.server.test.ts, tests/integrationCompose.server.test.ts,
 * tests/integrationLifecycle.server.test.ts, tests/automations.server.test.ts,
 * tests/residentIntegrationTools.test.ts, tests/integrationElementIds.server.test.ts,
 * tests/integrationCanvasRoutes.server.test.ts, tests/integrationFrameCopies.server.test.ts and
 * tests/integrationComposeWrites.test.ts (its `apply` and `strip`, exported).
 */

/* ---- Frame pipeline (tests/integrationCompose.server.test.ts,
   tests/integrationComposeFallback.browser.test.ts) ----
   The fixture composes into a frame by upper-casing the text of the elements its data names
   (by `data-doop-id`), marking each with the text it had so `strip` can put it back. Its data
   is the ids per frame: `stored` stands for its table, `loaded` for what it keeps in memory.
   `loadPages` reads one into the other a moment late, so a load that did not wait for it
   would compose without it. client.js composes the same, with the ids `initData` sends. */

const UPPER = 'data-fixture-upper'
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const toAttribute = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
const fromAttribute = (text) => text.replace(/&quot;/g, '"').replace(/&amp;/g, '&')

/** The document with the text of each element `ids` names upper-cased: idempotent, since an
 *  element already marked is left alone. Exported beside the factory for
 *  tests/integrationComposeWrites.test.ts, which streams a document it composed. */
export function apply(html, ids) {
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

/** The document with every marked element's text as it was before `apply`. String level, as a
 *  `strip` must be: it is handed each chunk of a stream joined to what came before, and leaves a
 *  marked element whose end has not arrived as it is, until a later chunk completes it. It never
 *  parses and serializes the document, which would close the tags left open mid-stream. */
export function strip(html) {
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
   hook call is logged in `fixture__hook_calls`, with, for an account, those of its canvases the
   fixture knows that are still there as it is asked. */
function lifecycleOf(doop) {
  const { jsonb, pgTable, serial, text } = doop.drizzle.pgCore
  const { eq, sql } = doop.drizzle.orm
  const secrets = pgTable('fixture__secrets', {
    userId: text('user_id').primaryKey(),
    token: doop.sealedText('token').notNull(),
  })
  /* `text` from migrations/0002_fixture_note_text.sql, written by the MCP tools below */
  const notes = pgTable('fixture__notes', {
    canvasId: text('canvas_id').primaryKey(),
    userId: text('user_id').notNull(),
    text: text('text'),
  })
  const hookCalls = pgTable('fixture__hook_calls', {
    seq: serial('seq').primaryKey(),
    hook: text('hook').notNull(),
    subject: text('subject').notNull(),
    canvases: jsonb('canvases'),
  })

  /* accounts the fixture refuses to forget, as a package whose own store is down would */
  const kept = new Set()

  return {
    notes,
    connectRoutes(router) {
      router.put('/keep-account', (req, res) => {
        kept.add(req.user.id)
        res.sendStatus(204)
      })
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
        /* DOOP_INTEGRATION_FIXTURE__REFUSE_CANVAS: a canvas it cannot forget this boot */
        if (doop.config.REFUSE_CANVAS === canvasId) throw new Error('the fixture cannot forget this canvas yet')
        await doop.db.delete(notes).where(eq(notes.canvasId, canvasId))
        await doop.db.insert(hookCalls).values({ hook: 'onCanvasDeleted', subject: canvasId })
      },
      async onUserDeleted(userId) {
        if (kept.has(userId)) throw new Error('the fixture cannot forget this account')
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
    htmlFreeCanvasRoutes: [
      ['GET', /^\/in-memory$/],
      ['POST', /^\/scoped-write$/],
    ],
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
      router.post('/scoped-write', async (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const { frameId, name, html } = req.body
        const result = await doop.withFrames(canvas.id, [frameId], async () => {
          const target = doop.getFrame(frameId)
          if (!target) return null
          const beforeHtml = target.html
          const inMemory = canvas.frames.filter(holdsHtml).map((frame) => frame.id)
          const updated = await doop.runCanvasWrite(canvas.id, {
            type: 'write-frame',
            frameId,
            patch: { ...(name !== undefined ? { name } : {}), ...(html !== undefined ? { html } : {}) },
            actor: { name: req.user.name, kind: 'user', color: '#888888' },
          })
          return { beforeHtml, inMemory, updatedName: updated?.name ?? null, updatedHtml: updated?.html ?? null }
        })
        if (!result) return res.status(404).json({ error: 'frame not found' })
        res.json(result)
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

/* ---- Where a frame came from (tests/integrationFrameCopies.server.test.ts) ----
   The fixture keeps a row per copied frame naming the frame it was made from, in
   `fixture__frame_copies` (migrations/0003_fixture_frame_copies.sql), written a moment after it
   hears of the copy, as a package copying rows of its own does. Each frame write it hears of
   then says which frame the written one was made from, as far as its rows know by then. */
const COPY_DELAY_MS = 300

function copiesOf(doop) {
  const { bigint, pgTable, text } = doop.drizzle.pgCore
  const { eq } = doop.drizzle.orm
  const frameCopies = pgTable('fixture__frame_copies', {
    frameId: text('frame_id').primaryKey(),
    copiedFrom: text('copied_from').notNull(),
  })
  /* ---- Notices after the database (tests/integrationNoticeDurability.server.test.ts) ----
     On a canvas whose name starts "Durable", each frame write it hears of is a row naming the
     frame's version (migrations/0004_fixture_frame_writes.sql), as a package keeps rows about a
     frame: such a row must never name a version the frame's own row does not have. */
  const frameWrites = pgTable('fixture__frame_writes', {
    frameId: text('frame_id').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  })

  return {
    async copy(copied) {
      await new Promise((resolve) => globalThis.setTimeout(resolve, COPY_DELAY_MS))
      const rows = copied.frames.map(({ from, to }) => ({ frameId: to.frameId, copiedFrom: from.frameId }))
      await doop.db.insert(frameCopies).values(rows).onConflictDoNothing()
    },
    async noteWrite(canvasId, frame) {
      if (!doop.getCanvas(canvasId)?.name.startsWith('Durable')) return
      await doop.db.insert(frameWrites).values({ frameId: frame.id, updatedAt: frame.updatedAt }).onConflictDoNothing()
    },
    async writesOf(frameId) {
      const rows = await doop.db
        .select({ updatedAt: frameWrites.updatedAt })
        .from(frameWrites)
        .where(eq(frameWrites.frameId, frameId))
      return rows.map((row) => row.updatedAt).sort((a, b) => a - b)
    },
    async sourceOf(frameId) {
      const [row] = await doop.db
        .select({ copiedFrom: frameCopies.copiedFrom })
        .from(frameCopies)
        .where(eq(frameCopies.frameId, frameId))
      return row?.copiedFrom
    },
  }
}

/* ---- Automation step (tests/automations.server.test.ts, tests/integrationAbsence.server.test.ts) ----
   A step `{ id, type: 'fixture', canvasId, label }`: its label is checked and trimmed on save, a
   step without one cannot run yet, and running it answers a summary naming it. Some labels make
   it misbehave as a package's mistakes would: `schema throws` throws from its schema, `flaky` throws
   from `incomplete` while `/incomplete-throws` says so, `slow` never finishes running. */
function automationOf(doop) {
  const state = { incompleteThrows: false }
  const label = doop.zod
    .string()
    .trim()
    .max(40)
    .refine((text) => {
      if (text === 'schema throws') throw new Error('the fixture schema broke')
      return true
    })
  return {
    connectRoutes(router) {
      router.post('/incomplete-throws', (req, res) => {
        state.incompleteThrows = !!req.body.on
        res.sendStatus(204)
      })
    },
    hooks: {
      automationStep: {
        schema: doop.zod.object({ label }),
        incomplete(step) {
          if (step.label === 'flaky' && state.incompleteThrows) throw new Error('the fixture cannot judge this step')
          return step.label ? undefined : 'Name the fixture step'
        },
      },
      async runAutomationAction(step) {
        if (step.label === 'reconnect')
          throw new doop.errors.AutomationPullError('Connect Fixture in Integrations first.', 'reconnect')
        if (step.label === 'slow') return new Promise(() => {})
        if (step.label === 'slow-write') {
          await new Promise((resolve) => globalThis.setTimeout(resolve, 650))
          try {
            await doop.runCanvasWrite(step.canvasId, {
              type: 'create-frame',
              input: { name: 'LateFrame', html: '<p>late</p>' },
              actor: { name: 'Fixture', kind: 'user' },
            })
          } catch {
            /* refused by write guard after timeout */
          }
          return { summary: 'too late' }
        }
        return { summary: `Fixture ran “${step.label}”` }
      },
    },
  }
}

/* ---- MCP tools (tests/integrationLoader.server.test.ts, tests/residentIntegrationTools.test.ts) ----
   One note per canvas, in `fixture__notes`: `fixture_note` writes it, `fixture_get_note` reads it, each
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
        'fixture_get_note',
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
      /* renames a frame, and answers its new name as structured content: as its outputSchema declares, or, asked
         to, not, which keeps the rename from being kept */
      server.registerTool(
        'fixture_rename_frame',
        {
          title: 'Rename a frame',
          description: 'Rename a frame, and answer its new name.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            frame_id: z.string(),
            name: z.string().trim().min(1).max(80),
            answer: z.enum(['as declared', 'otherwise']).default('as declared'),
            agent_name: helpers.agentName,
          },
          outputSchema: { frame_id: z.string(), name: z.string() },
        },
        async ({ frame_id, name, answer, agent_name }) => {
          const frame = doop.getFrame(frame_id)
          if (!frame || !helpers.canvasFor(frame.canvasId, 'edit')) return helpers.err(`no frame ${frame_id} to rename`)
          const patch = { name }
          await doop.runCanvasWrite(frame.canvasId, {
            type: 'frame-meta',
            frameId: frame_id,
            patch,
            actor: helpers.actorFrom(agent_name),
          })
          return {
            content: [{ type: 'text', text: `renamed ${frame_id} to ${name}` }],
            structuredContent: answer === 'as declared' ? { frame_id, name } : { frame_id, name: name.length },
          }
        },
      )
    },
    mcpGuideLines: [
      '- Fixture: fixture_note leaves a canvas one note (it replaces the last); fixture_get_note reads it back.',
    ],
  }
}

export default function fixture(doop) {
  const { pgTable, text } = doop.drizzle.pgCore
  const { asc, sql } = doop.drizzle.orm
  /* created by migrations/0000_fixture_items.sql */
  const items = pgTable('fixture__items', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
  })
  const item = doop.zod.object({ id: doop.zod.string().min(1), name: doop.zod.string().min(1) })

  /** frame id → { canvasId, ids }: the fixture's "table" */
  const stored = new Map()
  /** frame id → ids: what compose reads */
  const loaded = new Map()
  /** requests held open until released, by key (`/stamp-then-hold`) */
  const held = new Map()
  /** what came of a write made outside any request, by key (`later` in canvasRouter) */
  const outside = new Map()
  /** destination frame id → element copies recorded once `onElementsCopied` finished */
  const elementCopies = new Map()
  /** what Doop called, for the tests to read back */
  const calls = { loads: [], evictions: [], written: [], copied: [], elementsCopied: [], renderKeys: {} }
  const actor = { name: 'Fixture', kind: 'user', color: '#888888' }
  const lifecycle = lifecycleOf(doop)
  const elements = elementsOf(doop)
  const copies = copiesOf(doop)
  const automation = automationOf(doop)
  /* the canvas events the fixture heard, subscribed to as its factory runs: held until the
     loader accepts the package (tests/integrationLoader.server.test.ts) */
  const heard = []
  doop.onCanvasEvent((canvasId, event) => heard.push({ canvasId, type: event.type }))

  return {
    id: 'fixture',
    ...lifecycle.hooks,
    ...automation.hooks,
    ...mcpOf(doop, lifecycle.notes),
    htmlFreeCanvasRoutes: elements.htmlFreeCanvasRoutes,
    async initData(canvasId, userId) {
      const name = doop.getCanvas(canvasId)?.name
      if (name === 'initData throws') throw new Error('the fixture refuses this canvas')
      if (name === 'initData answers nothing') return undefined
      if (name === 'initData never settles') return new Promise(() => {})
      /* answers, then tells the room of a change while the join is still loading the page (its
         loadPages takes a while on this canvas): the joiner must hear of it after its init */
      if (name === 'told while joining') {
        globalThis.setTimeout(() => doop.broadcast(canvasId, { version: 2 }), 50)
        return { canvasId, userId, version: 1 }
      }
      /* what client.js composes with: the elements upper-cased per frame, on a canvas that has any */
      const upper = Object.fromEntries(
        [...stored].filter(([, entry]) => entry.canvasId === canvasId).map(([frameId, entry]) => [frameId, entry.ids]),
      )
      return Object.keys(upper).length ? { canvasId, userId, upper } : { canvasId, userId }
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
      automation.connectRoutes(router)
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
      /* the frame versions the fixture kept rows about, from its table */
      router.get('/frame-writes', async (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'view')
        if (!canvas) return
        res.json(await copies.writesOf(String(req.query.frameId)))
      })
      router.get('/calls', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'view')
        if (!canvas) return
        const mine = (list) => list.filter((call) => call.canvasId === canvas.id)
        const touches = (copy) =>
          copy.frames.some(({ from, to }) => from.canvasId === canvas.id || to.canvasId === canvas.id)
        const touchesElements = (copy) =>
          copy.elements.some(({ from, to }) => from.canvasId === canvas.id || to.canvasId === canvas.id)
        res.json({
          loads: mine(calls.loads),
          evictions: mine(calls.evictions),
          written: mine(calls.written),
          copied: calls.copied.filter(touches),
          elementsCopied: calls.elementsCopied.filter(touchesElements),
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
      /* writes once the answer is sent, when the request's write boundary is over, as a worker or a
         notice writes: each answers 202 at once, and what came of the write is read from `/outside`
         (tests/integrationOperations.server.test.ts) */
      const later = (req, res, key, write) => {
        res.once('finish', () => {
          outside.set(key, { pending: true })
          Promise.resolve()
            .then(write)
            .then(
              (value) => outside.set(key, { ok: true, value: value ?? null }),
              (error) => outside.set(key, { error: error instanceof Error ? error.message : String(error) }),
            )
        })
        res.status(202).end()
      }
      const rename = (canvasId, frameId, name) =>
        doop.runCanvasWrite(canvasId, { type: 'frame-meta', frameId, patch: { name }, actor })
      router.post('/outside-write', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const { key, frameId, name } = req.body
        later(req, res, key, async () => {
          const renamed = await rename(canvas.id, frameId, name)
          if (!renamed.ok) throw new Error(renamed.error)
          return renamed.value.name
        })
      })
      router.post('/outside-stamp', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const { key, frameId, selector } = req.body
        later(req, res, key, async () => (await doop.ensureElementId(frameId, selector, 'Fixture'))?.id)
      })
      /* renames frames in one operation of the package's own, which `fail` undoes after the writes */
      router.post('/operation', (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const { key, frameIds, name, fail } = req.body
        later(req, res, key, () =>
          doop.operation('rename frames', async () => {
            for (const frameId of frameIds) await rename(canvas.id, frameId, name)
            if (fail) throw new Error('the fixture changed its mind')
            return frameIds.length
          }),
        )
      })
      router.get('/outside', (req, res) => res.json(outside.get(req.query.key) ?? null))
      /* stamps an element, then holds the request open until `/release` names its key: the room must
         hear of the stamped frame at the stamp's sub-commit, not when this request ends
         (tests/integrationRoom.server.test.ts) */
      router.post('/stamp-then-hold', async (req, res) => {
        const canvas = requireCanvas(req, res, req.params.id, 'edit')
        if (!canvas) return
        const { frameId, selector, key } = req.body
        const stamped = await doop.ensureElementId(frameId, selector, req.user.name)
        await new Promise((resolve) => held.set(key, resolve))
        res.json({ id: stamped?.id ?? null })
      })
      router.post('/release', (req, res) => {
        held.get(req.body.key)?.()
        held.delete(req.body.key)
        res.sendStatus(204)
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
      if (doop.getCanvas(canvasId)?.name === 'told while joining')
        await new Promise((resolve) => globalThis.setTimeout(resolve, 400))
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
    async onFramesCopied(copied) {
      calls.copied.push(copied)
      await copies.copy(copied)
    },
    async onElementsCopied(copied) {
      calls.elementsCopied.push(copied)
      const destId = copied.elements[0]?.to.frameId
      /* Doop's own table, which no package reads: a check only a test makes */
      const { rows } = destId ? await doop.db.execute(sql`select html from frames where id = ${destId}`) : { rows: [] }
      const storedHtml = typeof rows[0]?.html === 'string' ? rows[0].html : ''
      const stored = copied.elements.every(({ to }) => storedHtml.includes(`data-doop-id="${to.elementId}"`))
      await new Promise((resolve) => globalThis.setTimeout(resolve, COPY_DELAY_MS))
      for (const { from, to } of copied.elements) {
        const list = elementCopies.get(to.frameId) ?? []
        list.push({ reason: copied.reason, from, to, stored })
        elementCopies.set(to.frameId, list)
      }
    },
    async onFrameWritten(change) {
      if ('deleted' in change) {
        calls.written.push({ canvasId: change.canvasId, frameId: change.frameId, deleted: true })
        return
      }
      await copies.noteWrite(change.canvasId, change.frame)
      const written = { canvasId: change.canvasId, frameId: change.frame.id, name: change.frame.name }
      const copiedFrom = await copies.sourceOf(written.frameId)
      const copiedElements = elementCopies.get(written.frameId)
      calls.written.push({
        ...written,
        ...(copiedFrom ? { copiedFrom } : {}),
        ...(copiedElements ? { copiedElements: [...copiedElements] } : {}),
      })
    },
  }
}
