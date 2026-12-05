/* A package built against an apiVersion this server does not support: never imported, so its
   route must never answer. */
export default function unsupportedApi(doop) {
  return {
    id: 'unsupported-api',
    connectRouter() {
      const router = doop.express.Router()
      router.get('/ping', (_req, res) => res.json({ loaded: true }))
      return router
    },
  }
}
