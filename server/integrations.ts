import express from 'express'
import * as meta from './meta.ts'
import { extensions, OAuthStartError, type OAuthCallbackQuery, type OAuthConnect } from './extensions.ts'
import { isAdmin } from './access.ts'
import { packageStatuses } from './integrationLoader.ts'
import { awaitedHook, routerHook, withinHookBound } from './integrationHooks.ts'
import { jsonCopy } from './integrationApi.ts'
import { DESKTOP_CONNECT_PATH, isDesktopState, markDesktopState, unmarkDesktopState } from '../shared/desktopConnect.ts'
import type { IntegrationPackageStatus } from '../shared/integrationManifest.ts'

/**
 * The Integrations page's surface, mounted at /api/integrations (behind the
 * session gate). Connections are per user — an integration is a thing you
 * hold, and automations you own draw on it. Each provider gets its own
 * sub-path and its own key in the status object. The extensions' routes are
 * mounted by `mountIntegrationRoutes`, once the integration packages have
 * joined `extensions` at boot (server/integrationLoader.ts).
 */
export const integrationsRouter = express.Router()

interface IntegrationsStatus {
  meta: meta.MetaConnectionInfo & { enabled: boolean }
  /** every folder of the integrations directory, loaded or not */
  packages: IntegrationPackageStatus[]
  /** one key per extension (see server/extensions.ts) — the client side of
   *  each integration knows its own shape */
  [extension: string]: unknown
}

/** An extension's entry in the status when its `connectionStatus` threw or rejected (logged), so one
 *  integration's failure is not a 500 for everyone who opens Integrations. */
const STATUS_FAILED = Object.freeze({ error: 'its connection status could not be read' })

/** The Integrations page's status for the signed-in `user`: an instance admin is told in full why a
 *  package did not load, everyone else in short (server/integrationLoader.ts). Every extension's
 *  `connectionStatus` is asked at once, each within DOOP_INTEGRATIONS_HOOK_MS and its answer copied as
 *  JSON, so one that hangs or answers what JSON cannot carry is its own STATUS_FAILED, not a page
 *  that never answers or a 500. */
async function statusFor(user: NonNullable<express.Request['user']>): Promise<IntegrationsStatus> {
  const userId = user.id
  const [metaRow, connections] = await Promise.all([
    meta.getConnection(userId),
    Promise.all(
      extensions.flatMap(({ id, connectionStatus }) => {
        if (!connectionStatus) return []
        const connection = async () => jsonCopy(await withinHookBound(connectionStatus(userId), 'connectionStatus'))
        return [awaitedHook(id, 'connectionStatus', connection, STATUS_FAILED).then((answer) => [id, answer] as const)]
      }),
    ),
  ])
  return {
    ...Object.fromEntries(connections),
    meta: { enabled: meta.metaEnabled(), ...meta.connectionInfo(metaRow) },
    packages: packageStatuses({ full: isAdmin(user) }),
  }
}

integrationsRouter.get('/', async (req, res) => {
  res.json(await statusFor(req.user!))
})

/* Meta's round trip. The state proves it began here for THIS user — a code
   pasted from someone else's browser binds nothing. */
const metaOAuth: OAuthConnect = {
  start: async (userId) => {
    if (!meta.metaEnabled()) throw new OAuthStartError('the Meta app is not configured on this server')
    return meta.authorizeUrl(meta.signState(userId))
  },
  finish: async (userId, query) => {
    const fail = (reason: string) => `/integrations?metaError=${encodeURIComponent(reason)}`
    const state = meta.verifyState(query.state ?? '')
    if (!state || state.userId !== userId) return fail('the Meta handoff expired — try connecting again')
    if (!query.code) return fail(query.error_description ?? query.error ?? 'Meta sent no code back')
    try {
      await meta.connect(userId, query.code)
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'Meta rejected the connection')
    }
    return '/integrations?meta=connected'
  },
}

integrationsRouter.delete('/meta', async (req, res) => {
  await meta.disconnect(req.user!.id)
  res.json(await statusFor(req.user!))
})

/** Every OAuth integration by its URL segment: Meta, plus each extension
 *  that brings one (added by mountIntegrationRoutes). */
const oauthConnections = new Map<string, OAuthConnect>([['meta', metaOAuth]])

/** String values only: a repeated or nested parameter is not something any
 *  provider sends, so it is dropped rather than guessed at. */
function callbackQuery(query: unknown): OAuthCallbackQuery {
  if (typeof query !== 'object' || query === null) return {}
  return Object.fromEntries(
    Object.entries(query).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
}

function startErrorStatus(error: unknown): number | undefined {
  if (error instanceof OAuthStartError) return error.status
  const status = (error as { status?: unknown } | null)?.status
  return error instanceof Error && typeof status === 'number' ? status : undefined
}

/** A provider's finish never leaves the person on a bare error page: an
 *  unexpected failure lands on Integrations with a reason, like any other. */
async function finishOrExplain(id: string, oauth: OAuthConnect, userId: string, query: OAuthCallbackQuery) {
  try {
    return await oauth.finish(userId, query)
  } catch (error) {
    console.error(`[integrations] ${id} connect failed`, error)
    return `/integrations?${id}Error=${encodeURIComponent('Could not finish connecting. Try again.')}`
  }
}

function mountOAuth(id: string, oauth: OAuthConnect) {
  /* `desktop: true` marks the state so the provider's redirect is relayed
     back to the app instead of finishing in the browser */
  integrationsRouter.post(`/${id}/start`, async (req, res, next) => {
    try {
      const url = await oauth.start(req.user!.id)
      res.json({ url: req.body?.desktop === true ? markDesktopState(url) : url })
    } catch (error) {
      const status = startErrorStatus(error)
      if (status === undefined) return next(error)
      res.status(status).json({ error: (error as Error).message })
    }
  })

  integrationsRouter.get(`/${id}/callback`, async (req, res) => {
    if (req.impersonatedBy) return res.status(403).json({ error: 'viewing as another user — read only' })
    res.redirect(await finishOrExplain(id, oauth, req.user!.id, callbackQuery(req.query)))
  })

  /* the desktop app finishing a round trip the system browser relayed to it */
  integrationsRouter.post(`/${id}/complete`, async (req, res) => {
    const query = callbackQuery(req.body?.query)
    if (query.state) query.state = unmarkDesktopState(query.state)
    res.set('Cache-Control', 'no-store')
    res.json({ to: await finishOrExplain(id, oauth, req.user!.id, query) })
  })
}

/**
 * Mounted ahead of the session gate: a provider redirect whose state was
 * begun in the desktop app goes back to the app untouched (step 2 in
 * shared/desktopConnect.ts). The browser's own session, if any, plays no
 * part — it may well be another account. Anything else falls through to
 * the gated callback above.
 */
export function relayDesktopCallback(
  req: express.Request<{ provider: string }>,
  res: express.Response,
  next: express.NextFunction,
) {
  const provider = req.params.provider ?? ''
  if (!oauthConnections.has(provider) || !isDesktopState(req.query.state)) return next()
  const params = new URLSearchParams({ ...callbackQuery(req.query), provider })
  res.set('Cache-Control', 'no-store')
  res.redirect(`${DESKTOP_CONNECT_PATH}?${params}`)
}

/** Mount every OAuth round trip (Meta's and each extension's), then each
 *  extension's other connect routes under its id. Called once at boot by
 *  server/index.ts, after the integration packages have loaded: until then
 *  `extensions` holds only the built-ins. Success responses that should show
 *  the fresh status get it from statusFor. */
export function mountIntegrationRoutes(): void {
  for (const extension of extensions) {
    if (extension.oauth) oauthConnections.set(extension.id, extension.oauth)
  }
  for (const [id, oauth] of oauthConnections) mountOAuth(id, oauth)
  const helpers = {
    respondWithStatus: async (req: express.Request, res: express.Response) => {
      res.json(await statusFor(req.user!))
    },
  }
  for (const extension of extensions) {
    if (!extension.connectRouter) continue
    const router = routerHook(extension.id, 'connectRouter', () => extension.connectRouter!(helpers))
    if (router) integrationsRouter.use(`/${extension.id}`, router)
  }
}
