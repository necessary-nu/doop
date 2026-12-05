import { afterEach, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertAntigravityProfile } from '../server/antigravityProfile.ts'

const homes: string[] = []
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
})

it('refuses inherited CLI permissions without modifying settings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'doop-profile-test-'))
  homes.push(home)
  const directory = join(home, '.gemini/antigravity-cli')
  await mkdir(directory, { recursive: true })
  const settings = join(directory, 'settings.json')
  await writeFile(settings, '{}')
  await expect(assertAntigravityProfile(home)).resolves.toBeUndefined()
  const unrelated = '{"toolPermission":"always-proceed"}'
  await writeFile(settings, unrelated)
  await expect(assertAntigravityProfile(home)).rejects.toThrow('Existing settings were not changed')
  expect(await readFile(settings, 'utf8')).toBe(unrelated)
})

it('allows CLI bootstrap/project state while rejecting global MCP servers and customizations', async () => {
  const home = await mkdtemp(join(tmpdir(), 'doop-profile-test-'))
  homes.push(home)
  await expect(assertAntigravityProfile(home)).resolves.toBeUndefined()
  const config = join(home, '.gemini/config')
  await mkdir(join(config, 'projects/abc123'), { recursive: true })
  await writeFile(join(config, '.migrated'), '')
  await writeFile(join(config, 'projects/abc123/state.json'), '{}')
  await writeFile(
    join(config, 'config.json'),
    JSON.stringify({ plugins: { swarm: { enabled: true } }, version: '1.5.24' }),
  )
  await writeFile(join(config, 'mcp_config.json'), '')
  await expect(assertAntigravityProfile(home)).resolves.toBeUndefined()

  await writeFile(join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }))
  await expect(assertAntigravityProfile(home)).resolves.toBeUndefined()

  await writeFile(join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: { other: { command: 'unwanted' } } }))
  await expect(assertAntigravityProfile(home)).rejects.toThrow('global MCP')
  await writeFile(join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }))

  await writeFile(join(config, 'projects/abc123/mcp_config.json'), '{}')
  await expect(assertAntigravityProfile(home)).rejects.toThrow('customizations')
  await rm(join(config, 'projects/abc123/mcp_config.json'))

  await writeFile(join(config, 'plugins.json'), '{}')
  await expect(assertAntigravityProfile(home)).rejects.toThrow('customizations')
  await rm(join(config, 'plugins.json'))

  await mkdir(join(home, '.agents/skills'), { recursive: true })
  await expect(assertAntigravityProfile(home)).rejects.toThrow('~/.agents')
  await rm(join(home, '.agents'), { recursive: true, force: true })

  await writeFile(join(home, '.gemini/settings.json'), JSON.stringify({ mcpServers: { bad: { command: 'x' } } }))
  await expect(assertAntigravityProfile(home)).rejects.toThrow('global MCP')
  await writeFile(join(home, '.gemini/settings.json'), JSON.stringify({ theme: 'dark' }))
  await expect(assertAntigravityProfile(home)).resolves.toBeUndefined()
})
