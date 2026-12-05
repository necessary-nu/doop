import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAcp, discoverAcp, startAcpLogin, ANTIGRAVITY_AGENT } from '../server/acpAgent.ts'
import type { AcpEvent, AcpJob } from '../shared/acp.ts'

const job: AcpJob = {
  id: '1b088126-e936-4339-8c2a-e0593b629865',
  generation: '1b088126-e936-4339-8c2a-e0593b629866',
  profileKey: 'instance',
  token: 'a'.repeat(64),
  prompt: 'Make a card',
  system: 'Role, tokens, components and scope',
  maxTurns: 4,
  toolNames: ['read_canvas'],
  model: 'model-a',
  effort: 'high',
}
const fixture = fileURLToPath(new URL('./fixtures/acp/agent.mjs', import.meta.url))
const runtime = (scenario = 'harness') => ({
  runtimeId: 'antigravity' as const,
  command: process.execPath,
  args: [fixture, scenario],
  timeoutMs: 2000,
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    WORKER_TOKEN: 'must-not-inherit',
    GOOGLE_API_KEY: 'must-not-inherit',
  },
})
describe('ACP agent harness', () => {
  it.each(['harness', 'cancel'])('removes its temporary workspace after %s completion', async (scenario) => {
    const directory = await mkdtemp(join(tmpdir(), 'doop-acp-cleanup-test-'))
    const note = join(directory, 'fixture.workspace')
    try {
      const events: AcpEvent[] = []
      const configuration = runtime(scenario)
      await runAcp(job, 'https://doop.example', new AbortController().signal, (event) => events.push(event), {
        ...configuration,
        args: [...configuration.args, note],
        timeoutMs: scenario === 'cancel' ? 1000 : 3000,
      })
      const workspace = await readFile(note, 'utf8')
      await expect(access(workspace)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(events.at(-1)?.payload).toMatchObject({ kind: 'result', success: scenario === 'harness' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  it.each([false, true])(
    'enables the per-tool permission handshake only under verified worker policy: %s',
    async (enabled) => {
      const events: AcpEvent[] = []
      await runAcp(job, 'https://doop.example', new AbortController().signal, (event) => events.push(event), {
        ...runtime('mcp-permission'),
        ...(enabled ? { permissionPolicy: 'doop-mcp' as const } : {}),
      })
      expect(events.at(-1)?.payload).toMatchObject({ kind: 'result', success: enabled })
      if (enabled) expect(events.at(-1)?.payload).toMatchObject({ text: expect.stringContaining('"optionId":"allow"') })
    },
  )
  it('passes design instructions, one scoped HTTP MCP server and prompt to a fresh restricted session', async () => {
    const events: AcpEvent[] = []
    await runAcp(job, 'https://doop.example', new AbortController().signal, (event) => events.push(event), runtime())
    const final = events.at(-1)!.payload
    expect(final.kind).toBe('result')
    if (final.kind !== 'result') throw new Error('Missing result')
    expect(final.success).toBe(true)
    const echo = JSON.parse(final.text)
    expect(echo.prompt).toEqual([{ type: 'text', text: job.prompt }])
    expect(echo.system.antigravity.systemPrompt.append).toBe(job.system)
    expect(echo.mcp).toHaveLength(1)
    expect(echo.mcp[0].url).toBe(`https://doop.example/acp/mcp/${job.id}`)
    expect(echo.mcp[0].headers[0].value).toBe('Bearer [redacted]')
    expect(echo.agent).toBe(ANTIGRAVITY_AGENT)
    expect(echo.env.WORKER_TOKEN).toBeUndefined()
    expect(echo.env.GOOGLE_API_KEY).toBeUndefined()
    expect(JSON.stringify(events)).not.toContain(job.token)
  })

  it('passes locked-down Claude Code ACP session options and CLAUDE_CONFIG_DIR', async () => {
    const events: AcpEvent[] = []
    await runAcp(job, 'https://doop.example', new AbortController().signal, (event) => events.push(event), {
      ...runtime(),
      runtimeId: 'claude-acp',
      env: { PATH: process.env.PATH, HOME: '/tmp/claude-profile' },
    })
    const final = events.at(-1)!.payload
    expect(final.kind).toBe('result')
    if (final.kind !== 'result') throw new Error('Missing result')
    expect(final.success).toBe(true)
    const echo = JSON.parse(final.text)
    expect(echo.system.systemPrompt).toBe(job.system)
    expect(echo.system.claudeCode.options).toEqual({
      tools: [],
      settingSources: [],
      allowDangerouslySkipPermissions: false,
      allowedTools: ['mcp__doop__read_canvas'],
      maxTurns: 4,
    })
    expect(echo.env.CLAUDE_CONFIG_DIR).toBe('/tmp/claude-profile/.claude')
  })

  it('discovers the account catalog without prompting', async () => {
    expect((await discoverAcp(runtime(), new AbortController().signal)).models).toEqual([
      { id: 'model-a', name: 'Model A' },
    ])
  })

  it.each(['auth', 'eof', 'normal'])(
    'fails closed on %s and produces one sanitized terminal result',
    async (scenario) => {
      const events: AcpEvent[] = []
      await runAcp(
        job,
        'https://doop.example',
        new AbortController().signal,
        (event) => events.push(event),
        runtime(scenario),
      )
      expect(events.filter(({ payload }) => payload.kind === 'result')).toHaveLength(1)
      expect(events.at(-1)?.payload).toMatchObject({ kind: 'result', success: false, fromDoop: true })
      expect(JSON.stringify(events)).not.toContain('secret auth details')
      if (scenario === 'normal')
        expect(events.at(-1)?.payload).toMatchObject({ text: expect.stringContaining('outside the supported') })
    },
  )

  it('rejects a stale model before sending the prompt', async () => {
    const events: AcpEvent[] = []
    await runAcp(
      { ...job, model: 'missing' },
      'https://doop.example',
      new AbortController().signal,
      (event) => events.push(event),
      runtime(),
    )
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({ kind: 'result', success: false })
  })

  it('captures the OAuth URL from interactive login and feeds the pasted code over stdin', async () => {
    const script = [
      'console.log("Open this link:\\n  https://accounts.google.com/o/oauth2/auth?state=xyz\\nThen paste:");',
      'let data = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => { data += chunk; });',
      'process.stdin.on("end", () => { process.exit(data.trim() === "auth-code-123" ? 0 : 1); });',
    ].join('')
    const session = await startAcpLogin({
      runtimeId: 'antigravity',
      command: process.execPath,
      args: ['-e', script, '--'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    })
    expect(session.authUrl).toBe('https://accounts.google.com/o/oauth2/auth?state=xyz')
    await expect(session.complete('auth-code-123')).resolves.toBe('done')
  })

  it('captures OpenAI device-auth URL and one-time code for Codex login', async () => {
    const script = [
      'console.log("Visit https://auth.openai.com/codex/device\\nEnter code: ABCD-12345\\n");',
      'setTimeout(() => process.exit(0), 50);',
    ].join('')
    const session = await startAcpLogin({
      runtimeId: 'codex-acp',
      command: 'codex-acp',
      loginCommand: process.execPath,
      loginArgs: ['-e', script],
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    })
    expect(session.mode).toBe('browser')
    expect(session.authUrl).toBe('https://auth.openai.com/codex/device')
    expect(session.userCode).toBe('ABCD-12345')
    await expect(session.complete()).resolves.toBe('done')
  })
})
