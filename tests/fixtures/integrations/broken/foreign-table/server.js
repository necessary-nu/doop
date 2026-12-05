/* A package whose migration makes a table beside its own whose name lacks its prefix
   (`foreign_table__`): refused, and neither table is kept. */
export default function foreignTable(doop) {
  return {
    id: 'foreign-table',
    connectRouter() {
      const router = doop.express.Router()
      router.get('/ping', (_req, res) => res.json({ loaded: true }))
      return router
    },
  }
}
