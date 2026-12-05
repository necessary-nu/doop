import express from 'express'
import { z } from 'zod'
import * as drizzleOrm from 'drizzle-orm'
import * as drizzlePgCore from 'drizzle-orm/pg-core'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import type { CanvasRole } from '../shared/canvasRole.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import { canvasRole } from './access.ts'
import { broadcast as toRoom } from './actions.ts'
import { runCanvasWrite } from './canvasWrites.ts'
import { db } from './db/index.ts'
import { sealedText } from './db/schema.ts'
import { integrationConfig } from './env.ts'
import { onCanvasEvent, type CanvasEventListener } from './events.ts'
import { AutomationPullError, OAuthStartError } from './extensions.ts'
import { afterCommit, detached, inTransaction } from './journal.ts'
import { runOperation } from './workBudget.ts'
import { store } from './store.ts'
import { bumpStyle, integrationDependency } from './styleVersion.ts'
import { assertWriteAllowed } from './writeRefusal.ts'

/**
 * What an integration package gets from Doop (spec: .context/specs/integration-packages.md,
 * Server API): the argument server/integrationLoader.ts calls the default export of the
 * package's `server.js` with. A mounted folder cannot import Doop's modules, so this is all of
 * Doop a package reaches, and the instances it is handed are Doop's own: its tables are tables
 * of `db`'s drizzle, its routers mount in Doop's Express. Versioned with Doop: a package's
 * `apiVersion` is the Doop it was built for (shared/integrationManifest.ts), so a change that
 * breaks a package is a breaking change of Doop's.
 */

/** `T` with every property, list, map and set inside it read-only: the type of what Doop hands a package
 *  from its own memory, which the package reads and must not change. Functions are left as they are. */
type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends ReadonlyMap<infer K, infer V>
      ? ReadonlyMap<K, DeepReadonly<V>>
      : T extends ReadonlySet<infer U>
        ? ReadonlySet<DeepReadonly<U>>
        : T extends object
          ? { readonly [P in keyof T]: DeepReadonly<T[P]> }
          : T

/** The database as a package sees it: drizzle's Postgres database with no schema of its own, on
 *  Postgres or PGlite alike. Its queries take the package's tables; Doop's are not among them. */
export type IntegrationDb = PgDatabase<PgQueryResultHKT>

export interface IntegrationServerApi {
  /** Doop's Express, for the routers a package's hooks answer */
  express: typeof express
  /** Doop's zod, for checking what a package's routes are sent */
  zod: typeof z
  /** Doop's drizzle: `orm` is `drizzle-orm` (`sql`, `eq`, …), `pgCore` is `drizzle-orm/pg-core` (`pgTable`, `text`, …) */
  drizzle: { orm: typeof drizzleOrm; pgCore: typeof drizzlePgCore }
  /** the database, which has run the package's migrations before the package is called. Doop's own tables are not
   *  part of the API: a package reads Doop's data through the functions here, and a Doop table becomes API only by
   *  being added to `IntegrationServerApi` on purpose */
  db: IntegrationDb
  /** a column for credentials a package keeps for its users, Doop's own (server/db/schema.ts): sealed on write,
   *  opened on read, never filtered on; listed in the package's `sealedColumns`, it is resealed at boot */
  sealedText: typeof sealedText
  /** the package's `DOOP_INTEGRATION_<ID>__<NAME>` variables, by `<NAME>` */
  config: Readonly<Record<string, string>>
  /** a canvas from memory, as a live view of Doop's own: it changes as the canvas does, and a package must never
   *  change it (writes go through `runCanvasWrite`), hence read-only. Its frames' `html` throws until their page
   *  is loaded (`loadFrame`) */
  getCanvas(canvasId: string): DeepReadonly<Canvas> | undefined
  /** a frame from memory, a live view as `getCanvas`'s is, never to be changed; its `html` throws until its page
   *  is loaded (`loadFrame`) */
  getFrame(frameId: string): DeepReadonly<Frame> | undefined
  /** a frame with its HTML read into memory, a live view as `getFrame`'s is, or undefined when there is none */
  loadFrame(frameId: string): Promise<DeepReadonly<Frame> | undefined>
  /** load and hold only these frames' pages and the canvas's component mains for the duration of `work`,
   *  releasing the hold when `work` settles (`store.withFrames`): for an `htmlFreeCanvasRoutes` handler that
   *  reads or writes specific frames via `runCanvasWrite` without loading the rest of the canvas */
  withFrames<T>(canvasId: string, frameIds: readonly string[], work: () => Promise<T>): Promise<T>
  /** what a user may do on a canvas (`view`, `comment`, `edit`), or null for no access */
  canvasRole(userId: string | undefined, canvas: DeepReadonly<Canvas>): CanvasRole | null
  /** the one way to write a canvas's frames, components and tokens (server/canvasWrites.ts). Inside a request's,
   *  tool call's or `operation`'s write boundary it is part of it; outside any (a worker, a timer, a notice) it is
   *  an operation of its own, committed when it resolves and undone when it rejects */
  runCanvasWrite: typeof runCanvasWrite
  /** run `work` as one operation of the package's own (server/workBudget.ts `runOperation`): one write boundary
   *  and one work budget, committed when `work` resolves and undone, every write of it, when it throws or rejects.
   *  Never part of a request it is called in: it commits on its own. For a worker or a notice that writes several
   *  things that belong together; `name` is what logs and the stall watchdog call it */
  operation<T>(name: string, work: () => T | Promise<T>): Promise<T>
  /** the stable `data-doop-id` of the element a positional selector names, stamped in as an annotation when it has none
   *  (the frame read into memory first, if it is not), answered once the frame carrying it is stored. Undefined when
   *  the frame is gone (before or while the stamp is stored) or is being streamed into, the selector is longer than
   *  `MAX_ELEMENT_SELECTOR_CHARS` or names nothing in the stored HTML, the element there is not the one `like` (its
   *  live excerpt) describes, or the stamp could not be stored */
  ensureElementId(
    frameId: string,
    selector: string,
    by: string,
    like?: string,
  ): Promise<{ id: string; frame: DeepReadonly<Frame> } | undefined>
  /** `ensureElementId` for many elements of one frame: the `data-doop-id` of the element each positional
   *  selector names, in order, null where it finds nothing, every one it stamps in one annotation write
   *  (sign-off stands, no version). Resolves once the frame carrying them is stored, so the package's own
   *  rows naming them are never written ahead of it. Undefined when the frame is gone, is being streamed
   *  into, or could not be stored */
  ensureElementIds(
    frameId: string,
    selectors: readonly string[],
    by: string,
  ): Promise<{ ids: (string | null)[]; frame: DeepReadonly<Frame> } | undefined>
  /** observe comments, new frames, finished tasks and stored assets once they are stored (server/events.ts); answers
   *  the unsubscribe. One made while the factory runs starts once the loader accepts the package, and never for a
   *  package it refuses */
  onCanvasEvent: typeof onCanvasEvent
  /** send `payload` to the people in a canvas's room (signed-out guests excepted), as an `integration`
   *  message under this package's id, which the browser hands the package's `onRoomMessage`. Unscoped
   *  calls reach every signed-in role in the room (`view` and `comment` share-link visitors included);
   *  pass `audience` to restrict recipients by minimum canvas role or specific user ids. Inside a
   *  request or tool call it waits for that operation to commit, and is dropped when the operation is
   *  undone; outside one it is sent now. `payload` is copied as JSON when called, and throws a TypeError
   *  when JSON cannot carry it */
  broadcast(canvasId: string, payload: unknown, audience?: { minRole?: CanvasRole; userIds?: readonly string[] }): void
  /** retire every cached render of the canvas whose `compose.renderKeys` named `key` (a frame's id, for a package
   *  with no `renderKeys`): call it whenever what `compose` puts into a frame changes on the server, with `restyle`
   *  for the clients, or a render made before (an image, a thumbnail) is served as current */
  bumpRender(canvasId: string, key: string): void
  /** send these frames composed again to the clients that do not compose the package's part themselves (native
   *  apps, older tabs, a browser where its client did not load, a signed-out guest), once a write in progress
   *  commits: call it whenever what `compose` puts into them changes */
  restyle(canvasId: string, frameIds: readonly string[]): void
  /** the errors Doop tells apart by class: an automation step that throws `AutomationPullError` with
   *  `'reconnect'` makes its run offer the reconnect; an OAuth start that throws `OAuthStartError` is
   *  answered with its status and message */
  errors: { AutomationPullError: typeof AutomationPullError; OAuthStartError: typeof OAuthStartError }
}

/** `value` as JSON carries it, copied now: a TypeError for what JSON cannot carry (a cycle, a
 *  BigInt, a bare function or undefined), so a package's mistake fails where the package made it
 *  rather than as the room sends. */
export function jsonCopy(value: unknown): unknown {
  const json = JSON.stringify(value)
  if (json === undefined) throw new TypeError(`${typeof value} is not JSON`)
  return JSON.parse(json)
}

/* the room's restyle for the clients that do not compose an integration's part: server/index.ts hands it over */
let restyleFrames: (canvasId: string, frameIds: readonly string[]) => void = () => {}

export function restyleThrough(restyle: (canvasId: string, frameIds: readonly string[]) => void) {
  restyleFrames = restyle
}

/** A package's API, and what decides whether what the package subscribes to through it runs. */
export interface PackageApi {
  api: IntegrationServerApi
  /** the package joined `extensions`: what it subscribed to while its factory ran starts now, and what it
   *  subscribes to later starts at once */
  accept(): void
  /** the package was refused: what it subscribed to is dropped, and so is anything it subscribes to later */
  refuse(): void
}

interface HeldListener {
  listener: CanvasEventListener
  /** the subscription's end, once it has started */
  stop?: () => void
}

/** `onCanvasEvent` for a package the loader has not judged yet: a factory runs before its package is
 *  checked, so a listener it adds then waits for `accept`, and a refused package's never starts. */
function heldCanvasEvents() {
  let state: 'held' | 'accepted' | 'refused' = 'held'
  const held = new Set<HeldListener>()
  return {
    onCanvasEvent(listener: CanvasEventListener): () => void {
      if (state === 'accepted') return onCanvasEvent(listener)
      if (state === 'refused') return () => {}
      const entry: HeldListener = { listener }
      held.add(entry)
      return () => {
        held.delete(entry)
        entry.stop?.()
      }
    },
    accept() {
      if (state !== 'held') return
      state = 'accepted'
      for (const entry of held) entry.stop = onCanvasEvent(entry.listener)
      held.clear()
    },
    refuse() {
      if (state !== 'held') return
      state = 'refused'
      held.clear()
    },
  }
}

/** The API handed to the package `id`, its `config` read from the environment now. What the package
 *  subscribes to through it waits until the loader calls `accept`. */
export function integrationApi(id: string): PackageApi {
  const events = heldCanvasEvents()
  /* an operation of the package's own, apart from whatever it is called in */
  const operation = async <T>(name: string, work: () => T | Promise<T>, canvasId?: string): Promise<T> => {
    assertWriteAllowed(canvasId)
    return detached(() => runOperation(`integration ${id}: ${name}`, canvasId, work))
  }
  /* a write of the API's own: part of the write boundary it is called in, else an operation of its own */
  const writing = async <T>(name: string, canvasId: string | undefined, work: () => Promise<T>): Promise<T> => {
    assertWriteAllowed(canvasId)
    return inTransaction() ? work() : operation(name, work, canvasId)
  }
  const api: IntegrationServerApi = Object.freeze({
    express,
    zod: z,
    drizzle: Object.freeze({ orm: drizzleOrm, pgCore: drizzlePgCore }),
    /* the same database, typed without Doop's schema. drizzle carries the schema in the database's
       type (`_.fullSchema`, the `query` builders), so Doop's is assignable only through `unknown`;
       what a package calls (`select`, `insert`, `update`, `delete`, `transaction`, `execute`)
       takes any table, the package's own */
    db: db as unknown as IntegrationDb,
    sealedText,
    config: Object.freeze(integrationConfig(id)),
    getCanvas: (canvasId: string) => store.getCanvas(canvasId),
    getFrame: (frameId: string) => store.getFrame(frameId),
    loadFrame: (frameId: string) => store.loadFrame(frameId),
    withFrames: <T>(canvasId: string, frameIds: readonly string[], work: () => Promise<T>) =>
      store.withFrames(canvasId, frameIds, work),
    /* canvasRole only reads the canvas, so the read-only view is the canvas it takes */
    canvasRole: (userId: string | undefined, canvas: DeepReadonly<Canvas>) => canvasRole(userId, canvas as Canvas),
    runCanvasWrite: ((canvasId, command) =>
      writing(command.type, canvasId, () => runCanvasWrite(canvasId, command))) as typeof runCanvasWrite,
    operation: <T>(name: string, work: () => T | Promise<T>) => operation(name, work),
    /* always an operation of its own: stamping sub-commits (`checkpoint`) so the stamp is on disk
       before anything names the id, and must never commit unrelated writes in an enclosing operation */
    ensureElementId: (frameId: string, selector: string, by: string, like?: string) =>
      operation('stamp-element-id', async () => {
        const frame = await store.loadFrame(frameId)
        if (!frame) return undefined
        return runCanvasWrite(frame.canvasId, {
          type: 'stamp-element-id',
          frameId,
          selector,
          by,
          ...(like ? { like } : {}),
        })
      }),
    ensureElementIds: (frameId: string, selectors: readonly string[], by: string) =>
      operation('stamp-element-ids', async () => {
        const frame = await store.loadFrame(frameId)
        if (!frame) return undefined
        const stamped = await runCanvasWrite(frame.canvasId, {
          type: 'stamp-element-ids',
          frameId,
          selectors: [...selectors],
          by,
        })
        return (
          stamped && { ids: stamped.stamps.map((stamp) => ('id' in stamp ? stamp.id : null)), frame: stamped.frame }
        )
      }),
    onCanvasEvent: events.onCanvasEvent,
    broadcast: (
      canvasId: string,
      payload: unknown,
      audience?: { minRole?: CanvasRole; userIds?: readonly string[] },
    ) => {
      assertWriteAllowed(canvasId)
      toRoom(canvasId, { type: 'integration', id, payload: jsonCopy(payload) }, undefined, audience)
    },
    bumpRender: (canvasId: string, key: string) => {
      assertWriteAllowed(canvasId)
      bumpStyle(canvasId, integrationDependency(id, key))
    },
    restyle: (canvasId: string, frameIds: readonly string[]) => {
      assertWriteAllowed(canvasId)
      const named = [...frameIds]
      afterCommit(() => restyleFrames(canvasId, named))
    },
    errors: Object.freeze({ AutomationPullError, OAuthStartError }),
  })
  return { api, accept: events.accept, refuse: events.refuse }
}
