/* A package that loads, and whose worker throws as the server starts it, once it is listening. */
export default function throwingWorker() {
  return {
    id: 'throwing-worker',
    startWorker() {
      throw new Error('the worker refuses to start')
    },
  }
}
