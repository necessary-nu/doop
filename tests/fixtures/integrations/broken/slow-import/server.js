/* A package whose module never finishes evaluating (a top-level await that never settles): boot
   must not wait for its import. */
await new Promise(() => {})

export default function slowImport() {
  return { id: 'slow-import' }
}
