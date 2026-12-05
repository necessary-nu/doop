/** Parse a strict HTTP(S) origin with no credentials, path, query, or hash. */
export function httpOrigin(value: string): string {
  const url = new URL(value)
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new Error('Expected an HTTP(S) origin without credentials or a path')
  }
  return url.origin
}
