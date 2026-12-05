/* A package whose factory throws as the loader calls it. */
export default function throwingFactory() {
  throw new Error('the throwing factory refuses to start')
}
