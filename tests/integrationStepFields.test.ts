import { expect, it } from 'vitest'
import { linearAutomationStep } from '../server/linear/automation.ts'
import { slackAutomationStep } from '../server/slack/automation.ts'
import type { IntegrationStep } from '../shared/automations.ts'

/* A step saved half filled in leaves its fields out. Each is read as empty text, so the step is
   said to be incomplete rather than refused for a missing key (zod 4 refuses one before a
   transform sees it). */

const saved = (type: string, fields: Record<string, unknown> = {}) =>
  ({ id: 's1', canvasId: 'c1', type, ...fields }) as IntegrationStep

it('reads a Linear step without its fields as incomplete', () => {
  expect(linearAutomationStep.incomplete(saved('linear'))).toBe('Choose a Linear team')
  expect(linearAutomationStep.incomplete(saved('linear', { teamId: 'T1' }))).toBe('Write a Linear ticket title')
  expect(linearAutomationStep.schema.parse({ teamId: '  T1 ', title: 3 })).toEqual({
    teamId: 'T1',
    title: '',
    description: '',
  })
})

it('reads a Slack step without its fields as incomplete', () => {
  expect(slackAutomationStep.incomplete(saved('slack'))).toBe('Enter a Slack channel ID')
  expect(slackAutomationStep.incomplete(saved('slack', { channelId: 'C123' }))).toBe('Write a Slack message')
  expect(slackAutomationStep.schema.parse({})).toEqual({ channelId: '', message: '' })
})
