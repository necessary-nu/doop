import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { db } from '../server/db/index.ts'
import type { ComponentDef } from '../shared/components.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* Boot keeps every canvas and frame in memory but not frame HTML, which
   loads per page (store.loadPages) and is dropped again when the page goes
   idle (store.evictIdle). */
vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/store.ts')
const { FrameHtmlNotLoadedError, htmlLoaded } = await import('../server/frameHtml.ts')
const { stampRender } = await import('../server/frameCompose.ts')
const { renderStamp, stampCurrent } = await import('../server/styleVersion.ts')

const HOUR = 60 * 60_000

beforeAll(async () => {
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  await migrate(db as unknown as ReturnType<typeof pgliteDrizzle>, { migrationsFolder: 'server/db/migrations' })
})

beforeEach(() => store.setInUse(() => false))

/** A canvas with two frames written to the database, then booted again:
 *  what the store holds after a restart. */
async function bootedCanvas(name: string) {
  const canvas = store.createCanvas(name, 'owner')
  const first = store.createFrame(canvas.id, { name: 'First', html: '<p>first</p>' }, 'owner')!
  const second = store.createFrame(canvas.id, { name: 'Second', html: '<p>second</p>' }, 'owner')!
  await persist.saveFrameNow(first)
  await persist.saveFrameNow(second)
  const { canvases } = await persist.hydrate()
  store.init(canvases.filter((c) => c.id === canvas.id))
  return { canvasId: canvas.id, firstId: first.id, secondId: second.id }
}

it('boots frames without html, which throws until the canvas is loaded', async () => {
  const { canvasId, firstId } = await bootedCanvas('Boot')
  const frame = store.getFrame(firstId)!
  expect(frame.name).toBe('First')
  expect(store.isLoaded(canvasId)).toBe(false)
  expect(() => frame.html).toThrow(FrameHtmlNotLoadedError)

  const [a, b] = await Promise.all([store.load(canvasId), store.load(canvasId)])
  expect(a).toBe(b)
  expect(store.getFrame(firstId)!.html).toBe('<p>first</p>')
  expect(store.isLoaded(canvasId)).toBe(true)
})

it('starts loading a canvas whose html was read too early, so a retry works', async () => {
  const { canvasId, secondId } = await bootedCanvas('Miss')
  expect(() => store.getFrame(secondId)!.html).toThrow(FrameHtmlNotLoadedError)
  await expect.poll(() => store.isLoaded(canvasId)).toBe(true)
  expect(store.getFrame(secondId)!.html).toBe('<p>second</p>')
})

it('keeps html written while the load was in flight instead of the stored copy', async () => {
  const { canvasId, firstId, secondId } = await bootedCanvas('Write first')
  const loading = store.load(canvasId)
  store.getFrame(firstId)!.html = '<p>newer</p>'
  await loading
  expect(store.getFrame(firstId)!.html).toBe('<p>newer</p>')
  expect(store.getFrame(secondId)!.html).toBe('<p>second</p>')
})

it('drops an idle canvas, but not one held, in use or waiting on a write', async () => {
  const { canvasId, firstId } = await bootedCanvas('Evict')
  await store.load(canvasId)
  const at = (hours: number) => Date.now() + hours * HOUR

  const release = store.hold(canvasId)
  store.evictIdle(HOUR / 2, at(1))
  expect(store.isLoaded(canvasId)).toBe(true)
  release()

  store.setInUse((id) => id === canvasId)
  store.evictIdle(HOUR / 2, at(2))
  expect(store.isLoaded(canvasId)).toBe(true)
  store.setInUse(() => false)

  /* in use restarted the idle wait: the canvas is not idle yet */
  store.evictIdle(HOUR / 2, at(2.25))
  expect(store.isLoaded(canvasId)).toBe(true)

  store.updateFrame(firstId, { x: 40 }, 'owner') // debounced write pending
  store.evictIdle(HOUR / 2, at(3))
  expect(store.isLoaded(canvasId)).toBe(true)
  await persist.saveFrameNow(store.getFrame(firstId)!)

  store.evictIdle(HOUR / 2, at(4))
  expect(store.isLoaded(canvasId)).toBe(false)
  expect(htmlLoaded(store.getFrame(firstId)!)).toBe(false)
  expect(store.getFrame(firstId)!.x).toBe(40)

  await store.load(canvasId)
  expect(store.getFrame(firstId)!.html).toBe('<p>first</p>')
})

it('renders one frame of an unloaded canvas without loading the canvas', async () => {
  const { canvasId, secondId } = await bootedCanvas('Render')
  const frame = await store.renderableFrame(secondId)
  expect(frame?.html).toBe('<p>second</p>')
  expect(frame?.name).toBe('Second')
  expect(store.isLoaded(canvasId)).toBe(false)
  expect(htmlLoaded(store.getFrame(secondId)!)).toBe(false)
})

it('loads the source canvas of a copy', async () => {
  const { canvasId } = await bootedCanvas('Copy source')
  const copy = (await store.duplicateCanvas(canvasId, 'owner', 'owner'))?.canvas
  expect(copy!.frames.map((frame) => frame.html).sort()).toEqual(['<p>first</p>', '<p>second</p>'])
  expect(store.isLoaded(copy!.id)).toBe(true)
})

it('keeps a canvas while a frame write is in flight, and drops it once the write lands', async () => {
  const { canvasId, firstId } = await bootedCanvas('In flight')
  await store.load(canvasId)
  const later = Date.now() + HOUR
  store.getFrame(firstId)!.html = '<p>unsaved</p>'
  const writing = persist.saveFrameNow(store.getFrame(firstId)!)
  store.evictIdle(HOUR / 2, later)
  expect(store.isLoaded(canvasId)).toBe(true)
  await writing
  store.evictIdle(HOUR / 2, later)
  expect(store.isLoaded(canvasId)).toBe(false)
  await store.load(canvasId)
  expect(store.getFrame(firstId)!.html).toBe('<p>unsaved</p>')
})

it('holds the canvases a tool call names until the tool returns', async () => {
  const { withArgsCanvases } = await import('../server/toolLoads.ts')
  const { canvasId, firstId } = await bootedCanvas('Tool hold')
  const later = Date.now() + HOUR
  const html = await withArgsCanvases({ frame_id: firstId }, async () => {
    store.evictIdle(HOUR / 2, later)
    return store.getFrame(firstId)!.html
  })
  expect(html).toBe('<p>first</p>')
  store.evictIdle(HOUR / 2, later + HOUR)
  expect(store.isLoaded(canvasId)).toBe(false)
})

it('leaves a canvas unloaded when the resident agent is woken with no work on it', async () => {
  const { onFeedback } = await import('../server/resident.ts')
  const { canvasId } = await bootedCanvas('Nothing queued')
  onFeedback(canvasId)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(store.isLoaded(canvasId)).toBe(false)
})

/** A canvas with a frame on each of two pages (and a component's main on the
 *  second), written to the database and booted again. */
async function bootedPages(name: string) {
  const canvas = store.createCanvas(name, 'owner')
  const home = canvas.pages![0]!
  const second = { id: `${canvas.id}-second`, name: 'Second' }
  store.setPages(canvas.id, [home, second])
  const onHome = store.createFrame(canvas.id, { name: 'Home', html: '<p>home</p>' }, 'owner')!
  const onSecond = store.createFrame(canvas.id, { name: 'Second', pageId: second.id, html: '<p>2</p>' }, 'owner')!
  const main = store.createFrame(canvas.id, { name: 'Main', pageId: second.id, html: '<p>main</p>' }, 'owner')!
  for (const frame of [onHome, onSecond, main]) await persist.saveFrameNow(frame)
  persist.saveCanvas(store.getCanvas(canvas.id)!)
  const stored = async () => (await persist.hydrate()).canvases.filter((c) => c.id === canvas.id)
  await expect.poll(async () => (await stored())[0]?.pages?.length).toBe(2)
  store.init(await stored())
  store.getCanvas(canvas.id)!.components = [{ id: 'kit', mainFrameId: main.id } as ComponentDef]
  return { canvasId: canvas.id, home: home.id, second: second.id, onHome, onSecond, main }
}

it('loads one page without the others, and the whole canvas only when asked', async () => {
  const { canvasId, home, second, onHome, onSecond } = await bootedPages('Pages')
  await store.loadPages(canvasId, [home])
  expect(store.getFrame(onHome.id)!.html).toBe('<p>home</p>')
  expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
  expect(store.isPageLoaded(canvasId, home)).toBe(true)
  expect(store.isPageLoaded(canvasId, second)).toBe(false)
  expect(store.isLoaded(canvasId)).toBe(false)

  await store.load(canvasId)
  expect(store.getFrame(onSecond.id)!.html).toBe('<p>2</p>')
  expect(store.isLoaded(canvasId)).toBe(true)
})

it('loads a frame with its page and the component mains, wherever they are', async () => {
  const { canvasId, onHome, onSecond, main } = await bootedPages('Frame write')
  await store.loadFrame(onHome.id)
  expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(true)
  expect(store.getFrame(main.id)!.html).toBe('<p>main</p>')
  expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
  expect(store.isLoaded(canvasId)).toBe(false)
})

it('drops idle pages one by one, never one someone is looking at', async () => {
  const { canvasId, home, second, onHome, onSecond } = await bootedPages('Page evict')
  await store.load(canvasId)
  const at = (hours: number) => Date.now() + hours * HOUR

  store.setInUse((id) => (id === canvasId ? new Set([home]) : false))
  store.evictIdle(HOUR / 2, at(1))
  expect(store.isPageLoaded(canvasId, home)).toBe(true)
  expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
  expect(store.stats().pages).toBeGreaterThan(0)

  /* nobody on it any more: the page the room pinned waits its idle time from now */
  store.setInUse(() => false)
  store.evictIdle(HOUR / 2, at(1.25))
  expect(store.isPageLoaded(canvasId, home)).toBe(true)
  store.evictIdle(HOUR / 2, at(2))
  expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(false)

  await store.loadPages(canvasId, [second])
  expect(store.getFrame(onSecond.id)!.html).toBe('<p>2</p>')
  expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(false)
})

it('keeps only the pages a write works on while it runs, and counts only those as used', async () => {
  const { canvasId, onHome, onSecond } = await bootedPages('Page holds')
  store.getCanvas(canvasId)!.components = []
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    await store.load(canvasId)
    /* a write on the home page, under way through an idle sweep: the other page is not its to keep */
    await store.withFrames(canvasId, [onHome.id], async () => {
      store.evictIdle(HOUR / 2, start + HOUR)
    })
    expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(true)
    expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)

    /* writes on home go on for a while: releasing them never makes the other page recent */
    await store.load(canvasId)
    now.mockReturnValue(start + HOUR)
    await store.withFrames(canvasId, [onHome.id], async () => {})
    store.evictIdle(HOUR / 2, start + HOUR + HOUR / 4)
    expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(true)
    expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
  } finally {
    now.mockRestore()
  }
})

it('waits for the integrations’ data as it loads pages, and tells them of the pages it drops', async () => {
  const { canvasId, home, second, onHome } = await bootedPages('Page data')
  const loads: unknown[][] = []
  const evictions: unknown[][] = []
  let read = false
  store.keepPageDataThrough(() => [
    {
      id: 'slow',
      async loadPages(id, pageIds, frameIds) {
        loads.push([id, pageIds, frameIds])
        await new Promise((resolve) => setTimeout(resolve, 20))
        read = true
      },
      evictPages: (id, pageIds) => evictions.push([id, pageIds]),
    },
    {
      id: 'failing',
      loadPages: () => Promise.reject(new Error('no data today')),
    },
  ])
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    /* a failing one is said and the load goes on: composing does without its data */
    await store.loadPages(canvasId, [home])
    expect(read).toBe(true)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[integrations] failing'), expect.any(Error))
    await store.load(canvasId)
    expect(loads).toEqual([
      [canvasId, [home], []],
      [canvasId, [home, second], []],
    ])

    store.evictIdle(HOUR / 2, Date.now() + HOUR)
    expect(evictions.filter(([id]) => id === canvasId)).toEqual([[canvasId, [home, second]]])

    /* a render of one frame reads that frame's data alone */
    await store.renderableFrame(onHome.id)
    expect(loads.at(-1)).toEqual([canvasId, [], [onHome.id]])
  } finally {
    store.keepPageDataThrough(() => [])
    error.mockRestore()
  }
})

/** Whether `work` settles within `ms`: a load that never ends fails the test rather than hanging it. */
async function settlesWithin(work: Promise<unknown>, ms = 2000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>((resolve) => (timer = setTimeout(resolve, ms, false)))
  try {
    return await Promise.race([work.then(() => true as const), late])
  } finally {
    clearTimeout(timer)
  }
}

it('gives up on an integration’s loadPages past its bound, so a load ends and the canvas can be dropped', async () => {
  stubEnv('DOOP_INTEGRATIONS_HOOK_MS', '50')
  const { canvasId, home, onHome } = await bootedPages('Stalled data')
  const evictions: unknown[][] = []
  store.keepPageDataThrough(() => [
    {
      id: 'stalled',
      loadPages: () => new Promise<void>(() => {}),
      evictPages: (id, pageIds) => evictions.push([id, [...pageIds]]),
    },
  ])
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await settlesWithin(store.loadPages(canvasId, [home]))).toBe(true)
    expect(store.getFrame(onHome.id)!.html).toBe('<p>home</p>')
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[integrations] stalled loadPages timed out'))
    expect(await settlesWithin(store.renderableFrame(onHome.id))).toBe(true)

    store.evictIdle(HOUR / 2, Date.now() + HOUR)
    expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(false)
    expect(evictions).toContainEqual([canvasId, [home]])
  } finally {
    store.keepPageDataThrough(() => [])
    error.mockRestore()
    unstubAllEnvs()
  }
})

it('never takes a render made without an integration’s late data for current, and says when that data arrives', async () => {
  stubEnv('DOOP_INTEGRATIONS_HOOK_MS', '50')
  const { canvasId, home, onHome } = await bootedPages('Late data')
  let arrive = () => {}
  const late = new Promise<void>((resolve) => (arrive = resolve))
  const arrived: unknown[][] = []
  store.keepPageDataThrough(() => [{ id: 'late', loadPages: () => late }])
  store.onLatePageData((id, integrationId, frameIds) => arrived.push([id, integrationId, [...frameIds]]))
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    /* the render goes on without the data, past the bound, and is not what the frame renders to */
    const source = (await store.renderableFrame(onHome.id))!
    const stamp = stampRender(renderStamp(source), source)
    expect(stampCurrent(store.getFrame(onHome.id)!, stamp)).toBe(false)
    await store.loadPages(canvasId, [home])
    expect(arrived).toEqual([])

    /* once it arrives, the frames each load was for are told of, so their renders are made again */
    arrive()
    await expect.poll(() => arrived).toContainEqual([canvasId, 'late', [onHome.id]])
    store.keepPageDataThrough(() => [{ id: 'late', loadPages: async () => {} }])
    const whole = (await store.renderableFrame(onHome.id))!
    expect(stampCurrent(store.getFrame(onHome.id)!, stampRender(renderStamp(whole), whole))).toBe(true)
  } finally {
    store.keepPageDataThrough(() => [])
    store.onLatePageData(() => {})
    error.mockRestore()
    unstubAllEnvs()
  }
})

it('says so when an integration’s evictPages answers a promise that fails or never settles', async () => {
  stubEnv('DOOP_INTEGRATIONS_HOOK_MS', '50')
  const { canvasId } = await bootedPages('Evicting data')
  await store.load(canvasId)
  store.keepPageDataThrough(() => [
    { id: 'failing', evictPages: () => Promise.reject(new Error('no letting go')) as unknown as void },
    { id: 'stalled', evictPages: () => new Promise<void>(() => {}) as unknown as void },
  ])
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    store.evictIdle(HOUR / 2, Date.now() + HOUR)
    expect(store.isLoaded(canvasId)).toBe(false)
    const said = () => error.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(canvasId))
    await expect
      .poll(said)
      .toEqual([
        `[integrations] failing could not let go of pages of ${canvasId}:`,
        `[integrations] stalled could not let go of pages of ${canvasId}:`,
      ])
  } finally {
    store.keepPageDataThrough(() => [])
    error.mockRestore()
    unstubAllEnvs()
  }
})

it('lets go of what an integration read for one render once the frame’s page is idle', async () => {
  const { canvasId, second, onSecond } = await bootedPages('Render data')
  const evictions: unknown[][] = []
  store.keepPageDataThrough(() => [
    { id: 'kept', loadPages: async () => {}, evictPages: (id, pageIds) => evictions.push([id, [...pageIds]]) },
  ])
  try {
    expect((await store.renderableFrame(onSecond.id))?.html).toBe('<p>2</p>')
    /* the frame's HTML was read for the render alone: its page never came into memory */
    expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
    store.evictIdle(HOUR / 2, Date.now() + HOUR)
    expect(evictions).toEqual([[canvasId, [second]]])
  } finally {
    store.keepPageDataThrough(() => [])
  }
})

it('keeps a canvas through a sweep while a render reads an integration’s data for it', async () => {
  const { canvasId, second, onSecond } = await bootedPages('Render data in flight')
  await store.loadPages(canvasId, [second])
  const evictions: unknown[][] = []
  let finish: () => void = () => {}
  const reading = new Promise<void>((resolve) => (finish = resolve))
  let started = false
  store.keepPageDataThrough(() => [
    {
      id: 'slow',
      loadPages: async (_id, pageIds) => {
        if (pageIds.length) return
        started = true
        await reading
      },
      evictPages: (id, pageIds) => evictions.push([id, [...pageIds]]),
    },
  ])
  try {
    const rendering = store.renderableFrame(onSecond.id)
    await expect.poll(() => started).toBe(true)
    /* idle by its clock, but the render is reading what the integration composes into it */
    store.evictIdle(HOUR / 2, Date.now() + HOUR)
    expect(evictions).toEqual([])
    expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(true)
    finish()
    expect((await rendering)?.html).toBe('<p>2</p>')

    store.evictIdle(HOUR / 2, Date.now() + HOUR)
    expect(evictions).toEqual([[canvasId, [second]]])
  } finally {
    store.keepPageDataThrough(() => [])
  }
})

it('keeps what an integration read for a render until the render has composed its document', async () => {
  const { canvasId, second, onSecond } = await bootedPages('Render composing')
  const evictions: unknown[][] = []
  store.keepPageDataThrough(() => [
    { id: 'kept', loadPages: async () => {}, evictPages: (id, pageIds) => evictions.push([id, [...pageIds]]) },
  ])
  let compose: () => void = () => {}
  const composed = new Promise<void>((resolve) => (compose = resolve))
  let handed: string | undefined
  try {
    /* the render waits for a slot before it composes the frame's document */
    const rendering = store.withRenderSource(store.getFrame(onSecond.id)!, async (source) => {
      await composed
      handed = source.html
    })
    await expect.poll(() => store.stats().pages).toBeGreaterThan(0)
    store.evictIdle(HOUR / 2, Date.now() + HOUR)
    expect(evictions.filter(([id]) => id === canvasId)).toEqual([])
    compose()
    await rendering
    expect(handed).toBe('<p>2</p>')
    /* the idle wait starts once the render has let go */
    store.evictIdle(HOUR / 2, Date.now() + 2 * HOUR)
    expect(evictions.filter(([id]) => id === canvasId)).toEqual([[canvasId, [second]]])
  } finally {
    store.keepPageDataThrough(() => [])
  }
})

it('says an integration’s failing loadPages once per canvas and kind, and again once it has recovered', async () => {
  stubEnv('DOOP_INTEGRATIONS_HOOK_MS', '50')
  const { canvasId, home, second } = await bootedPages('Failing data')
  let mode: 'fail' | 'stall' | 'ok' = 'fail'
  store.keepPageDataThrough(() => [
    {
      id: 'flaky',
      loadPages: () =>
        mode === 'fail'
          ? Promise.reject(new Error('no data today'))
          : mode === 'stall'
            ? new Promise<void>(() => {})
            : Promise.resolve(),
    },
  ])
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const said = () =>
    error.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('[integrations] flaky') && line.includes(canvasId))
  try {
    for (const pages of [[home], [second], [home, second]]) await store.loadPages(canvasId, pages)
    expect(said()).toEqual([`[integrations] flaky could not load pages of ${canvasId}:`])
    mode = 'stall'
    for (const pages of [[home], [second]]) await store.loadPages(canvasId, pages)
    expect(said()).toHaveLength(2)
    expect(said()[1]).toContain('[integrations] flaky loadPages timed out')
    /* it recovers, then fails again: said again */
    mode = 'ok'
    await store.loadPages(canvasId, [home])
    mode = 'fail'
    await store.loadPages(canvasId, [home])
    expect(said()).toHaveLength(3)
  } finally {
    store.keepPageDataThrough(() => [])
    error.mockRestore()
    unstubAllEnvs()
  }
})
