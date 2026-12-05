/* Its connection status is something JSON cannot carry. */
export default function unjsonableStatus() {
  return { id: 'unjsonable-status', connectionStatus: async () => ({ seats: 3n }) }
}
