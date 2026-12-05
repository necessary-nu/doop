/* A package that loads and leaves a rejection nobody handles, as it is imported and as its factory
   runs, the second after a real wait: Node's default for one is to end the process, which must not
   happen while the server is still booting. */
void Promise.reject(new Error('the stray rejection of the module'))

export default async function strayRejection() {
  await new Promise((resolve) => globalThis.setTimeout(resolve, 10))
  void Promise.reject(new Error('the stray rejection of the factory'))
  await new Promise((resolve) => globalThis.setTimeout(resolve, 10))
  return { id: 'stray-rejection' }
}
