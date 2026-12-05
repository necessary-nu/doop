import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import doopPackage from '../package.json' with { type: 'json' }

/* A fixture package (tests/fixtures/integrations/) copied to `target`, where a test's server finds its packages. A
   fixture's manifest names the Doop it was written for as its apiVersion, and a release moves Doop's version on, so
   one naming this Doop or an earlier one is mounted as built for this one: a release never turns the fixtures away.
   One naming a newer Doop (unsupported-api's) is mounted as it is, refused as it is meant to be. */
export function mountPackage(source: string, target: string): void {
  cpSync(source, target, { recursive: true })
  const file = path.join(target, 'manifest.json')
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return
  }
  const { apiVersion } = manifest
  if (typeof apiVersion !== 'string' || newer(apiVersion, doopPackage.version)) return
  writeFileSync(file, JSON.stringify({ ...manifest, apiVersion: doopPackage.version }, null, 2))
}

function newer(version: string, than: string): boolean {
  const [a, b] = [version, than].map((text) => text.split('.').map(Number))
  for (const at of [0, 1, 2]) {
    const difference = (a?.[at] ?? 0) - (b?.[at] ?? 0)
    if (difference) return difference > 0
  }
  return false
}
