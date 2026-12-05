import { z } from 'zod'
import { MAX_PROMPT, type IntegrationStep } from '../../shared/automations.ts'
import { AutomationPullError } from '../extensions.ts'
import { getConnection } from './connection.ts'
import { agentToken, getInstallation } from './oauth.ts'
import { linearQuery, LinearError } from './client.ts'

async function tokenFor(userId: string) {
  const connection = await getConnection(userId)
  if (connection) return connection.accessToken
  const installation = await getInstallation(userId)
  if (!installation) throw new AutomationPullError('Connect Linear in Integrations first.', 'reconnect')
  return agentToken(installation.organizationId)
}

/** Text as a saved step keeps it: trimmed and clipped, '' for anything else, a missing field included (optional, since
 *  zod 4 refuses a missing key before a transform sees it). */
const text = (max: number) =>
  z
    .unknown()
    .optional()
    .transform((v) => (typeof v === 'string' ? v.trim().slice(0, max) : ''))

/** A Linear step's own fields: the team the ticket goes to, its title and description. */
const linearStepFields = z.object({ teamId: text(100), title: text(200), description: text(MAX_PROMPT) })

type LinearStep = IntegrationStep & z.output<typeof linearStepFields>

function linearStep(step: IntegrationStep): LinearStep {
  return { ...step, ...linearStepFields.parse(step) }
}

export const linearAutomationStep = {
  schema: linearStepFields,
  incomplete(saved: IntegrationStep): string | undefined {
    const step = linearStep(saved)
    if (!step.teamId) return 'Choose a Linear team'
    if (!step.title) return 'Write a Linear ticket title'
    return undefined
  },
}

export async function automationTeams(userId: string) {
  const token = await tokenFor(userId)
  const result = await linearQuery(
    token,
    'query DoopAutomationTeams { teams(first: 250) { nodes { id name key } } }',
    {},
    z.object({ teams: z.object({ nodes: z.array(z.object({ id: z.string(), name: z.string(), key: z.string() })) }) }),
  )
  return result.teams.nodes
}

export async function createAutomationIssue(saved: IntegrationStep, ownerId: string, context: string) {
  const step = linearStep(saved)
  try {
    const token = await tokenFor(ownerId)
    const result = await linearQuery(
      token,
      `mutation DoopAutomationIssue($input: IssueCreateInput!) {
        issueCreate(input: $input) { success issue { identifier url } }
      }`,
      {
        input: {
          teamId: step.teamId,
          title: step.title,
          description: [step.description, context].filter(Boolean).join('\n\n'),
        },
      },
      z.object({
        issueCreate: z.object({
          success: z.boolean(),
          issue: z.object({ identifier: z.string(), url: z.url() }).nullable(),
        }),
      }),
    )
    if (!result.issueCreate.success || !result.issueCreate.issue)
      throw new LinearError('Linear could not create the ticket.')
    return { summary: `Created ${result.issueCreate.issue.identifier}`, url: result.issueCreate.issue.url }
  } catch (error) {
    if (error instanceof LinearError && error.status === 409)
      throw new AutomationPullError('Reconnect Linear with permission to create issues.', 'reconnect')
    throw error
  }
}
