import { MAX_PROMPT, type IntegrationStep } from '../../../shared/automations'
import { Input } from '../../components/ui/input'
import { Textarea } from '../../components/ui/textarea'
import type { AutomationStepEditorProps, ClientAutomationStep } from '../index'
import { useT } from '@/lib/i18n'

/** The step's fields as text: they are whatever the saved step holds, '' where it has none. */
function slackFields(step: IntegrationStep) {
  return {
    channelId: typeof step.channelId === 'string' ? step.channelId : '',
    message: typeof step.message === 'string' ? step.message : '',
  }
}

function SlackStepEditor({ step, onChange }: AutomationStepEditorProps) {
  const t = useT()
  const { channelId, message } = slackFields(step)
  return (
    <>
      <Input
        className="mt-2"
        aria-label={t('automations.slackChannelLabel')}
        placeholder={t('automations.slackChannelPlaceholder')}
        value={channelId}
        onChange={(e) => onChange({ channelId: e.target.value.trim() })}
      />
      <p className="mt-1 text-caption text-ink-faint">{t('automations.slackChannelHint')}</p>
      <Textarea
        className="mt-2"
        aria-label={t('automations.slackMessageLabel')}
        value={message}
        maxLength={MAX_PROMPT}
        onChange={(e) => onChange({ message: e.target.value })}
      />
    </>
  )
}

export const slackAutomationStep: ClientAutomationStep = {
  title: (t) => t('automations.postToSlack'),
  blurb: (t) => t('automations.shareResults'),
  create: () => ({ channelId: '', message: 'Approved designs are ready. Here are the designs and workflow results.' }),
  incomplete: (step, t) => {
    const { channelId, message } = slackFields(step)
    if (!/^[CG][A-Z0-9]+$/.test(channelId)) return t('automations.incompleteSlackChannel')
    if (!message) return t('automations.incompleteSlackMessage')
    return undefined
  },
  Editor: SlackStepEditor,
}
