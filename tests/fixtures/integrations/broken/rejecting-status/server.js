/* A package that loads, and whose connection status fails for everyone who opens Integrations. */
export default function rejectingStatus() {
  return {
    id: 'rejecting-status',
    async connectionStatus() {
      throw new Error('relation "rejecting_status_accounts" does not exist')
    },
  }
}
