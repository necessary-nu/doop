/* Its connection status never settles. */
export default function neverAnswers() {
  return { id: 'never-answers', connectionStatus: () => new Promise(() => {}) }
}
