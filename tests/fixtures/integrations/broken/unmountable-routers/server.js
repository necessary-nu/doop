/* A package that loads, and whose router hooks answer what is not a router, in ways only calling them
   shows: a promise of one from a plain function, an object, nothing. None is mounted. */
export default function unmountableRouters(doop) {
  return {
    id: 'unmountable-routers',
    webhookRouter: () => Promise.resolve(doop.express.Router()),
    connectRouter: () => ({ get() {} }),
    canvasRouter: () => undefined,
  }
}
