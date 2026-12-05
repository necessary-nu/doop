/* A package whose router hooks are async functions: each answers a promise of a router, which Express
   cannot mount, and which the loader can tell from the function alone. Refused as it loads. */
export default function asyncRouters(doop) {
  const router = async () => doop.express.Router()
  return { id: 'async-routers', webhookRouter: router, connectRouter: router, canvasRouter: router }
}
