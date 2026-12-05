import { Router, type Response } from 'express'
import { z } from 'zod'
import { isAcpRuntime } from '../../shared/acp.ts'
import {
  AcpRequestError,
  acpConfigSchema,
  acpView,
  acpViewsFor,
  cancelAcpAuth,
  completeAcpAuth,
  disconnectAcp,
  refreshAcpCatalog,
  saveAcpConfig,
  startAcpAuth,
} from '../acpConnections.ts'
import { rateLimiter, type RateLimiter } from '../rateLimit.ts'

const completeLoginBody = z.object({ loginId: z.uuid(), code: z.string().min(1).max(4096).optional() }).strict()

function enforceLimit(limiter: RateLimiter, key: string, res: Response): boolean {
  if (limiter.take(key)) return true
  const retryAfter = Math.max(1, Math.ceil(limiter.retryAfter(key) / 1000))
  res.setHeader('Retry-After', String(retryAfter))
  res.status(429).json({ error: 'Too many requests. Try again shortly.' })
  return false
}

/** Per-user hosted ACP connections (mounted behind session/ban auth at /api/acp). */
export function acpRouter(wake: (userId: string) => void) {
  const router = Router()
  const refreshLimiter = rateLimiter({ limit: 10, windowMs: 60_000 })
  const loginStartLimiter = rateLimiter({ limit: 10, windowMs: 10 * 60_000 })

  router.get('/', async (req, res) => {
    try {
      res.json(await acpViewsFor(req.user!.id))
    } catch (error) {
      console.error('[acp] views failed:', error instanceof Error ? error.message : 'unknown')
      res.status(503).json({ error: 'ACP status unavailable.' })
    }
  })

  router.get('/:runtime', async (req, res) => {
    if (!isAcpRuntime(req.params.runtime)) return res.status(404).json({ error: 'Unknown ACP runtime.' })
    try {
      res.json(await acpView(req.params.runtime, req.user!.id))
    } catch (error) {
      console.error('[acp] view failed:', error instanceof Error ? error.message : 'unknown')
      res.status(503).json({ error: 'ACP status unavailable.' })
    }
  })

  router.post('/:runtime/login/start', async (req, res) => {
    if (!isAcpRuntime(req.params.runtime)) return res.status(404).json({ error: 'Unknown ACP runtime.' })
    if (!enforceLimit(loginStartLimiter, `${req.user!.id}:${req.params.runtime}`, res)) return
    try {
      res.json(await startAcpAuth(req.params.runtime, req.user!.id))
    } catch (error) {
      console.error('[acp] login start failed:', error instanceof Error ? error.message : 'unknown')
      const status = error instanceof AcpRequestError ? error.status : 503
      res.status(status).json({ error: error instanceof Error ? error.message : 'Could not start sign-in.' })
    }
  })

  router.post('/:runtime/login/complete', async (req, res) => {
    if (!isAcpRuntime(req.params.runtime)) return res.status(404).json({ error: 'Unknown ACP runtime.' })
    const parsed = completeLoginBody.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'Paste the authorization code or redirect URL.' })
    try {
      const result = await completeAcpAuth(
        req.params.runtime,
        req.user!.id,
        parsed.data.loginId,
        parsed.data.code,
        req.user!.id,
      )
      if ('pending' in result) return res.status(202).json(result)
      res.json(result)
      if (result.enabled) wake(req.user!.id)
    } catch (error) {
      console.error('[acp] login complete failed:', error instanceof Error ? error.message : 'unknown')
      const status = error instanceof AcpRequestError ? error.status : 400
      res.status(status).json({ error: error instanceof Error ? error.message : 'Could not complete sign-in.' })
    }
  })

  router.delete('/:runtime/login', async (req, res) => {
    if (!isAcpRuntime(req.params.runtime)) return res.status(404).json({ error: 'Unknown ACP runtime.' })
    await cancelAcpAuth(req.params.runtime, req.user!.id)
    res.json({ ok: true })
  })

  router.post('/:runtime/refresh', async (req, res) => {
    if (!isAcpRuntime(req.params.runtime)) return res.status(404).json({ error: 'Unknown ACP runtime.' })
    if (!enforceLimit(refreshLimiter, `${req.user!.id}:${req.params.runtime}`, res)) return
    try {
      const view = await refreshAcpCatalog(req.params.runtime, req.user!.id, req.user!.id)
      res.json(view)
      if (view.enabled) wake(req.user!.id)
    } catch (error) {
      console.error('[acp] refresh failed:', error instanceof Error ? error.message : 'unknown')
      const status = error instanceof AcpRequestError ? error.status : 503
      res.status(status).json({ error: error instanceof Error ? error.message : 'Could not reach the worker.' })
    }
  })

  router.put('/:runtime', async (req, res) => {
    if (!isAcpRuntime(req.params.runtime)) return res.status(404).json({ error: 'Unknown ACP runtime.' })
    const parsed = acpConfigSchema.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'Invalid connection preference.' })
    try {
      const view = await saveAcpConfig(req.params.runtime, req.user!.id, parsed.data, req.user!.id)
      res.json(view)
      if (parsed.data.enabled !== false && view.enabled) wake(req.user!.id)
    } catch (error) {
      console.error('[acp] update failed:', error instanceof Error ? error.message : 'unknown')
      res.status(409).json({ error: error instanceof Error ? error.message : 'Could not save settings.' })
    }
  })

  router.delete('/:runtime', async (req, res) => {
    if (!isAcpRuntime(req.params.runtime)) return res.status(404).json({ error: 'Unknown ACP runtime.' })
    try {
      res.json(await disconnectAcp(req.params.runtime, req.user!.id))
    } catch (error) {
      console.error('[acp] disconnect failed:', error instanceof Error ? error.message : 'unknown')
      res.status(503).json({ error: 'Could not disconnect.' })
    }
  })

  return router
}
