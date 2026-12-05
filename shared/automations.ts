import type { z } from 'zod'
import { AGENT_ROLES, DEFAULT_ROLE_ID, normalizePipeline, roleById, type Roster } from './agents.ts'
import { isAgentHandle } from './customAgents.ts'
import type { FrameApproval } from './types.ts'

/** Scheduled or approval-triggered workflows. Every step names a canvas;
 * approval workflows use the watched canvas and carry only the signed-off sources.
 * Design tasks finish before the following step starts. */

/** The `queuedBy` an automation's agent step puts on its board card: how a run tells work an
 *  automation queued from work a person asked for. */
export const automationQueuedBy = (name: string): string => `Automation · ${name}`

export const isAutomationCard = (card: { queuedBy?: string }): boolean =>
  card.queuedBy?.startsWith(automationQueuedBy('')) ?? false

type ScheduleKind = 'daily' | 'weekdays' | 'weekly'

export interface Schedule {
  kind: ScheduleKind
  /** weekly only: 0 = Sunday … 6 = Saturday */
  weekday: number
  /** wall-clock time in `tz` */
  hour: number
  minute: number
  /** IANA zone the wall-clock time is read in, e.g. Europe/Berlin */
  tz: string
}

export type PullFilter = 'active' | 'all'

export interface PullStep {
  id: string
  type: 'pull'
  provider: 'meta'
  /** Meta ad account id, e.g. act_1234 — empty until the user picks one */
  accountId: string
  filter: PullFilter
  canvasId: string
}

export type AutomationTrigger = { type: 'schedule' } | { type: 'approval'; canvasId: string }

/** A step an integration runs: `type` is the integration's id, and the fields
 *  past `canvasId` are its own, checked by that integration (`StepRules`). */
export interface IntegrationStep {
  id: string
  type: string
  canvasId: string
  [field: string]: unknown
}

export interface AgentStep {
  id: string
  type: 'agent'
  /** short label shown on the node, e.g. "Weekly review"; the prompt is the brief */
  title: string
  prompt: string
  /** the one agent role the card goes to (kept as a list for the card's pipeline shape) */
  roles: string[]
  canvasId: string
}

export type Step = PullStep | AgentStep | IntegrationStep

/* An integration step's `type` is any string, so comparing `type` cannot tell
   a pull or an agent task from one: these can. They take an example's steps too. */

export function isPullStep<S extends { type: string }>(step: S): step is Extract<S, { type: 'pull' }> {
  return step.type === 'pull'
}

export function isAgentStep<S extends { type: string }>(step: S): step is Extract<S, { type: 'agent' }> {
  return step.type === 'agent'
}

/** What the shared step rules (`normalizeSteps`, `incompleteReason`) need
 *  from the integration a step names. */
interface IntegrationStepRules {
  /** checks and cleans the step's own fields (all but `id`, `type` and
   *  `canvasId`) as an automation is saved; what it outputs is stored */
  schema?: z.ZodType<Record<string, unknown>>
  /** why the step cannot run yet; undefined when it can */
  incomplete?(step: IntegrationStep): string | undefined
}

/** The rules for the integration a step type names, undefined for a type no
 *  integration runs. `shared/` cannot reach the integrations, so each side
 *  looks them up in its own registry: the server in `extensions`, the browser
 *  in `clientIntegrations` (each one's `automationStep`). */
export type StepRules = (type: string) => IntegrationStepRules | undefined

const NO_INTEGRATIONS: StepRules = () => undefined

/** A durable run keeps the approved sources and the steps as they were at dispatch. */
export interface ApprovedSource {
  id: string
  canvasId: string
  name: string
  approval: FrameApproval
}

export interface AutomationRunState {
  steps: Step[]
  sources: ApprovedSource[]
  stepIndex: number
  summaries: string[]
  links: string[]
  taskId?: string
  /** Set before a side effect; an interrupted call is never silently replayed. */
  dispatching?: boolean
}

type RunStatus = 'running' | 'ok' | 'failed'

export interface AutomationRun {
  id: string
  automationId: string
  startedAt: number
  endedAt: number | null
  status: RunStatus
  /** one line of what happened: "12 creatives pulled · 1 card queued" */
  summary: string | null
  error: string | null
  /** the first step's canvas — where "Open canvas" leads */
  canvasId: string | null
  /** what went wrong, when it's something the user can fix with one click */
  failure: 'reconnect' | null
}

export interface Automation {
  id: string
  name: string
  enabled: boolean
  trigger: AutomationTrigger
  schedule: Schedule
  steps: Step[]
  nextRunAt: number | null
  lastRun: Pick<AutomationRun, 'id' | 'startedAt' | 'status' | 'summary' | 'failure'> | null
  createdAt: number
  updatedAt: number
}

const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

export const MAX_STEPS = 6
export const MAX_NAME = 80
export const MAX_PROMPT = 4_000

const DEFAULT_SCHEDULE: Schedule = { kind: 'weekly', weekday: 1, hour: 9, minute: 0, tz: 'UTC' }

export function normalizeTrigger(raw: unknown): AutomationTrigger | string {
  if (raw === undefined) return { type: 'schedule' }
  if (!raw || typeof raw !== 'object') return 'Choose a schedule or approval trigger'
  const r = raw as Record<string, unknown>
  if (r.type === 'schedule') return { type: 'schedule' }
  if (r.type === 'approval' && typeof r.canvasId === 'string') return { type: 'approval', canvasId: r.canvasId.trim() }
  return 'Choose a schedule or approval trigger'
}

/* ------------------------------------------------------------------ */
/* Schedule math                                                       */

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
}

const partsCache = new Map<string, Intl.DateTimeFormat>()

function formatter(tz: string): Intl.DateTimeFormat {
  let f = partsCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    })
    partsCache.set(tz, f)
  }
  return f
}

/** The wall clock in `tz` at the instant `at`. */
export function wallClock(at: number, tz: string): WallClock {
  const parts: Record<string, string> = {}
  for (const p of formatter(tz).formatToParts(new Date(at))) parts[p.type] = p.value
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS_SHORT.indexOf(parts.weekday as (typeof WEEKDAYS_SHORT)[number]),
  }
}

/** The zone's UTC offset (ms) at the instant `at`. */
function offsetAt(at: number, tz: string): number {
  const w = wallClock(at, tz)
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second)
  return asUtc - Math.floor(at / 1000) * 1000
}

/** The instant a wall-clock time in `tz` happens. Around a DST jump a
 *  nonexistent time resolves to the instant an hour later; an ambiguous one
 *  to its first occurrence. */
function zonedTime(tz: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const offset = offsetAt(guess, tz)
  const result = guess - offset
  /* the offset can differ at the resolved instant when a DST change sits
     between the guess and the answer — one correction settles it */
  const settled = offsetAt(result, tz)
  return settled === offset ? result : guess - settled
}

/** The next instant strictly after `after` that the schedule fires. */
export function nextRunAt(schedule: Schedule, after: number): number {
  const tz = isValidTimeZone(schedule.tz) ? schedule.tz : 'UTC'
  const now = wallClock(after, tz)
  /* walk day by day from today; a weekly schedule fires within 7 days */
  for (let ahead = 0; ahead <= 8; ahead++) {
    const dayStart = Date.UTC(now.year, now.month - 1, now.day + ahead)
    const d = new Date(dayStart)
    const candidate = zonedTime(
      tz,
      d.getUTCFullYear(),
      d.getUTCMonth() + 1,
      d.getUTCDate(),
      schedule.hour,
      schedule.minute,
    )
    if (candidate <= after) continue
    const weekday = wallClock(candidate, tz).weekday
    if (schedule.kind === 'weekly' && weekday !== schedule.weekday) continue
    if (schedule.kind === 'weekdays' && (weekday === 0 || weekday === 6)) continue
    return candidate
  }
  /* unreachable: 8 days always contain every weekday */
  return after + 7 * 86_400_000
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */

function asInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  if (!Number.isInteger(n) || n < min || n > max) return fallback
  return n
}

export function normalizeSchedule(raw: unknown): Schedule {
  const r = (raw ?? {}) as Partial<Record<keyof Schedule, unknown>>
  const kind: ScheduleKind = r.kind === 'daily' || r.kind === 'weekdays' ? r.kind : 'weekly'
  const tz = typeof r.tz === 'string' && isValidTimeZone(r.tz) ? r.tz : DEFAULT_SCHEDULE.tz
  return {
    kind,
    weekday: asInt(r.weekday, 0, 6, DEFAULT_SCHEDULE.weekday),
    hour: asInt(r.hour, 0, 23, DEFAULT_SCHEDULE.hour),
    minute: asInt(r.minute, 0, 59, DEFAULT_SCHEDULE.minute),
    tz,
  }
}

/** how many ids a step keeps for the server to choose from */
const MAX_ROLE_CANDIDATES = 8

function stepRoles(roles: unknown): string[] {
  const ids = Array.isArray(roles) ? roles.filter((r): r is string => typeof r === 'string') : []
  const candidates = ids.filter((id, i) => ids.indexOf(id) === i && (roleById(id, AGENT_ROLES) || isAgentHandle(id)))
  return candidates.length > 0 ? candidates.slice(0, MAX_ROLE_CANDIDATES) : [DEFAULT_ROLE_ID]
}

/** One agent per task: the first of a step's candidate ids the step's canvas
 *  has (built-in or custom) wins, else the default agent. */
export function narrowStepRoles(steps: Step[], rosterOf: (canvasId: string) => Roster): Step[] {
  return steps.map((step) =>
    isAgentStep(step) ? { ...step, roles: normalizePipeline(step.roles, rosterOf(step.canvasId)).slice(0, 1) } : step,
  )
}

function stepId(raw: unknown, index: number): string {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(raw) ? raw : `s${index + 1}`
}

/** A step of a type that is not a pull or an agent task, its own fields
 *  checked and cleaned by the schema of the integration it names. */
function integrationStep(
  s: Record<string, unknown>,
  core: { id: string; canvasId: string },
  rules: StepRules,
): IntegrationStep | string {
  const type = typeof s.type === 'string' ? s.type : ''
  const schema = rules(type)?.schema
  if (!schema) return 'each step must be a pull, agent task or a step an installed integration runs'
  const { id: _id, type: _type, canvasId: _canvasId, ...fields } = s
  let parsed: ReturnType<typeof schema.safeParse>
  try {
    parsed = schema.safeParse(fields)
  } catch (error) {
    /* the integration's own schema threw (a refinement of its own): its step is refused, not the request */
    return `${type} step could not be checked: ${error instanceof Error ? error.message : String(error)}`
  }
  if (!parsed.success) return refusal(type, parsed.error.issues[0])
  return { ...parsed.data, ...core, type }
}

/** "hub step room: Name a room" */
function refusal(type: string, issue: z.core.$ZodIssue | undefined): string {
  const where = issue?.path.join('.')
  return `${type} step${where ? ` ${where}` : ''}: ${issue?.message ?? 'not valid'}`
}

/** Shape-check the steps; `rules` checks the integrations' steps. Canvas ids
 *  are only validated for shape here — the server checks the owner can
 *  actually reach each one. */
export function normalizeSteps(raw: unknown, rules: StepRules = NO_INTEGRATIONS): Step[] | string {
  if (!Array.isArray(raw)) return 'steps must be a list'
  if (raw.length > MAX_STEPS) return `at most ${MAX_STEPS} steps`
  const out: Step[] = []
  for (const [i, item] of raw.entries()) {
    const s = (item ?? {}) as Record<string, unknown>
    const id = stepId(s.id, i)
    const canvasId = typeof s.canvasId === 'string' ? s.canvasId.trim() : ''
    if (s.type === 'pull') {
      const rawAccountId = typeof s.accountId === 'string' ? s.accountId.trim().slice(0, 40) : ''
      out.push({
        id,
        type: 'pull',
        provider: 'meta',
        accountId: /^act_\d+$/.test(rawAccountId) ? rawAccountId : '',
        filter: s.filter === 'all' ? 'all' : 'active',
        canvasId,
      })
    } else if (s.type === 'agent') {
      out.push({
        id,
        type: 'agent',
        title: typeof s.title === 'string' ? s.title.trim().slice(0, MAX_NAME) : '',
        prompt: typeof s.prompt === 'string' ? s.prompt.trim().slice(0, MAX_PROMPT) : '',
        /* the ids that could name an agent, in order: built-in ones, and ones
           shaped like a custom handle, which only the step's canvas can tell
           from junk. The server narrows this to the one real agent on save
           (`narrowStepRoles`) and checks it again when the step runs */
        roles: stepRoles(s.roles),
        canvasId,
      })
    } else {
      const step = integrationStep(s, { id, canvasId }, rules)
      if (typeof step === 'string') return step
      out.push(step)
    }
  }
  if (new Set(out.map((s) => s.id)).size !== out.length) return 'step ids must be unique'
  return out
}

/** Why a saved automation cannot run yet — shown inline, and the reason the
 *  scheduler skips it. Undefined = ready. An integration's step answers with
 *  its own reason, from `rules`. */
export function incompleteReason(
  steps: Step[],
  trigger?: AutomationTrigger,
  rules: StepRules = NO_INTEGRATIONS,
): string | undefined {
  if (trigger?.type === 'approval' && !trigger.canvasId) return 'Pick a canvas to watch for approvals'
  if (steps.length === 0) return 'Add a step'
  for (const s of steps) {
    const reason = stepIncomplete(s, rules)
    if (reason) return reason
  }
  return undefined
}

function stepIncomplete(s: Step, rules: StepRules): string | undefined {
  if (!s.canvasId) return 'Pick a canvas for every step'
  if (isPullStep(s)) return s.accountId ? undefined : 'Pick a Meta ad account'
  if (isAgentStep(s)) return s.prompt ? undefined : 'Write what the agent should do'
  const integration = rules(s.type)
  if (!integration) return `The ${s.type} integration is not installed`
  try {
    return integration.incomplete?.(s)
  } catch (error) {
    /* an integration's check that throws reads as a step that cannot run yet, saying so, so its
       automation stays off the schedule and its owner can still change it */
    return `The ${s.type} integration could not check this step: ${error instanceof Error ? error.message : String(error)}`
  }
}

/* ------------------------------------------------------------------ */
/* Examples                                                            */

type ExampleStep = Omit<PullStep, 'id' | 'canvasId'> | Omit<AgentStep, 'id' | 'canvasId'>

export interface AutomationExample {
  id: string
  name: string
  blurb: string
  schedule: Omit<Schedule, 'tz'>
  trigger?: 'approval'
  steps: ExampleStep[]
}

/** The "start from an example" cards. Canvas (and Meta account) are left for
 *  the user to pick; everything else is filled in. */
export const AUTOMATION_EXAMPLES: AutomationExample[] = [
  ...[
    {
      id: 'approved-sizes',
      name: 'Make different sizes',
      blurb: 'Adapt approved designs into square, portrait and landscape drafts.',
      prompt:
        'Use draft assets from earlier steps when available, otherwise use the approved sources. For each input, create separate draft frames at 1080×1080, 1080×1920 and 1200×628. Recompose the layout for each size; preserve the brand, message and focal point. Check text fit and keep the original untouched.',
    },
    {
      id: 'approved-localization',
      name: 'Localize approved designs',
      blurb: 'Translate approved designs and adapt their layouts.',
      prompt:
        'Use draft assets from earlier steps when available, otherwise use the approved sources. For each input, create German, French and Spanish draft versions. Adapt idioms, typography and layout for the language and text length. Preserve brand names and the original intent. Name each new frame with its language; keep the original untouched.',
    },
    {
      id: 'approved-assets',
      name: 'Create companion assets',
      blurb: 'Turn an approved direction into a campaign set.',
      prompt:
        'Use draft assets from earlier steps when available, otherwise use the approved sources. Create three companion draft assets for each input: a 1200×628 social banner, a 600×300 email header and a 1440×600 website hero. Carry over the visual direction and adapt copy and composition to each use. Keep the original untouched.',
    },
  ].map((preset): AutomationExample => ({
    id: preset.id,
    name: preset.name,
    blurb: preset.blurb,
    trigger: 'approval',
    schedule: { kind: 'weekly', weekday: 1, hour: 9, minute: 0 },
    steps: [{ type: 'agent', title: preset.name, prompt: preset.prompt, roles: ['doop'] }],
  })),
  {
    id: 'weekly-creatives',
    name: 'Weekly ad creatives',
    blurb: 'Pull every active Meta ad onto a canvas each Monday.',
    schedule: { kind: 'weekly', weekday: 1, hour: 9, minute: 0 },
    steps: [{ type: 'pull', provider: 'meta', accountId: '', filter: 'active' }],
  },
  {
    id: 'ad-variants',
    name: 'Ad variants',
    blurb: 'Pull this week’s creatives, then have Doop spin up five variants of each.',
    schedule: { kind: 'weekly', weekday: 1, hour: 9, minute: 0 },
    steps: [
      { type: 'pull', provider: 'meta', accountId: '', filter: 'active' },
      {
        type: 'agent',
        title: 'Make variants',
        prompt:
          'For every ad creative pulled in today, make five variants as new frames next to it: a stronger headline, a different visual hierarchy, a bolder colour treatment, a shorter copy version, and one that leads with social proof. Keep the brand intact.',
        roles: ['doop'],
      },
    ],
  },
  {
    id: 'friday-ux',
    name: 'Friday UX review',
    blurb: 'The UX Lead reviews everything that changed this week.',
    schedule: { kind: 'weekly', weekday: 5, hour: 16, minute: 0 },
    steps: [
      {
        type: 'agent',
        title: 'Weekly review',
        prompt:
          'Review every frame on this canvas as an interface someone has to use. Fix unclear primary actions, muddled hierarchy and missing states. Leave a short note of what you changed.',
        roles: ['ux'],
      },
    ],
  },
  {
    id: 'brand-a11y',
    name: 'Brand and accessibility check',
    blurb: 'Bring every frame back on brand and up to WCAG AA.',
    schedule: { kind: 'weekly', weekday: 3, hour: 10, minute: 0 },
    steps: [
      {
        type: 'agent',
        title: 'Brand pass',
        prompt:
          'Check every frame on this canvas against the brand as established here — palette, type, radii, tone — and against WCAG AA contrast and semantics. Fix what fails without redesigning.',
        roles: ['brand'],
      },
    ],
  },
  {
    id: 'copy-pass',
    name: 'Weekly copy pass',
    blurb: 'The Copywriter tightens every headline and label.',
    schedule: { kind: 'weekly', weekday: 2, hour: 9, minute: 30 },
    steps: [
      {
        type: 'agent',
        title: 'Copy pass',
        prompt:
          'Go through every frame on this canvas and tighten the copy: specific headlines, short labels, concrete CTAs, no filler. Keep every line inside its existing box.',
        roles: ['copy'],
      },
    ],
  },
  {
    id: 'nightly-polish',
    name: 'Nightly polish',
    blurb: 'Visual Polish tidies spacing and alignment every evening.',
    schedule: { kind: 'weekdays', weekday: 1, hour: 22, minute: 0 },
    steps: [
      {
        type: 'agent',
        title: 'Polish',
        prompt:
          'Polish every frame on this canvas: optical alignment, one spacing scale, even type ramp, nothing overflowing at the frame size. Small surgical changes only.',
        roles: ['polish'],
      },
    ],
  },
]
