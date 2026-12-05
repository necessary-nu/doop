/* A package whose factory never answers: boot must not wait for it. */
export default function slowFactory() {
  return new Promise(() => {})
}
