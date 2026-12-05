import { z } from 'zod'
import { MAX_PROMPT, type IntegrationStep } from '../../shared/automations.ts'
import { AutomationPullError } from '../extensions.ts'
import { getInstallation } from './oauth.ts'
import { postedMessage, slackApi, SlackError } from './client.ts'

/** Text as a saved step keeps it: trimmed and clipped, '' for anything else, a missing field included (optional, since
 *  zod 4 refuses a missing key before a transform sees it). */
const text = (max: number) =>
  z
    .unknown()
    .optional()
    .transform((v) => (typeof v === 'string' ? v.trim().slice(0, max) : ''))

/** A Slack step's own fields: the channel it posts to and the message. */
const slackStepFields = z.object({ channelId: text(100), message: text(MAX_PROMPT) })

type SlackStep = IntegrationStep & z.output<typeof slackStepFields>

function slackStep(step: IntegrationStep): SlackStep {
  return { ...step, ...slackStepFields.parse(step) }
}

export const slackAutomationStep = {
  schema: slackStepFields,
  incomplete(saved: IntegrationStep): string | undefined {
    const step = slackStep(saved)
    if (!/^[CG][A-Z0-9]+$/.test(step.channelId)) return 'Enter a Slack channel ID'
    if (!step.message) return 'Write a Slack message'
    return undefined
  },
}

export async function postAutomationMessage(saved: IntegrationStep, ownerId: string, context: string) {
  const step = slackStep(saved)
  const installation = await getInstallation(ownerId)
  if (!installation) throw new AutomationPullError('Connect Slack in Integrations first.', 'reconnect')
  try {
    await slackApi(
      installation.botToken,
      'chat.postMessage',
      {
        channel: step.channelId,
        text: [step.message, context].filter(Boolean).join('\n\n'),
        mrkdwn: false,
        parse: 'none',
        unfurl_links: false,
        unfurl_media: false,
      },
      postedMessage,
    )
    return { summary: 'Posted to Slack' }
  } catch (error) {
    if (error instanceof SlackError) {
      if (error.status === 409) throw new AutomationPullError(error.message, 'reconnect')
      if (['not_in_channel', 'channel_not_found', 'no_permission'].includes(error.code ?? ''))
        throw new Error('Check the Slack channel ID and invite @Doop to that channel.', { cause: error })
    }
    throw error
  }
}
