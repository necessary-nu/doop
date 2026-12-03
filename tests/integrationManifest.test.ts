import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkManifest,
  parseManifest,
  RESERVED_INTEGRATION_IDS,
  SUPPORTED_API_VERSIONS,
  type IntegrationManifest,
} from '../shared/integrationManifest.ts'
import { env, integrationConfig } from '../server/env.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/**
 * An integration package's manifest (spec: .context/specs/integration-packages.md, Package) and
 * where the server finds packages and their settings. What is refused is refused with a reason
 * the Integrations page can show the operator.
 */

const valid = {
  id: 'my-thing',
  name: 'My thing',
  version: '1.2.0',
  apiVersion: 1,
  server: 'server.js',
  client: './dist/client.js',
  css: 'client.css',
  migrations: 'migrations',
}

function parsed(raw: unknown): IntegrationManifest {
  const result = parseManifest(raw)
  if (!result.ok) throw new Error(result.reason)
  return result.manifest
}

const everyFile = { takenIds: new Set<string>(), hasFile: () => true }

/** Every TypeScript file of the server, where its routes are registered. */
function serverSources(): string[] {
  const root = path.join(import.meta.dirname, '..', 'server')
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => path.join(root, file))
}

describe('parseManifest', () => {
  it('reads a valid manifest, its paths relative to the package folder', () => {
    expect(parsed(valid)).toEqual({ ...valid, client: 'dist/client.js' })
    expect(parsed({ id: 'bare', name: 'Bare', version: '0.1.0', apiVersion: 1 })).toEqual({
      id: 'bare',
      name: 'Bare',
      version: '0.1.0',
      apiVersion: 1,
    })
  })

  it('refuses a malformed id', () => {
    for (const id of ['My-thing', '1thing', 'my_thing', 'my thing', '', '-thing', 'a'.repeat(41)]) {
      const result = parseManifest({ ...valid, id })
      expect(result, id).toMatchObject({ ok: false, reason: expect.stringContaining('id') })
    }
  })

  it("refuses a built-in's id", () => {
    expect(RESERVED_INTEGRATION_IDS).toEqual(
      expect.arrayContaining(['linear', 'slack', 'storybook', 'meta', 'packages']),
    )
    for (const id of RESERVED_INTEGRATION_IDS) {
      expect(parseManifest({ ...valid, id })).toMatchObject({
        ok: false,
        reason: `id "${id}" is reserved`,
        manifest: { id },
      })
    }
  })

  it("refuses the core's automation step types and the segments Doop's own canvas routes take", () => {
    for (const id of ['agent', 'pull', 'frames', 'components', 'comments', 'tokens', 'pages', 'guides', 'members']) {
      expect(parseManifest({ ...valid, id }), id).toMatchObject({ ok: false, reason: `id "${id}" is reserved` })
    }
  })

  it('reserves the first segment of every core route below /api/canvases/:id/ that could be an id', () => {
    const segments = new Set<string>()
    for (const file of serverSources()) {
      for (const [, segment] of readFileSync(file, 'utf8').matchAll(/['"`]\/api\/canvases\/:\w+\/([\w.-]+)/g))
        if (segment && /^[a-z][a-z0-9-]*$/.test(segment)) segments.add(segment)
    }
    expect(segments.size).toBeGreaterThan(20)
    expect([...segments].filter((segment) => !RESERVED_INTEGRATION_IDS.includes(segment)).sort()).toEqual([])
  })

  it('refuses an apiVersion this server does not support, keeping what the manifest says', () => {
    expect(SUPPORTED_API_VERSIONS).toEqual([1])
    expect(parseManifest({ ...valid, apiVersion: 2 })).toEqual({
      ok: false,
      reason: 'apiVersion 2 is not supported (this server supports 1)',
      manifest: { ...valid, client: 'dist/client.js', apiVersion: 2 },
    })
    expect(parseManifest({ ...valid, apiVersion: 1.5 })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('apiVersion'),
    })
  })

  it('refuses a path that leaves the package folder', () => {
    for (const server of ['../server.js', '/srv/server.js', 'dist/../../server.js', 'C:\\server.js', '.', './']) {
      expect(parseManifest({ ...valid, server }), server).toMatchObject({
        ok: false,
        reason: expect.stringContaining('server'),
      })
    }
  })

  it('refuses a manifest missing what every package names', () => {
    for (const field of ['id', 'name', 'version', 'apiVersion'] as const) {
      const { [field]: _left, ...rest } = valid
      expect(parseManifest(rest), field).toMatchObject({ ok: false, reason: expect.stringContaining(field) })
    }
    expect(parseManifest(null)).toMatchObject({ ok: false })
    expect(parseManifest([valid])).toMatchObject({ ok: false })
  })
})

describe('checkManifest', () => {
  it('accepts a manifest whose id is free and whose files are there', () => {
    expect(checkManifest(parsed(valid), everyFile)).toBeNull()
  })

  it('refuses an id already in use', () => {
    expect(checkManifest(parsed(valid), { ...everyFile, takenIds: new Set(['my-thing']) })).toBe(
      'id "my-thing" is already in use',
    )
  })

  it('refuses a file the folder does not have', () => {
    const asked: string[] = []
    const hasFile = (file: string) => {
      asked.push(file)
      return file !== 'dist/client.js'
    }
    expect(checkManifest(parsed(valid), { takenIds: new Set(), hasFile })).toBe(
      'client "dist/client.js" is not in the package folder',
    )
    expect(asked).toContain('dist/client.js')
    expect(checkManifest(parsed({ ...valid, client: undefined }), { takenIds: new Set(), hasFile })).toBeNull()
  })
})

describe('where packages and their settings come from', () => {
  afterEach(unstubAllEnvs)

  it('looks for packages in integrations under the working directory unless told otherwise', () => {
    stubEnv('DOOP_INTEGRATIONS_DIR', undefined)
    expect(env.DOOP_INTEGRATIONS_DIR).toBe(path.join(process.cwd(), 'integrations'))
    stubEnv('DOOP_INTEGRATIONS_DIR', 'mounted/packages')
    expect(env.DOOP_INTEGRATIONS_DIR).toBe(path.join(process.cwd(), 'mounted', 'packages'))
    const absolute = path.join(path.parse(process.cwd()).root, 'srv', 'doop-integrations')
    stubEnv('DOOP_INTEGRATIONS_DIR', absolute)
    expect(env.DOOP_INTEGRATIONS_DIR).toBe(absolute)
  })

  it('gives a package its own DOOP_INTEGRATION_<ID>_ variables, without the prefix', () => {
    stubEnv('DOOP_INTEGRATION_MY_THING_API_KEY', 'secret')
    stubEnv('DOOP_INTEGRATION_MY_THING_BASE_URL', 'https://example.test')
    stubEnv('DOOP_INTEGRATION_MY_THING_BLANK', '  ')
    stubEnv('DOOP_INTEGRATION_OTHER_API_KEY', 'not yours')
    stubEnv('DOOP_INTEGRATION_MY_THINGAMAJIG', 'not yours either')
    expect(integrationConfig('my-thing')).toEqual({ API_KEY: 'secret', BASE_URL: 'https://example.test' })
    expect(integrationConfig('nothing-set')).toEqual({})
  })
})
