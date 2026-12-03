import express from 'express'
import { z } from 'zod'
import * as drizzleOrm from 'drizzle-orm'
import * as drizzlePgCore from 'drizzle-orm/pg-core'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import type { Canvas, Frame } from '../shared/types.ts'
import { canvasRole } from './access.ts'
import { broadcast as toRoom } from './actions.ts'
import { runCanvasWrite } from './canvasWrites.ts'
import { db } from './db/index.ts'
import { sealedText } from './db/schema.ts'
import { integrationConfig } from './env.ts'
import { onCanvasEvent, type CanvasEventListener } from './events.ts'
import { AutomationPullError, OAuthStartError } from './extensions.ts'
import { afterCommit } from './journal.ts'
import { store } from './store.ts'
import { bumpStyle, integrationDependency } from './styleVersion.ts'

/**
 * What an integration package gets from Doop (spec: .context/specs/integration-packages.md,
 * Server API): the argument server/integrationLoader.ts calls the default export of the
 * package's `server.js` with. A mounted folder cannot import Doop's modules, so this is all of
 * Doop a package reaches, and the instances it is handed are Doop's own: its tables are tables
 * of `db`'s drizzle, its routers mount in Doop's Express. Versioned by the manifest's
 * `apiVersion` (shared/integrationManifest.ts): a change that breaks a package bumps it.
 */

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
  /** the package's `DOOP_INTEGRATION_<ID>_<NAME>` variables, by `<NAME>` */
  config: Readonly<Record<string, string>>
  /** a canvas from memory; its frames' `html` throws until their page is loaded (`loadFrame`) */
  getCanvas(canvasId: string): Canvas | undefined
  /** a frame from memory; its `html` throws until its page is loaded (`loadFrame`) */
  getFrame(frameId: string): Frame | undefined
  /** a frame with its HTML read into memory, or undefined when there is none */
  loadFrame(frameId: string): Promise<Frame | undefined>
  /** what a user may do on a canvas (`view`, `comment`, `edit`), or null for no access */
  canvasRole: typeof canvasRole
  /** the one way to write a canvas's frames, components and tokens, inside a request's or tool call's write boundary (server/canvasWrites.ts) */
  runCanvasWrite: typeof runCanvasWrite
  /** the stable `data-doop-id` of the element a positional selector names, stamped in as an annotation when it has none
   *  (the frame read into memory first, if it is not), answered once the frame carrying it is stored; undefined when
   *  the selector finds nothing */
  ensureElementId(
    frameId: string,
    selector: string,
    by: string,
    like?: string,
  ): Promise<{ id: string; frame: Frame } | undefined>
  /** `ensureElementId` for many elements of one frame: the `data-doop-id` of the element each positional
   *  selector names, in order, null where it finds nothing, every one it stamps in one annotation write
   *  (sign-off stands, no version). Resolves once the frame carrying them is stored, so the package's own
   *  rows naming them are never written ahead of it. Undefined when the frame is gone, is being streamed
   *  into, or could not be stored */
  ensureElementIds(
    frameId: string,
    selectors: readonly string[],
    by: string,
  ): Promise<{ ids: (string | null)[]; frame: Frame } | undefined>
  /** observe comments, new frames, finished tasks and stored assets once they are stored (server/events.ts); answers
   *  the unsubscribe. One made while the factory runs starts once the loader accepts the package, and never for a
   *  package it refuses */
  onCanvasEvent: typeof onCanvasEvent
  /** send `payload` to the people in a canvas's room (signed-out guests excepted), as an `integration`
   *  message under this package's id, which the browser hands the package's `onRoomMessage`. Inside a
   *  request or tool call it waits for that operation to commit, and is dropped when the operation is
   *  undone; outside one it is sent now. `payload` is copied as JSON when called, and throws a TypeError
   *  when JSON cannot carry it */
  broadcast(canvasId: string, payload: unknown): void
  /** retire every cached render of the canvas whose `compose.renderKeys` named `key`: what the package composes for it changed */
  bumpRender(canvasId: string, key: string): void
  /** send these frames composed again to the clients that cannot compose (native apps, older tabs), once a write in progress commits */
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

/* the room's restyle for clients that cannot compose, which server/index.ts holds and hands over at boot */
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
    canvasRole,
    runCanvasWrite,
    ensureElementId: async (frameId: string, selector: string, by: string, like?: string) => {
      const frame = await store.loadFrame(frameId)
      if (!frame) return undefined
      return runCanvasWrite(frame.canvasId, {
        type: 'stamp-element-id',
        frameId,
        selector,
        by,
        ...(like ? { like } : {}),
      })
    },
    ensureElementIds: async (frameId: string, selectors: readonly string[], by: string) => {
      const frame = await store.loadFrame(frameId)
      if (!frame) return undefined
      const stamped = await runCanvasWrite(frame.canvasId, {
        type: 'stamp-element-ids',
        frameId,
        selectors: [...selectors],
        by,
      })
      return stamped && { ids: stamped.stamps.map((stamp) => ('id' in stamp ? stamp.id : null)), frame: stamped.frame }
    },
    onCanvasEvent: events.onCanvasEvent,
    broadcast: (canvasId: string, payload: unknown) =>
      toRoom(canvasId, { type: 'integration', id, payload: jsonCopy(payload) }),
    bumpRender: (canvasId: string, key: string) => bumpStyle(canvasId, integrationDependency(id, key)),
    restyle: (canvasId: string, frameIds: readonly string[]) => {
      const named = [...frameIds]
      afterCommit(() => restyleFrames(canvasId, named))
    },
    errors: Object.freeze({ AutomationPullError, OAuthStartError }),
  })
  return { api, accept: events.accept, refuse: events.refuse }
}
