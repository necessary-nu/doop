import { spawnSync } from 'node:child_process'
import path from 'node:path'

export type Statement = [sql: string, params?: unknown[]]

const QUERY = `
import { PGlite } from '@electric-sql/pglite'
const [dir, statements] = process.argv.slice(1)
const db = new PGlite(dir)
const results = []
for (const [sql, params] of JSON.parse(statements)) results.push((await db.query(sql, params ?? [])).rows)
await db.close()
process.stdout.write(JSON.stringify(results))
`

/** Run statements on a stopped server's database, in a process of their own (the embedded
 *  database keeps its files open for the life of the process that opened it). */
export function sql(dataDir: string, statements: Statement[]): Record<string, unknown>[][] {
  const ran = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', QUERY, path.join(dataDir, 'data', 'pg'), JSON.stringify(statements)],
    { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  )
  if (ran.status !== 0) throw new Error(`database query failed: ${ran.stderr}`)
  return JSON.parse(ran.stdout) as Record<string, unknown>[][]
}
