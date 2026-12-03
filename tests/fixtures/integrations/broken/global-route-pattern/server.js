/* A package whose HTML-free route patterns carry the g and y flags: `test` would keep its place
   between requests, so every other request would read the canvas. */
export default function globalRoutePattern(doop) {
  return {
    id: 'global-route-pattern',
    htmlFreeCanvasRoutes: [
      ['GET', /^\/state$/g],
      ['GET', /^\/export$/y],
    ],
    canvasRouter() {
      const router = doop.express.Router({ mergeParams: true })
      router.get('/state', (_req, res) => res.json({ loaded: true }))
      return router
    },
  }
}
