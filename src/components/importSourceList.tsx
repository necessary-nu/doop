import { clientIntegrations, integrationName, integrationText } from '@/integrations'
import { AppIcon } from './ui/brand-mark'
import { IntegrationIcon } from './IntegrationSlots'
import type { ImportSource } from './ImportSources'
import { t as translate, type Translate } from '@/lib/i18n'

/** The sources the import picker offers, in order — the canvas page's modal
 *  and Home's Import button show the same list, so it lives once. */
export function importSources(t: Translate = translate): ImportSource[] {
  return [
    {
      id: 'website',
      title: t('panels.importWebsite'),
      blurb: t('panels.importWebsiteBlurb'),
      icon: <AppIcon brand="website" />,
    },
    ...clientIntegrations().flatMap((integration) => {
      const { id, ImportSection, importSource } = integration
      if (!ImportSection || !importSource) return []
      const name = integrationName(integration, t)
      return [
        {
          id,
          title: integrationText(id, 'importSource.title', importSource.title, t, name),
          blurb: integrationText(id, 'importSource.blurb', importSource.blurb, t, ''),
          icon: <IntegrationIcon icon={importSource.icon} />,
        },
      ]
    }),
    {
      id: 'liveapp',
      title: t('panels.importLiveApp'),
      blurb: t('panels.importLiveAppBlurb'),
      icon: <AppIcon brand="live-app" />,
    },
    {
      id: 'github',
      title: t('panels.importGithub'),
      blurb: t('panels.importGithubBlurb'),
      icon: <AppIcon brand="github" />,
    },
  ]
}
