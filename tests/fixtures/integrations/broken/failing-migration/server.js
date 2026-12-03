/* A package whose migration fails: never imported, so its route must never answer. */
export default function failingMigration(doop) {
  return {
    id: 'failing-migration',
    connectRouter() {
      const router = doop.express.Router()
      router.get('/ping', (_req, res) => res.json({ loaded: true }))
      return router
    },
  }
}
