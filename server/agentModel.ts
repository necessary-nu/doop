import { env } from './env.ts'
import { DESCRIBER_ANTHROPIC_MODEL, DESCRIBER_MISTRAL_MODEL, DESCRIBER_MODELS } from '../shared/modelMenu.ts'
import { localProviderOn, readConnections, usableAccount, type Connections } from './agentDefaults.ts'
import { NO_CLI_AGENTS } from './cliAgentPreferences.ts'
import { geminiCloudRuns, geminiCloudWorkerFor } from './geminiCloudRuns.ts'
import { localAgentRuns, type LocalHarnessRequest } from './localAgentRuns.ts'
import {
  CLI_AGENT_NAMES,
  CLI_DEFAULT_MODEL,
  cliAgentOf,
  isClaudeEffort,
  isClaudeModel,
  localAgentKindOf,
  type CliAgentProvider,
  type LocalAgentResult,
} from '../shared/localAgent.ts'
import type { RunnerPick } from '../shared/agentRunner.ts'
import Anthropic from '@anthropic-ai/sdk'
import {
  withFreshToken,
  accountModelFor,
  accountVisionFor,
  accountWithPick,
  customModelFor,
  lechatEffortFor,
  lechatMenu,
  lechatModelFor,
} from './modelAccounts.ts'
import type { AccountKind, BuiltinAccountKind, ModelAccount } from './modelAccounts.ts'
import { customProviderFetch } from './customProviderFetch.ts'
import { isCustomProviderKind, type CustomModel, type CustomProviderConfig } from '../shared/customProvider.ts'
import {
  ModelAuthError,
  ModelConfigurationError,
  ModelUnavailableError,
  effortFor,
  runAzureTurn,
  runOpenAiTurn,
} from './openaiAgent.ts'
import type { StopReason, TurnBlock } from './openaiAgent.ts'
import {
  IMAGE_OMITTED_NOTE,
  deepseekConfig,
  geminiConfig,
  kimiCodeConfig,
  kimiConfig,
  lechatConfig,
  mistralConfig,
  openrouterConfig,
  runChatCompletionsTurn,
  type ChatCompletionsConfig,
} from './chatCompletionsAgent.ts'
import { ACP_INSTANCE_OWNER, acpHostFor } from './acpHost.ts'
import {
  acpAuthorized,
  clampInstanceAcpPick,
  getAcpConnection,
  listAcpConnectionsForOwner,
  resolveInstanceAcpDefault,
} from './acpConnections.ts'
import { acpRuns } from './acpRuns.ts'
import { ACP_RUNTIME_LABELS, isAcpRuntime, type AcpRuntimeId } from '../shared/acp.ts'

/* the server tier's Mistral run is the same Chat Completions transport the
   mistral-key account uses, on the server's own key */

/**
 * Which model runs a Doop Agent turn, and on whose bill.
 *
 * Two layers, resolved in this order:
 *
 *  - a user's own model account (their ChatGPT subscription or an OpenAI API
 *    key) — the moment one is connected, that user's runs move onto it and
 *    the free-task meter stops applying to them;
 *  - the server tier, which pays for the free tasks every account starts
 *    with. DOOP_AGENT_PROVIDER picks what it runs on: 'anthropic' (the
 *    default, on ANTHROPIC_API_KEY), 'azure' (the AZURE_OPENAI_* vars, GPT on
 *    Azure) or 'mistral' (MISTRAL_API_KEY on La Plateforme).
 *
 * A run bills exactly ONE person: the requester behind the work it claims. The
 * queue is worked one requester at a time rather than sweeping several people's
 * cards into a single call, so nobody's subscription ever pays for someone
 * else's request.
 */

export type ServerProvider = 'anthropic' | 'azure' | 'mistral'
type Provider = ServerProvider | AccountKind | 'claude-local' | CliAgentProvider | 'gemini-cloud' | AcpRuntimeId

export interface AgentTurnRequest {
  /** ordered system blocks; `cache` marks an Anthropic cache breakpoint */
  system: { text: string; cache?: boolean }[]
  tools: Anthropic.Tool[]
  messages: Anthropic.MessageParam[]
  maxTokens: number
  /** aborts the turn mid-generation: the run's work was stopped */
  signal?: AbortSignal
}

export interface AgentTurnResult {
  content: TurnBlock[]
  stop_reason: StopReason
}

export interface AgentModel {
  provider: Provider
  /** for logs and the canvas status line, e.g. "ChatGPT (gpt-5)" */
  label: string
  /** the user whose account pays, when it isn't the server's key */
  userId?: string
  /** false = the model cannot see images and the run degrades to no visual
   *  review; absent means true (every pre-roster provider has vision) */
  vision?: boolean
  runHarness?: (req: LocalHarnessRequest) => Promise<LocalAgentResult>
  run(req: AgentTurnRequest): Promise<AgentTurnResult>
}

export { ModelAuthError, ModelConfigurationError, ModelUnavailableError }

/* ---------------------------------------------------------------- */
/* the server tier: pays for everyone's free tasks                  */
/* ---------------------------------------------------------------- */

const ANTHROPIC_MODEL = env.DOOP_AGENT_MODEL

let anthropic: Anthropic | null = null

function anthropicTier(model: string = ANTHROPIC_MODEL): AgentModel | null {
  if (!env.ANTHROPIC_API_KEY) {
    warnOnce(
      '[doop-agent] ANTHROPIC_API_KEY not set — the free Doop Agent tier is off. Users who connect a model account of their own still get the agent; everyone else sees queued cards and @mentions go unpicked. See README → "The Doop Agent".',
    )
    return null
  }
  if (!anthropic) anthropic = new Anthropic()
  const client = anthropic
  return {
    provider: 'anthropic',
    label: `Doop (${model})`,
    run: (req) => runAnthropicTurn(client, model, req),
  }
}

/**
 * One Anthropic turn, streamed and collected into a message.
 *
 * Streaming is not for show here: it is what lets a turn run long. The SDK
 * refuses a non-streaming request whose max_tokens implies more than ten
 * minutes of generation ("Streaming is required for operations that may take
 * longer than 10 minutes"), and GitHub recon asks for 32k tokens per turn. A
 * bigger client timeout would silence that check but leave a silent HTTP
 * connection open for the whole generation, which proxies drop. Over SSE the
 * SDK's timeout only guards the wait for headers; the response itself stays
 * alive on the API's ping events until the message is complete.
 */
export async function runAnthropicTurn(
  client: Anthropic,
  model: string,
  req: AgentTurnRequest,
): Promise<AgentTurnResult> {
  const res = await client.messages
    .stream(
      {
        model,
        max_tokens: req.maxTokens,
        system: req.system.map((block) => ({
          type: 'text' as const,
          text: block.text,
          ...(block.cache ? { cache_control: { type: 'ephemeral' as const } } : {}),
        })),
        tools: req.tools,
        messages: req.messages,
      },
      { signal: req.signal },
    )
    .finalMessage()
  const stop: StopReason =
    res.stop_reason === 'refusal'
      ? 'refusal'
      : res.stop_reason === 'max_tokens'
        ? 'max_tokens'
        : res.stop_reason === 'tool_use'
          ? 'tool_use'
          : 'end_turn'
  return { content: res.content as TurnBlock[], stop_reason: stop }
}

function azureTier(): AgentModel | null {
  const endpoint = env.AZURE_OPENAI_ENDPOINT
  const deployment = env.AZURE_OPENAI_DEPLOYMENT
  const apiKey = env.AZURE_OPENAI_API_KEY
  if (!endpoint || !deployment || !apiKey) {
    warnOnce(
      '[doop-agent] DOOP_AGENT_PROVIDER=azure needs AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_DEPLOYMENT and AZURE_OPENAI_API_KEY — the free Doop Agent tier is off until all three are set.',
    )
    return null
  }
  const config = { endpoint, deployment, apiKey }
  return {
    provider: 'azure',
    label: `Doop (${deployment})`,
    async run(req) {
      try {
        return await runAzureTurn(config, {
          system: joinSystem(req),
          tools: req.tools,
          messages: req.messages,
          maxTokens: req.maxTokens,
          signal: req.signal,
        })
      } catch (err) {
        /* these are the SERVER's credentials — "reconnect your account" would
           send users chasing a connection they don't have */
        if (err instanceof ModelAuthError) {
          throw new Error(
            'Azure OpenAI rejected this server’s credentials — check AZURE_OPENAI_API_KEY and AZURE_OPENAI_DEPLOYMENT',
            { cause: err },
          )
        }
        throw err
      }
    },
  }
}

/**
 * The Mistral free tier: a La Plateforme key on MISTRAL_API_KEY, running
 * DOOP_AGENT_MISTRAL_MODEL over the Chat Completions transport (Mistral's API
 * speaks it natively). The URL stays a server constant — a configurable one
 * would be an SSRF target, same reason the Azure endpoint is fixed-shape.
 */
function mistralTier(model: string = env.DOOP_AGENT_MISTRAL_MODEL): AgentModel | null {
  if (!env.MISTRAL_API_KEY) {
    warnOnce(
      '[doop-agent] DOOP_AGENT_PROVIDER=mistral needs MISTRAL_API_KEY — the free Doop Agent tier is off. Users who connect a model account of their own still get the agent. See README → "The Doop Agent".',
    )
    return null
  }
  const apiKey = env.MISTRAL_API_KEY
  return {
    provider: 'mistral',
    label: `Doop (${model})`,
    vision: true,
    async run(req) {
      try {
        return await runChatCompletionsTurn(mistralConfig(apiKey, model, true), {
          system: joinSystem(req),
          tools: req.tools,
          messages: req.messages,
          maxTokens: req.maxTokens,
          signal: req.signal,
        })
      } catch (err) {
        /* these are the SERVER's credentials — "reconnect your account" would
           send users chasing a connection they don't have */
        if (err instanceof ModelAuthError) {
          throw new Error('Mistral rejected this server’s credentials — check MISTRAL_API_KEY', { cause: err })
        }
        throw err
      }
    },
  }
}

const serverTiers: Record<ServerProvider, () => AgentModel | null> = {
  anthropic: anthropicTier,
  azure: azureTier,
  mistral: mistralTier,
}

/* an unknown DOOP_AGENT_PROVIDER fails at boot (server/env.ts) */
function serverProvider(): ServerProvider {
  return env.DOOP_AGENT_PROVIDER
}

/** What the boot banner reports: which provider the free tier would run on,
 *  and whether it actually can. */
export function serverTierInfo(): { provider: ServerProvider; ready: boolean } {
  const provider = serverProvider()
  return { provider, ready: serverTiers[provider]() !== null }
}

const warnedAbout = new Set<string>()
function warnOnce(message: string) {
  if (warnedAbout.has(message)) return
  warnedAbout.add(message)
  console.log(message)
}

/* ---------------------------------------------------------------- */
/* a user's own account                                             */
/* ---------------------------------------------------------------- */

const BYO_LABELS: Record<BuiltinAccountKind, string> = {
  chatgpt: 'ChatGPT',
  'openai-key': 'OpenAI',
  'anthropic-key': 'Claude API',
  'openrouter-key': 'OpenRouter',
  'gemini-key': 'Gemini',
  'deepseek-key': 'DeepSeek',
  'kimi-key': 'Kimi',
  'kimi-code': 'Kimi Code',
  'mistral-key': 'Mistral',
  'mistral-sub': 'Le Chat',
}

/* the account kinds that run on the Chat Completions transport */
const CHAT_COMPLETIONS_CONFIGS: Partial<
  Record<BuiltinAccountKind, (apiKey: string, model: string, vision: boolean) => ChatCompletionsConfig>
> = {
  'openrouter-key': openrouterConfig,
  'gemini-key': geminiConfig,
  'deepseek-key': deepseekConfig,
  'kimi-key': kimiConfig,
  'kimi-code': kimiCodeConfig,
  'mistral-key': mistralConfig,
}

/* the OpenAI-shaped transports take one system string; cache breakpoints are
   an Anthropic concept and simply flatten away */
function joinSystem(req: AgentTurnRequest): string {
  return req.system.map((block) => block.text).join('\n\n')
}

/* ---------------------------------------------------------------- */
/* a custom provider: an endpoint its person named                  */
/* ---------------------------------------------------------------- */

/** Where a custom provider's turns go and with what credentials. */
export interface CustomTarget {
  config: CustomProviderConfig
  apiKey?: string
  headers?: Record<string, string>
}

/** The Messages API version a custom Anthropic-compatible endpoint is spoken
 *  to in, whatever version the SDK has moved on to for Anthropic's own API. */
export const CUSTOM_ANTHROPIC_VERSION = '2023-06-01'

/**
 * One turn on a custom provider's model, over the API type its person
 * picked. Every request goes through customProviderFetch (public addresses
 * only, DNS pinned, no redirects), and the output budget is held to what the
 * model was said to allow.
 */
export function customTurn(target: CustomTarget, model: CustomModel): AgentModel['run'] {
  const { config, apiKey, headers = {} } = target
  const budget = (req: AgentTurnRequest) => Math.min(req.maxTokens, model.maxOutputTokens ?? req.maxTokens)
  if (config.apiType === 'anthropic') {
    const client = new Anthropic({
      apiKey: apiKey || null,
      baseURL: config.baseUrl,
      fetch: customProviderFetch,
      /* What compatible endpoints are built against, and what discoverCustomModels
         sends them: the key as X-Api-Key under API version 2023-06-01. The SDK
         would send it as Authorization: Bearer under its own, newer version. With
         no key the header is omitted explicitly, or the SDK refuses to send
         anything; omitting Authorization also keeps a credential from this
         server's environment away from someone else's endpoint. */
      defaultHeaders: {
        'anthropic-version': CUSTOM_ANTHROPIC_VERSION,
        Authorization: null,
        ...(apiKey ? { 'X-Api-Key': apiKey } : {}),
        ...headers,
        ...(apiKey ? {} : { 'X-Api-Key': null }),
      },
    })
    return async (req) => {
      try {
        return await runAnthropicTurn(client, model.id, {
          ...req,
          messages: model.vision ? req.messages : withoutImages(req.messages),
          maxTokens: budget(req),
        })
      } catch (error) {
        if (error instanceof Anthropic.APIError && (error.status === 401 || error.status === 403)) {
          throw new ModelAuthError(`${config.name} rejected the API key. Update it in Settings.`)
        }
        throw error
      }
    }
  }
  const chat: ChatCompletionsConfig = {
    url: `${config.baseUrl}/chat/completions`,
    headers: { ...headers, ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    model: model.id,
    label: config.name,
    vision: model.vision,
    ...(config.echoReasoning ? { echoReasoning: true } : {}),
    ...(config.tokenParam ? { tokenParam: config.tokenParam } : {}),
    fetch: customProviderFetch,
  }
  return (req) =>
    runChatCompletionsTurn(chat, {
      system: joinSystem(req),
      tools: req.tools,
      messages: req.messages,
      maxTokens: budget(req),
      signal: req.signal,
    })
}

/**
 * The conversation with every image, top-level or inside a tool result,
 * swapped for the text note the Chat Completions transport uses: a model said
 * not to see images must not be sent any, whichever tool produced them.
 */
export function withoutImages(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const note = { type: 'text' as const, text: IMAGE_OMITTED_NOTE }
  return messages.map((message) => {
    /* a mid-conversation system message is text only: nothing to swap */
    if (message.role === 'system' || typeof message.content === 'string') return message
    return {
      ...message,
      content: message.content.map((block) => {
        if (block.type === 'image') return note
        if (block.type === 'tool_result' && Array.isArray(block.content)) {
          return { ...block, content: block.content.map((part) => (part.type === 'image' ? note : part)) }
        }
        return block
      }),
    }
  })
}

function customModel(account: ModelAccount): AgentModel {
  const config = account.custom
  const model = customModelFor(account)
  if (!config || !model) throw new ModelConfigurationError('Add a model to this custom provider in Settings.')
  return {
    provider: account.kind,
    label: `${config.name} (${model.id})`,
    userId: account.userId,
    vision: model.vision,
    run: customTurn(
      {
        config,
        ...(account.apiKey ? { apiKey: account.apiKey } : {}),
        ...(account.headers ? { headers: account.headers } : {}),
      },
      model,
    ),
  }
}

function byoModel(account: ModelAccount): AgentModel {
  const kind = account.kind
  if (isCustomProviderKind(kind)) return customModel(account)
  if (kind === 'anthropic-key') {
    if (!account.apiKey) throw new ModelAuthError('Reconnect your Claude API key in Settings.')
    const client = new Anthropic({ apiKey: account.apiKey })
    const model = accountModelFor(account)
    return {
      provider: account.kind,
      label: `Claude API (${model})`,
      userId: account.userId,
      async run(req) {
        try {
          return await runAnthropicTurn(client, model, req)
        } catch (error) {
          if (
            error instanceof Anthropic.APIError &&
            (error.status === 400 || error.status === 404) &&
            /anthropic-workspace-id|workspace/i.test(error.message)
          ) {
            throw new ModelConfigurationError(
              'Create an Anthropic API key scoped to one workspace, then use Rotate key in Settings → Claude API key and retry.',
            )
          }
          if (error instanceof Anthropic.APIError && (error.status === 401 || error.status === 403)) {
            throw new ModelAuthError('Anthropic rejected your API key. Reconnect it in Settings.')
          }
          throw error
        }
      },
    }
  }
  if (kind === 'mistral-sub') {
    /* a Le Chat subscription: the refreshed id token is the bearer and the
       tenant headers come from the sign-in */
    const model = accountModelFor(account)
    const option = lechatModelFor(account)
    const effort = lechatEffortFor(account)
    return {
      provider: account.kind,
      label: `Le Chat (${model}${effort ? `, ${effort} effort` : ''})`,
      userId: account.userId,
      vision: option?.vision ?? false,
      async run(req) {
        const live = await withFreshToken(account)
        /* Fail after the resident claims the task, where provider errors can
           be surfaced on its card instead of aborting the queue sweep. */
        if (!option)
          throw new ModelUnavailableError(`Le Chat model ${model} is unavailable. Refresh the model list and retry.`)
        if (!live.accessToken || !live.accountId || !live.plan) {
          throw new ModelAuthError('Reconnect your Le Chat subscription in Settings.')
        }
        return runChatCompletionsTurn(
          lechatConfig(live.accessToken, live.accountId, live.plan, model, option.vision, effort),
          {
            system: joinSystem(req),
            tools: req.tools,
            messages: req.messages,
            maxTokens: req.maxTokens,
            signal: req.signal,
          },
        )
      },
    }
  }
  const chatCompletionsConfig = CHAT_COMPLETIONS_CONFIGS[kind]
  if (chatCompletionsConfig) {
    if (!account.apiKey) throw new ModelAuthError(`Reconnect your ${BYO_LABELS[kind]} key in Settings.`)
    const model = accountModelFor(account)
    const vision = accountVisionFor(account)
    const config = chatCompletionsConfig(account.apiKey, model, vision)
    return {
      provider: account.kind,
      label: `${BYO_LABELS[kind]} (${model})`,
      userId: account.userId,
      vision,
      run: (req) =>
        runChatCompletionsTurn(config, {
          system: joinSystem(req),
          tools: req.tools,
          messages: req.messages,
          maxTokens: req.maxTokens,
          signal: req.signal,
        }),
    }
  }
  return {
    provider: account.kind,
    label: `${BYO_LABELS[kind]} (${accountModelFor(account)}, ${effortFor(account)} effort)`,
    userId: account.userId,
    async run(req) {
      /* refreshed per turn, not per run: a long design run outlives an
         hour-long access token */
      const live = await withFreshToken(account)
      return runOpenAiTurn(live, {
        system: joinSystem(req),
        tools: req.tools,
        messages: req.messages,
        maxTokens: req.maxTokens,
        signal: req.signal,
      })
    },
  }
}

/**
 * Pick the model for one run, billed to exactly one person: `payerId` is the
 * human whose work the run is about to claim. Returns null when nothing can
 * run it — they have no account of their own and the server tier is off.
 *
 * A connected account wins outright: someone who has just linked their own
 * subscription expects the very next task to run on it, and the free tier is a
 * trial to get them here, not a balance to spend down first. It also means
 * connecting stops costing us anything from that moment on.
 *
 * `pick` is what the card asked for (the composer's choice): one of the
 * person's connections — the Claude Plan or a CLI agent on their desktop, or
 * one of their model accounts — and the model and effort on it. Work without a pick (a
 * comment, an automation), or with one naming a connection that is gone or
 * switched off, runs on their default (agentDefaults.ts).
 */
export async function pickModel(payerId?: string, pick?: RunnerPick): Promise<AgentModel | null> {
  if (!payerId) return serverTiers[serverProvider()]()
  const worker = geminiCloudWorkerFor(payerId)
  if (worker) {
    return {
      provider: 'gemini-cloud',
      label: 'Gemini CLI (cloud pilot)',
      userId: payerId,
      runHarness: (req) => geminiCloudRuns.start(payerId, worker, req),
      run: () =>
        Promise.reject(
          new Error('Gemini cloud pilot supports canvas tasks only. Repository imports require a server provider.'),
        ),
    }
  }
  const connections = await readConnections(payerId).catch((err): Connections => {
    console.error('[doop-agent] could not read the connected model accounts', err)
    return { plan: { enabled: false, model: 'default' }, accounts: [], acp: [], default: undefined }
  })
  const pickedPersonal =
    pick &&
    (localAgentKindOf(pick.provider)
      ? localProviderOn(connections, pick.provider)
      : isAcpRuntime(pick.provider)
        ? connections.acp.includes(pick.provider)
        : usableAccount(connections, pick.provider))
  // An explicit composer pick for an enabled instance-wide ACP runtime (when the user
  // has no personal connection for that runtime) runs on the instance tier under admin policy.
  if (pick && !pickedPersonal && isAcpRuntime(pick.provider)) {
    const instancePick = await acpModel(pick.provider, ACP_INSTANCE_OWNER, payerId, pick)
    if (instancePick) return instancePick
  }
  const provider = pickedPersonal ? pick.provider : connections.default
  /* the pick's model and effort apply only to the connection it named */
  const own = pickedPersonal ? pick : undefined
  if (provider === 'claude-local') {
    /* the Plan never hands its work to another connection while the desktop is away */
    if (!localAgentRuns.online(payerId)) return null
    const plan = connections.plan
    const run = {
      model: own && isClaudeModel(own.model) ? own.model : plan.model,
      effort: own && isClaudeEffort(own.effort) ? own.effort : plan.effort,
    }
    return {
      provider: 'claude-local',
      label: `Claude CLI (${run.model}${run.effort ? `, ${run.effort} effort` : ''})`,
      userId: payerId,
      runHarness: (req) => localAgentRuns.start(payerId, run, req),
      run: () =>
        Promise.reject(
          new Error('Repository imports require a server provider. Select your connected account in Settings.'),
        ),
    }
  }
  const cliAgent = cliAgentOf(provider)
  if (cliAgent) {
    /* like the Plan, a CLI agent never hands its work on while the desktop is away */
    if (!localAgentRuns.online(payerId, cliAgent)) return null
    const preference = (connections.cli ?? NO_CLI_AGENTS)[cliAgent]
    /* a pick names a model the CLI listed, or the CLI's own default */
    const listed = (id: string | undefined) => id === CLI_DEFAULT_MODEL || (!!id && preference.models.includes(id))
    const run = { agent: cliAgent, model: own && listed(own.model) ? own.model! : preference.model }
    const name = CLI_AGENT_NAMES[cliAgent]
    return {
      provider: provider as CliAgentProvider,
      label: run.model === CLI_DEFAULT_MODEL ? name : `${name} (${run.model})`,
      userId: payerId,
      runHarness: (req) => localAgentRuns.start(payerId, run, req),
      run: () =>
        Promise.reject(
          new Error('Repository imports require a server provider. Select your connected account in Settings.'),
        ),
    }
  }
  if (isAcpRuntime(provider)) {
    const model = await acpModel(provider, payerId, payerId, own)
    if (model) return model
  }
  const account = usableAccount(connections, provider)
  if (account) {
    if (account.kind === 'mistral-sub') await lechatMenu(account)
    return byoModel(accountWithPick(account, own))
  }
  return (await acpServerTier(payerId)) ?? serverTiers[serverProvider()]()
}

/** Whether any instance-wide ACP worker is configured, signed in, and enabled. */
export async function isAcpServerTierActive(): Promise<boolean> {
  try {
    const rows = await listAcpConnectionsForOwner(ACP_INSTANCE_OWNER)
    for (const row of rows) {
      if (!row.enabled || !isAcpRuntime(row.runtime)) continue
      if (row.catalog && clampInstanceAcpPick(row).blocked) continue
      const host = acpHostFor(row.runtime)
      if (host && row.hostBinding === host.binding) return true
    }
    return false
  } catch {
    return false
  }
}

/** Instance-wide ACP server tier — resolves the admin's default (or first enabled runtime). */
async function acpServerTier(requesterId: string): Promise<AgentModel | null> {
  const rows = await listAcpConnectionsForOwner(ACP_INSTANCE_OWNER).catch(() => [])
  const enabled: AcpRuntimeId[] = []
  for (const row of rows) {
    if (!row.enabled || !isAcpRuntime(row.runtime)) continue
    if (row.catalog && clampInstanceAcpPick(row).blocked) continue
    try {
      if (acpHostFor(row.runtime)?.binding === row.hostBinding) enabled.push(row.runtime)
    } catch {
      /* misconfigured worker is skipped */
    }
  }
  if (!enabled.length) return null
  const chosen = (await resolveInstanceAcpDefault(enabled).catch(() => undefined)) ?? enabled[0]
  return chosen ? acpModel(chosen, ACP_INSTANCE_OWNER, requesterId) : null
}

/**
 * Hosted ACP runtime model — either a user's personal BYO connection (`ownerId === requesterId`,
 * sets `userId` so free-task metering does not apply) or the instance-wide server tier
 * (`ownerId === ACP_INSTANCE_OWNER`, omits `userId` so it obeys `RESIDENT_TASK_LIMIT` and
 * strictly enforces the admin's allowed models and maximum thinking level).
 */
async function acpModel(
  runtime: AcpRuntimeId,
  ownerId: string,
  requesterId: string,
  pick?: RunnerPick,
): Promise<AgentModel | null> {
  let host
  try {
    host = acpHostFor(runtime)
  } catch {
    return null
  }
  if (!host) return null
  const row = await getAcpConnection(runtime, ownerId).catch(() => undefined)
  if (!row?.enabled || row.hostBinding !== host.binding) return null
  const runtimeLabel = ACP_RUNTIME_LABELS[runtime]
  const isInstance = ownerId === ACP_INSTANCE_OWNER
  const clamped = isInstance && row.catalog ? clampInstanceAcpPick(row, pick) : undefined
  if (clamped?.blocked) return null
  const selectedModel = clamped ? clamped.model : (pick?.model ?? row.model ?? undefined)
  const selectedEffort = clamped ? clamped.effort : (pick?.effort ?? row.effort ?? undefined)
  const label = isInstance
    ? selectedModel
      ? `Doop (${selectedModel})`
      : `Doop (${runtimeLabel})`
    : selectedModel
      ? `${runtimeLabel} (${selectedModel}${selectedEffort ? `, ${selectedEffort}` : ''})`
      : runtimeLabel
  return {
    provider: runtime,
    label,
    ...(isInstance ? {} : { userId: requesterId }),
    vision: true,
    run: () =>
      Promise.reject(
        new Error(`${runtimeLabel} supports canvas tasks only. Connect an API provider for repository imports.`),
      ),
    runHarness: async (request) => {
      const current = await getAcpConnection(runtime, ownerId)
      const currentHost = acpHostFor(runtime)
      if (!current?.enabled || !currentHost || current.hostBinding !== currentHost.binding)
        return {
          success: false,
          fromDoop: true,
          text: isInstance
            ? `${runtimeLabel} is disconnected or unavailable. Check it in Admin.`
            : `${runtimeLabel} is disconnected or unavailable. Check it in Settings.`,
        }
      const [{ canEditCanvas }, { store }, { isBanned }] = await Promise.all([
        import('./access.ts'),
        import('./store.ts'),
        import('./auth.ts'),
      ])
      const authorized = async () => {
        if (!(await acpAuthorized(runtime, ownerId, current.generation, currentHost.binding))) return false
        const canvas = await store.load(request.canvasId)
        return !!canvas && canEditCanvas(requesterId, canvas) && !(await isBanned(requesterId))
      }
      const effective = isInstance && current.catalog ? clampInstanceAcpPick(current, pick) : undefined
      if (effective?.blocked)
        return {
          success: false,
          fromDoop: true,
          text: `${runtimeLabel} has no currently available models matching the instance policy. Ask an admin to review its settings.`,
        }
      return acpRuns.start(
        runtime,
        ownerId,
        requesterId,
        currentHost,
        current.generation,
        {
          model: effective ? effective.model : (pick?.model ?? current.model ?? undefined),
          effort: effective ? effective.effort : (pick?.effort ?? current.effort ?? undefined),
        },
        request,
        authorized,
      )
    },
  }
}

/* ---------------------------------------------------------------- */
/* image descriptions: a small tier, never the design model          */
/* ---------------------------------------------------------------- */

/**
 * The model that describes an uploaded image on a user's own account
 * (shared/imageDescriptions.ts): the provider's small vision tier from
 * DESCRIBER_MODELS, or the account's own model at low reasoning effort where
 * the provider's roster is per subscription. Null when the account's model
 * cannot see images — the caller falls through to the server tier.
 */
export function accountDescriber(account: ModelAccount): AgentModel | null {
  const small: ModelAccount = {
    ...account,
    model: DESCRIBER_MODELS[account.kind] ?? account.model,
    effort: 'low',
  }
  if (!accountVisionFor(small)) return null
  return byoModel(small)
}

/** The server tier's describer: Haiku on the Anthropic key, the one
 *  deployment on Azure, Mistral Small on a La Plateforme key. Null when the
 *  free tier is off. */
export function serverDescriber(provider: ServerProvider = serverProvider()): AgentModel | null {
  if (provider === 'anthropic') return anthropicTier(DESCRIBER_ANTHROPIC_MODEL)
  if (provider === 'mistral') return mistralTier(DESCRIBER_MISTRAL_MODEL)
  return azureTier()
}
