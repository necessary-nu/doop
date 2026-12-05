import { useEffect, useState } from 'react'
import { MAX_PROMPT, type IntegrationStep } from '../../../shared/automations'
import { req } from '../../lib/api'
import { Input } from '../../components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { Textarea } from '../../components/ui/textarea'
import type { AutomationStepEditorProps, ClientAutomationStep } from '../index'
import { useT } from '@/lib/i18n'

interface LinearTeam {
  id: string
  name: string
  key: string
}

const automationTeams = () => req<LinearTeam[]>('/api/integrations/linear/teams')

/** The step's fields as text: they are whatever the saved step holds, '' where it has none. */
function linearFields(step: IntegrationStep) {
  const text = (value: unknown) => (typeof value === 'string' ? value : '')
  return { teamId: text(step.teamId), title: text(step.title), description: text(step.description) }
}

function LinearStepEditor({ step, connected, onChange }: AutomationStepEditorProps) {
  const t = useT()
  const { teamId, title, description } = linearFields(step)
  const [teams, setTeams] = useState<LinearTeam[]>([])
  const [teamsFailed, setTeamsFailed] = useState(false)
  useEffect(() => {
    if (!connected) return
    let canceled = false
    automationTeams()
      .then((list) => {
        if (!canceled) {
          setTeams(list)
          setTeamsFailed(false)
        }
      })
      .catch(() => {
        if (!canceled) setTeamsFailed(true)
      })
    return () => {
      canceled = true
    }
  }, [connected])
  return (
    <>
      <Select value={teamId} onValueChange={(next) => onChange({ teamId: next })}>
        <SelectTrigger className="mt-2 w-full" size="sm" aria-label={t('automations.linearTeamLabel')}>
          <SelectValue placeholder={t('automations.chooseTeam')} />
        </SelectTrigger>
        <SelectContent>
          {teams.map((team) => (
            <SelectItem key={team.id} value={team.id}>
              {team.name} · {team.key}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {teamsFailed && (
        <p role="alert" className="mt-1 text-caption text-accent-ink">
          {t('automations.loadTeamsFailed')}
        </p>
      )}
      <Input
        className="mt-2"
        aria-label={t('automations.ticketTitleLabel')}
        placeholder={t('automations.ticketTitlePlaceholder')}
        value={title}
        maxLength={200}
        onChange={(e) => onChange({ title: e.target.value })}
      />
      <Textarea
        className="mt-2"
        aria-label={t('automations.ticketDescriptionLabel')}
        placeholder={t('automations.ticketDescriptionPlaceholder')}
        value={description}
        maxLength={MAX_PROMPT}
        onChange={(e) => onChange({ description: e.target.value })}
      />
    </>
  )
}

export const linearAutomationStep: ClientAutomationStep = {
  title: (t) => t('automations.createLinearTicket'),
  blurb: (t) => t('automations.shareResults'),
  create: () => ({ teamId: '', title: 'Follow up on approved designs', description: '' }),
  incomplete: (step, t) => {
    const { teamId, title } = linearFields(step)
    if (!teamId) return t('automations.incompleteLinearTeam')
    if (!title) return t('automations.incompleteLinearTitle')
    return undefined
  },
  Editor: LinearStepEditor,
}
