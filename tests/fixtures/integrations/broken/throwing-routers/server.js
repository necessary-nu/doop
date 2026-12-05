/* A package that loads, and each of whose routers throws as the server mounts it. */
export default function throwingRouters() {
  const refuse = (router) => () => {
    throw new Error(`the ${router} router refuses to be built`)
  }
  return {
    id: 'throwing-routers',
    webhookRouter: refuse('webhook'),
    connectRouter: refuse('connect'),
    canvasRouter: refuse('canvas'),
  }
}
