/* Being asked for its connection status lets awaits-peer's answer. */
const rendezvous = () =>
  (globalThis.__doopStatusRendezvous ??= (() => {
    let arrive
    const arrived = new Promise((resolve) => (arrive = resolve))
    return { arrive, arrived }
  })())

export default function laterPeer() {
  return {
    id: 'later-peer',
    async connectionStatus() {
      rendezvous().arrive()
      return { connected: false }
    },
  }
}
