import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { methods, type SessionConfigOption } from '@agentclientprotocol/sdk'
import { withAcpProcess } from './acpClient.ts'
import { acpCatalog, configChoices, createAcpProjection } from './acpEvents.ts'
import {
  ACP_RUNTIME_LABELS,
  ACP_RUN_TIMEOUT_MS,
  type AcpCatalog,
  type AcpEvent,
  type AcpJob,
  type AcpLoginMode,
  type AcpRuntimeId,
} from '../shared/acp.ts'
import { httpOrigin } from '../shared/httpOrigin.ts'
import { doopPermission } from './acpPermissions.ts'

const execFileAsync = promisify(execFile)

const ANTIGRAVITY_CLI_VERSION = '1.5.24'
export const ANTIGRAVITY_AGENT = `---
name: doop
description: Design on the assigned Doop canvas through its MCP tools
mainAgent: true
subagent: false
tools: []
skills: []
plugins: []
commandExecutionPolicy: off
---
Use the supplied Doop MCP tools for all canvas work. Do not access files, commands, URLs or other servers.
`

const CODEX_BASELINE_CONFIG = `approval_policy = "on-request"
sandbox_mode = "read-only"
`

const VIBE_BASELINE_CONFIG = `enabled_tools = ["doop_*"]
`

export interface AcpRuntimeConfig {
  runtimeId?: AcpRuntimeId
  command: string
  args?: string[]
  /** Command used for interactive login and auth-status checks (defaults per runtime). */
  loginCommand?: string
  loginArgs?: string[]
  env: NodeJS.ProcessEnv
  /** Shorter deadlines for fixtures and operator diagnostics. */
  timeoutMs?: number
  /** Enabled only by a host that verifies the isolated profile before every run. */
  permissionPolicy?: 'doop-mcp'
}

export interface AcpLoginSession {
  mode: AcpLoginMode
  authUrl: string
  userCode?: string
  complete: (code?: string) => Promise<'done' | 'pending'>
  cancel: () => void
}

function runtimeIdOf(runtime: AcpRuntimeConfig): AcpRuntimeId {
  return runtime.runtimeId ?? 'antigravity'
}

async function inWorkspace<T>(runtimeId: AcpRuntimeId, run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), `doop-${runtimeId}-`))
  try {
    if (runtimeId === 'antigravity') {
      await mkdir(join(directory, '.agents/agents'), { recursive: true })
      await writeFile(join(directory, '.agents/agents/doop.md'), ANTIGRAVITY_AGENT, { mode: 0o600 })
    }
    return await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function ensureBaselineProfileConfig(runtime: AcpRuntimeConfig): Promise<void> {
  const runtimeId = runtimeIdOf(runtime)
  const home = runtime.env.HOME
  if (!home) return
  if (runtimeId === 'codex-acp') {
    const dir = join(home, '.codex')
    const configPath = join(dir, 'config.toml')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await access(configPath).catch(() => writeFile(configPath, CODEX_BASELINE_CONFIG, { mode: 0o600 }))
  } else if (runtimeId === 'mistral-acp') {
    const dir = join(home, '.vibe')
    const configPath = join(dir, 'config.toml')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(configPath, VIBE_BASELINE_CONFIG, { mode: 0o600 })
  }
}

function childEnv(runtime: AcpRuntimeConfig): NodeJS.ProcessEnv {
  const runtimeId = runtimeIdOf(runtime)
  const home = runtime.env.HOME ?? ''
  return {
    PATH: runtime.env.PATH,
    HOME: home,
    LANG: 'C.UTF-8',
    NO_BROWSER: 'true',
    BROWSER: 'false',
    ...(runtimeId === 'claude-acp' && home ? { CLAUDE_CONFIG_DIR: join(home, '.claude') } : {}),
    ...(runtimeId === 'codex-acp' && home ? { CODEX_HOME: join(home, '.codex') } : {}),
    ...(runtimeId === 'mistral-acp' && home ? { VIBE_HOME: join(home, '.vibe'), VIBE_TOKEN_STORE: 'file' } : {}),
  }
}

function processOptions(runtime: AcpRuntimeConfig, directory: string) {
  const runtimeId = runtimeIdOf(runtime)
  const args =
    runtimeId === 'antigravity'
      ? [
          ...(runtime.args ?? []),
          'acp',
          '--process-per-session',
          '--include-default-customizations=false',
          '--disable-telemetry',
          '--agent',
          'doop',
          '--log-file',
          join(directory, 'acp.log'),
        ]
      : [...(runtime.args ?? [])]
  return {
    command: runtime.command,
    args,
    cwd: directory,
    env: childEnv(runtime),
    timeoutMs: runtime.timeoutMs ?? ACP_RUN_TIMEOUT_MS - 60_000,
  }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return
  try {
    if (process.platform === 'win32') child.kill(signal)
    else process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

function stripAnsi(text: string): string {
  // Strip CSI escape sequences emitted by interactive CLI login prompts (e.g. codex login --device-auth).
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
}

function extractAuthUrl(output: string): string | undefined {
  const clean = stripAnsi(output)
  const candidates = clean.match(/https:\/\/[^\s<>'"]+(?=\s)/g) ?? []
  for (const raw of candidates) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === 'https:') return parsed.href
    } catch {
      /* ignore malformed URL fragment */
    }
  }
  return undefined
}

function extractDeviceCode(output: string): string | undefined {
  const clean = stripAnsi(output)
  // OpenAI device codes follow XXXX-XXXXX (uppercase letters/digits with a hyphen).
  const match = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(clean)
  return match?.[1]
}

/** Verify a CLI profile is signed in before starting an ACP session when supported by the runtime. */
async function assertRuntimeAuthReady(runtime: AcpRuntimeConfig): Promise<void> {
  const runtimeId = runtimeIdOf(runtime)
  if (!runtime.loginCommand) return
  if (runtimeId === 'claude-acp') {
    try {
      const { stdout } = await execFileAsync(runtime.loginCommand, ['auth', 'status', '--json'], {
        env: childEnv(runtime),
        timeout: 10_000,
        maxBuffer: 64_000,
      })
      const parsed = JSON.parse(stdout) as { loggedIn?: boolean }
      if (!parsed.loggedIn) throw new Error('Claude Code is not signed in.')
    } catch {
      throw new Error('Claude Code is not signed in.')
    }
  } else if (runtimeId === 'codex-acp') {
    try {
      await execFileAsync(runtime.loginCommand, ['login', 'status'], {
        env: childEnv(runtime),
        timeout: 10_000,
        maxBuffer: 64_000,
      })
    } catch {
      throw new Error('Codex is not signed in.')
    }
  }
}

/** Headless browser sign-in for Mistral Vibe using its native ACP `browser-auth-delegated` flow. */
async function startVibeBrowserLogin(
  runtime: AcpRuntimeConfig,
  options?: { startTimeoutMs?: number; sessionTimeoutMs?: number },
): Promise<AcpLoginSession> {
  const label = ACP_RUNTIME_LABELS['mistral-acp']
  const directory = await mkdtemp(join(tmpdir(), 'doop-mistral-acp-login-'))
  const controller = new AbortController()
  let settled = false
  let done = false
  let failedError: Error | undefined

  const cleanup = () => {
    if (settled) return
    settled = true
    clearTimeout(sessionTimer)
    controller.abort()
    void rm(directory, { recursive: true, force: true }).catch(() => {})
  }

  const sessionTimer = setTimeout(cleanup, options?.sessionTimeoutMs ?? 5 * 60_000)
  sessionTimer.unref()

  let resolveUrl!: (url: string) => void
  let rejectUrl!: (error: Error) => void
  const urlReady = new Promise<string>((resolve, reject) => {
    resolveUrl = resolve
    rejectUrl = reject
  })

  const startTimer = setTimeout(() => {
    rejectUrl(new Error(`${label} login did not produce a sign-in link in time.`))
    cleanup()
  }, options?.startTimeoutMs ?? 20_000)
  startTimer.unref()

  const runPromise = withAcpProcess(
    {
      ...processOptions(runtime, directory),
      clientCapabilities: { _meta: { 'browser-auth-delegated': true } },
      signal: controller.signal,
      timeoutMs: options?.sessionTimeoutMs ?? 5 * 60_000,
    },
    async ({ agent }) => {
      const startRes = (await agent.request(methods.agent.authenticate, {
        methodId: 'browser-auth-delegated',
        _meta: { action: 'start' },
      })) as {
        _meta?: { 'browser-auth-delegated'?: { attemptId?: string; signInUrl?: string } }
      }
      const meta = startRes?._meta?.['browser-auth-delegated']
      const attemptId = meta?.attemptId
      const signInUrl = meta?.signInUrl
      if (!attemptId || !signInUrl || !signInUrl.startsWith('https://')) {
        throw new Error(`${label} did not provide a browser sign-in link.`)
      }
      clearTimeout(startTimer)
      resolveUrl(signInUrl)
      await agent.request(methods.agent.authenticate, {
        methodId: 'browser-auth-delegated',
        _meta: { action: 'complete', attemptId },
      })
      done = true
    },
  ).catch((error) => {
    clearTimeout(startTimer)
    const err = error instanceof Error ? error : new Error(`${label} login failed.`)
    failedError = err
    rejectUrl(err)
  })
  // Prevent unhandled rejection if caller cancels or times out before polling.
  void runPromise.finally(cleanup)

  const authUrl = await urlReady

  return {
    mode: 'browser',
    authUrl,
    cancel: cleanup,
    complete: async () => {
      if (done) return 'done'
      if (failedError) throw new Error(`${label} browser sign-in failed or expired.`)
      await Promise.race([runPromise, delay(250)])
      if (done) return 'done'
      if (failedError || settled) throw new Error(`${label} browser sign-in failed or expired.`)
      return 'pending'
    },
  }
}

/** Run headless interactive login for any supported ACP runtime. */
export async function startAcpLogin(
  runtime: AcpRuntimeConfig,
  options?: { startTimeoutMs?: number; sessionTimeoutMs?: number; completeTimeoutMs?: number },
): Promise<AcpLoginSession> {
  const runtimeId = runtimeIdOf(runtime)
  if (runtimeId === 'mistral-acp') return startVibeBrowserLogin(runtime, options)

  const label = ACP_RUNTIME_LABELS[runtimeId]
  const isDeviceFlow = runtimeId === 'codex-acp'
  const directory = await mkdtemp(join(tmpdir(), `doop-${runtimeId}-login-`))
  const command =
    runtime.loginCommand ??
    (runtimeId === 'claude-acp' ? 'claude' : runtimeId === 'codex-acp' ? 'codex' : runtime.command)
  const args =
    runtime.loginArgs ??
    (runtimeId === 'claude-acp'
      ? ['auth', 'login', '--claudeai']
      : runtimeId === 'codex-acp'
        ? ['login', '--device-auth']
        : [...(runtime.args ?? []), 'acp', '--login'])
  const child = spawn(command, args, {
    cwd: directory,
    env: childEnv(runtime),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  child.stdin.on('error', () => {})

  let settled = false
  let exitCode: number | null | undefined
  let spawnError = false
  let exitResolve!: () => void
  const exited = new Promise<void>((resolve) => {
    exitResolve = resolve
  })
  child.once('error', () => {
    spawnError = true
    exitResolve()
  })
  child.once('exit', (code) => {
    exitCode = code
    exitResolve()
  })

  const cleanup = async () => {
    if (settled) return
    settled = true
    clearTimeout(sessionTimer)
    child.stdin.destroy()
    killGroup(child, 'SIGTERM')
    await Promise.race([exited, delay(250)])
    killGroup(child, 'SIGKILL')
    await Promise.race([exited, delay(1000)])
    child.stdout.destroy()
    child.stderr.destroy()
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }

  const sessionTimer = setTimeout(
    () => {
      void cleanup()
    },
    options?.sessionTimeoutMs ?? 5 * 60_000,
  )
  sessionTimer.unref()

  const { authUrl, userCode } = await new Promise<{ authUrl: string; userCode?: string }>((resolve, reject) => {
    let buffer = ''
    let resolved = false
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true
        void cleanup()
        reject(new Error(`${label} login did not produce a sign-in link in time.`))
      }
    }, options?.startTimeoutMs ?? 15_000)
    timer.unref()
    const finish = (err?: Error, value?: { authUrl: string; userCode?: string }) => {
      if (resolved) return
      resolved = true
      clearTimeout(timer)
      if (err) {
        void cleanup()
        reject(err)
      } else {
        resolve(value!)
      }
    }
    const onChunk = (chunk: Buffer) => {
      if (buffer.length > 64_000) {
        finish(new Error(`${label} login output limit exceeded.`))
        return
      }
      buffer += chunk.toString('utf8')
      const foundUrl = extractAuthUrl(buffer)
      if (!foundUrl) return
      if (isDeviceFlow) {
        const foundCode = extractDeviceCode(buffer)
        if (foundCode) finish(undefined, { authUrl: foundUrl, userCode: foundCode })
      } else {
        finish(undefined, { authUrl: foundUrl })
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    void exited.then(() => {
      finish(new Error(spawnError ? `${label} CLI could not start.` : `${label} login exited before producing a link.`))
    })
  })

  child.stdout.resume()
  child.stderr.resume()

  if (isDeviceFlow) {
    return {
      mode: 'browser',
      authUrl,
      ...(userCode ? { userCode } : {}),
      cancel: () => {
        void cleanup()
      },
      complete: async () => {
        if (exitCode === 0) {
          await cleanup()
          return 'done'
        }
        if (spawnError || (exitCode !== undefined && exitCode !== 0) || settled) {
          await cleanup()
          throw new Error(`${label} device sign-in expired or failed. Start sign-in again.`)
        }
        await Promise.race([exited, delay(250)])
        if (exitCode === 0) {
          await cleanup()
          return 'done'
        }
        if (spawnError || (exitCode !== undefined && exitCode !== 0) || settled) {
          await cleanup()
          throw new Error(`${label} device sign-in expired or failed. Start sign-in again.`)
        }
        return 'pending'
      },
    }
  }

  return {
    mode: 'code',
    authUrl,
    cancel: () => {
      void cleanup()
    },
    complete: async (rawCode?: string) => {
      const code = (rawCode ?? '').trim()
      if (!code || code.length > 4096 || /[\r\n\0]/.test(code)) {
        throw new Error('Paste the authorization code or redirect URL.')
      }
      if (settled || exitCode !== undefined || spawnError) {
        throw new Error('Sign-in session expired. Start sign-in again.')
      }
      try {
        child.stdin.write(`${code}\n`)
        child.stdin.end()
        const finished = await Promise.race([
          exited.then(() => true),
          delay(options?.completeTimeoutMs ?? 30_000).then(() => false),
        ])
        if (!finished) throw new Error(`${label} login timed out waiting for confirmation.`)
        if (spawnError || exitCode !== 0) throw new Error(`${label} rejected that authorization code.`)
        return 'done'
      } finally {
        await cleanup()
      }
    },
  }
}

class AcpRunError extends Error {
  readonly userMessage: string
  constructor(message: string, userMessage: string) {
    super(message)
    this.userMessage = userMessage
  }
}

function checkRuntime(
  runtimeId: AcpRuntimeId,
  initialized: Parameters<Parameters<typeof withAcpProcess>[1]>[0]['initialized'],
) {
  const label = ACP_RUNTIME_LABELS[runtimeId]
  if (
    !initialized.agentCapabilities?.mcpCapabilities?.http ||
    !initialized.agentCapabilities.promptCapabilities?.image
  ) {
    throw new AcpRunError(
      `Unsupported ${label} runtime.`,
      `The ${label} worker runtime is unsupported. Ask your operator to check its CLI version.`,
    )
  }
  if (runtimeId === 'antigravity') {
    if (initialized.agentInfo?.version !== ANTIGRAVITY_CLI_VERSION) {
      throw new AcpRunError(
        'Unsupported Antigravity runtime.',
        'The Antigravity worker runtime is unsupported. Ask your operator to check its CLI version.',
      )
    }
    const meta = initialized.agentCapabilities._meta?.antigravity
    if (
      !meta ||
      typeof meta !== 'object' ||
      !('systemPrompt' in meta) ||
      !meta.systemPrompt ||
      typeof meta.systemPrompt !== 'object' ||
      !('append' in meta.systemPrompt) ||
      meta.systemPrompt.append !== true
    ) {
      throw new AcpRunError(
        'Antigravity does not support Doop system instructions.',
        'The Antigravity worker does not support Doop system instructions. Ask your operator to check its CLI version.',
      )
    }
  }
}

function sessionExtras(runtimeId: AcpRuntimeId, job?: AcpJob): Record<string, unknown> {
  if (runtimeId === 'claude-acp') {
    return {
      _meta: {
        ...(job ? { systemPrompt: job.system } : {}),
        claudeCode: {
          options: {
            tools: [],
            settingSources: [],
            allowDangerouslySkipPermissions: false,
            ...(job
              ? {
                  allowedTools: job.toolNames.map((name) => `mcp__doop__${name}`),
                  maxTurns: job.maxTurns,
                }
              : {}),
          },
        },
      },
    }
  }
  if (runtimeId === 'codex-acp') {
    return job ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: job.system }] } } : {}
  }
  if (runtimeId === 'antigravity') {
    return job ? { _meta: { antigravity: { systemPrompt: { append: job.system } } } } : {}
  }
  return {}
}

/** A session probe proves more than process liveness, but only a prompt can prove usable quota. */
export async function discoverAcp(runtime: AcpRuntimeConfig, signal: AbortSignal): Promise<AcpCatalog> {
  const runtimeId = runtimeIdOf(runtime)
  await ensureBaselineProfileConfig(runtime)
  await assertRuntimeAuthReady(runtime)
  const vibeCatalogCache =
    runtimeId === 'mistral-acp' && runtime.env.HOME
      ? join(runtime.env.HOME, '.vibe', 'model_catalog_cache.json')
      : undefined
  const hadVibeCatalog = vibeCatalogCache
    ? await access(vibeCatalogCache).then(
        () => true,
        () => false,
      )
    : true
  return inWorkspace(runtimeId, (directory) =>
    withAcpProcess(
      { ...processOptions(runtime, directory), timeoutMs: 30_000, signal },
      async ({ agent, initialized, setSessionId }) => {
        checkRuntime(runtimeId, initialized)
        let session = await agent.request(methods.agent.session.new, {
          cwd: directory,
          mcpServers: [],
          ...sessionExtras(runtimeId),
        })
        setSessionId(session.sessionId)
        // Mistral Vibe fetches its remote model catalog (GLM, DeepSeek, etc.) asynchronously
        // on the first session after sign-in. Wait briefly for the cache file to land and
        // open a second session so discovery returns the full model lineup immediately.
        if (vibeCatalogCache && !hadVibeCatalog) {
          const deadline = Date.now() + 8_000
          let landed = false
          while (!signal.aborted && Date.now() < deadline) {
            if (
              await access(vibeCatalogCache).then(
                () => true,
                () => false,
              )
            ) {
              landed = true
              break
            }
            await delay(150)
          }
          if (landed && !signal.aborted) {
            session = await agent.request(methods.agent.session.new, {
              cwd: directory,
              mcpServers: [],
              ...sessionExtras(runtimeId),
            })
            setSessionId(session.sessionId)
          }
        }
        const catalog = acpCatalog(session.configOptions ?? [])
        if (!catalog.models.length) throw new Error(`${ACP_RUNTIME_LABELS[runtimeId]} did not advertise models.`)
        return catalog
      },
    ),
  )
}

/** One fresh session per sweep. No prompt replay and no general-purpose permission approvals. */
export async function runAcp(
  job: AcpJob,
  origin: string,
  signal: AbortSignal,
  emit: (event: AcpEvent) => void,
  runtime: AcpRuntimeConfig,
): Promise<void> {
  const runtimeId = runtimeIdOf(runtime)
  const label = ACP_RUNTIME_LABELS[runtimeId]
  await inWorkspace(runtimeId, async (directory) => {
    const projection = createAcpProjection(job.id, [job.token, directory], emit, job.toolNames)
    const controller = new AbortController()
    let permissionDenied = false
    let permissionSession: string | undefined
    try {
      await ensureBaselineProfileConfig(runtime)
      await assertRuntimeAuthReady(runtime)
      await withAcpProcess(
        {
          ...processOptions(runtime, directory),
          signal: AbortSignal.any([signal, controller.signal]),
          onUpdate: ({ update }) => {
            try {
              projection.update(update)
            } catch {
              controller.abort()
            }
          },
          onPermission: (request) => {
            const allowed =
              runtime.permissionPolicy === 'doop-mcp' &&
              permissionSession &&
              doopPermission(request, permissionSession, job.toolNames, runtimeId)
            if (allowed && !signal.aborted && !controller.signal.aborted) return allowed
            permissionDenied = true
            controller.abort()
            return { outcome: { outcome: 'cancelled' } }
          },
        },
        async ({ agent, initialized, setSessionId }) => {
          checkRuntime(runtimeId, initialized)
          const session = await agent.request(methods.agent.session.new, {
            cwd: directory,
            mcpServers: [
              {
                type: 'http',
                name: 'doop',
                url: `${httpOrigin(origin)}/acp/mcp/${job.id}`,
                headers: [{ name: 'Authorization', value: `Bearer ${job.token}` }],
              },
            ],
            ...sessionExtras(runtimeId, job),
          })
          setSessionId(session.sessionId)
          permissionSession = session.sessionId
          let options: SessionConfigOption[] = session.configOptions ?? []
          for (const [category, wanted] of [
            ['model', job.model],
            ['thought_level', job.effort],
          ] as const) {
            if (!wanted) continue
            const option = options.find((option) => option.category === category && option.type === 'select')
            if (!option || !configChoices(option).some(({ value }) => value === wanted))
              throw new AcpRunError(
                `${label} selection is unavailable.`,
                `The selected ${label} model or thinking level is unavailable. Refresh the connection and pick an available option.`,
              )
            const response = await agent.request(methods.agent.session.setConfigOption, {
              sessionId: session.sessionId,
              configId: option.id,
              value: wanted,
            })
            options = response.configOptions
          }
          projection.catalog(acpCatalog(options))
          const promptText =
            runtimeId === 'mistral-acp'
              ? `<doop_instructions>\n${job.system}\n</doop_instructions>\n\n${job.prompt}`
              : job.prompt
          const result = await agent.request(methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: promptText }],
          })
          if (result.stopReason !== 'end_turn') throw new Error(`${label} did not complete the turn.`)
        },
      )
      if (signal.aborted || controller.signal.aborted) throw new Error(`${label} run cancelled.`)
      projection.finish({ success: true, text: projection.text() })
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'unknown'
      const safeDetail = error instanceof AcpRunError ? error.message : reason
      console.error(`[acp-agent] run failed runtime=${runtimeId} runId=${job.id} reason=${safeDetail}`)
      projection.finish({
        success: false,
        fromDoop: true,
        text: permissionDenied
          ? `${label} requested an operation outside the supported Doop tools. The run was stopped.`
          : signal.aborted
            ? `${label} run cancelled. Earlier canvas edits remain.`
            : error instanceof AcpRunError
              ? error.userMessage
              : `${label} could not complete this run. Check the connection, selected model, sign-in and quota before retrying. Earlier canvas edits may remain.`,
      })
    }
  })
}
