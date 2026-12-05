import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkManifest,
  INTEGRATION_API_VERSION,
  parseManifest,
  RESERVED_INTEGRATION_IDS,
  type IntegrationManifest,
} from '../shared/integrationManifest.ts'
import doopPackage from '../package.json' with { type: 'json' }
import { env, integrationConfig } from '../server/env.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/**
 * An integration package's manifest (spec: .context/specs/integration-packages.md, Package) and
 * where the server finds packages and their settings. What is refused is refused with a reason
 * the Integrations page can show the operator.
 */

/* the Doop this server is: a package built against it loads, whatever a release has made it */
const DOOP = doopPackage.version

const valid = {
  id: 'my-thing',
  name: 'My thing',
  version: '1.2.0',
  apiVersion: DOOP,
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
    expect(parsed({ id: 'bare', name: 'Bare', version: '0.1.0', apiVersion: DOOP })).toEqual({
      id: 'bare',
      name: 'Bare',
      version: '0.1.0',
      apiVersion: DOOP,
    })
  })

  it('refuses a malformed id', () => {
    for (const id of [
      'My-thing',
      '1thing',
      'my_thing',
      'my thing',
      '',
      '-thing',
      'thing-',
      'my--thing',
      'a'.repeat(41),
    ]) {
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

  it('gives the integration APIs of Doop’s own version', () => {
    expect(INTEGRATION_API_VERSION).toBe(doopPackage.version)
  })

  it('reads apiVersion as the version of Doop a package was built against', () => {
    expect(parseManifest({ ...valid, apiVersion: '0.17.4' }, '0.17.4')).toMatchObject({ ok: true })
    for (const apiVersion of [0, 17, 0.17, '0.17', 'v0.17.4', '00.17.4', '0.17.4-beta.1', '0.17.4.0', '']) {
      expect(parseManifest({ ...valid, apiVersion }, '0.17.4'), String(apiVersion)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('apiVersion'),
      })
    }
  })

  it('loads, while Doop is 0.x, a package built for its minor, up to its own version', () => {
    for (const apiVersion of ['0.17.0', '0.17.3', '0.17.4'])
      expect(parseManifest({ ...valid, apiVersion }, '0.17.4'), apiVersion).toMatchObject({ ok: true })
    expect(parseManifest({ ...valid, apiVersion: '0.17.5' }, '0.17.4')).toEqual({
      ok: false,
      reason: 'apiVersion 0.17.5 is newer than this server, Doop 0.17.4: the package needs a newer Doop',
      manifest: { ...valid, client: 'dist/client.js', apiVersion: '0.17.5' },
    })
    for (const apiVersion of ['0.16.9', '0.18.0', '1.0.0'])
      expect(parseManifest({ ...valid, apiVersion }, '0.17.4'), apiVersion).toMatchObject({
        ok: false,
        reason: `apiVersion ${apiVersion} is not supported: this server is Doop 0.17.4, which loads packages built for Doop 0.17.0 up to 0.17.4`,
      })
  })

  it('loads, from Doop 1.0, a package built for its major, up to its own version', () => {
    for (const apiVersion of ['1.0.0', '1.3.9', '1.4.2'])
      expect(parseManifest({ ...valid, apiVersion }, '1.4.2'), apiVersion).toMatchObject({ ok: true })
    expect(parseManifest({ ...valid, apiVersion: '1.5.0' }, '1.4.2')).toMatchObject({
      ok: false,
      reason: 'apiVersion 1.5.0 is newer than this server, Doop 1.4.2: the package needs a newer Doop',
    })
    for (const apiVersion of ['0.17.4', '2.0.0'])
      expect(parseManifest({ ...valid, apiVersion }, '1.4.2'), apiVersion).toMatchObject({
        ok: false,
        reason: `apiVersion ${apiVersion} is not supported: this server is Doop 1.4.2, which loads packages built for Doop 1.0.0 up to 1.4.2`,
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

describe("the types package's README", () => {
  const readme = readFileSync(path.join(import.meta.dirname, '..', 'integration-api', 'README.md'), 'utf8')

  it('names every id a package may not take, and the longest it may be', () => {
    const unnamed = RESERVED_INTEGRATION_IDS.filter((id) => !readme.includes(`\`${id}\``))
    expect(unnamed).toEqual([])
    expect(readme).toContain('at most 40\n  characters')
  })

  it('says a canvas router reads the canvas id only with mergeParams', () => {
    expect(readme).toContain('Router({ mergeParams: true })')
    expect(readme).toContain('req.params.id')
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

  it('gives a package its own DOOP_INTEGRATION_<ID>__ variables, without the prefix', () => {
    stubEnv('DOOP_INTEGRATION_MY_THING__API_KEY', 'secret')
    stubEnv('DOOP_INTEGRATION_MY_THING__BASE_URL', 'https://example.test')
    stubEnv('DOOP_INTEGRATION_MY_THING__BLANK', '  ')
    stubEnv('DOOP_INTEGRATION_OTHER__API_KEY', 'not yours')
    stubEnv('DOOP_INTEGRATION_MY_THINGAMAJIG__API_KEY', 'not yours either')
    stubEnv('DOOP_INTEGRATION_MY_THING_API_KEY', 'one underscore: nobody’s')
    expect(integrationConfig('my-thing')).toEqual({ API_KEY: 'secret', BASE_URL: 'https://example.test' })
    expect(integrationConfig('nothing-set')).toEqual({})
  })

  it('keeps apart the settings of an id and of another id it begins', () => {
    stubEnv('DOOP_INTEGRATION_FOO__TOKEN', 'foo’s')
    stubEnv('DOOP_INTEGRATION_FOO_BAR__TOKEN', 'foo-bar’s')
    expect(integrationConfig('foo')).toEqual({ TOKEN: 'foo’s' })
    expect(integrationConfig('foo-bar')).toEqual({ TOKEN: 'foo-bar’s' })
  })
})
