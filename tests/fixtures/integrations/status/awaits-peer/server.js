/* Its connection status answers only once later-peer's has been asked: asked one after the other, in
   id order, it would wait out the bound; asked together, both answer. */
const rendezvous = () =>
  (globalThis.__doopStatusRendezvous ??= (() => {
    let arrive
    const arrived = new Promise((resolve) => (arrive = resolve))
    return { arrive, arrived }
  })())

export default function awaitsPeer() {
  return {
    id: 'awaits-peer',
    async connectionStatus() {
      await rendezvous().arrived
      return { connected: true }
    },
  }
}
