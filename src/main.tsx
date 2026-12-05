import React from 'react'
import ReactDOM from 'react-dom/client'
import './lib/posthog'
import { App } from './App'
import { initDesktopShell } from './lib/desktop'
import { TooltipProvider } from './components/ui/tooltip'
import { ErrorBoundary } from './components/ui/error-boundary'
import { UpdateCard } from './components/UpdateCard'
import { initTheme } from './lib/theme'
import { initLocale } from './lib/i18n'
import { installTranslateGuard } from './lib/translateGuard'
import { roomIntegrationsThrough } from './lib/ws'
import { composeFramesThrough } from './lib/frameCompose'
import { clientIntegrations, integrationNotLoaded, registerIntegration, type ClientIntegration } from './integrations'
import { importClient } from './integrations/clientImport'
import type { PageClient } from '../shared/integrationPage'
import './styles.css'

declare global {
  interface Window {
    /** the integration packages with a client, as the page lists them (shared/integrationPage.ts) */
    __DOOP_INTEGRATIONS__?: PageClient[]
  }
}

installTranslateGuard()
initDesktopShell()
initTheme()
roomIntegrationsThrough(clientIntegrations)
composeFramesThrough(clientIntegrations)

/** Import every listed package's client.js and register its default export, in the order the page
 *  lists them. One that fails to import, does not load in time (`importClient`), or exports no
 *  integration of its id, is skipped and noted for the Integrations page; the rest load all the
 *  same. Frames still show a skipped package's part: this browser does not name it among those it
 *  composes (`composedIntegrations`), so the server composes it into the frames it sends. */
async function loadIntegrationClients(): Promise<void> {
  const listed = window.__DOOP_INTEGRATIONS__ ?? []
  const imported = await Promise.allSettled(listed.map(({ client }) => importClient(client)))
  imported.forEach((result, i) => {
    const { id } = listed[i]!
    if (result.status === 'rejected') {
      integrationNotLoaded(id, result.reason instanceof Error ? result.reason.message : String(result.reason))
      return
    }
    try {
      const exported = result.value.default
      if (!isIntegration(exported, id)) {
        integrationNotLoaded(id, `client.js's default export is not an integration with the id "${id}"`)
        return
      }
      registerIntegration(exported)
    } catch (error) {
      integrationNotLoaded(id, error instanceof Error ? error.message : String(error))
    }
  })
}

function isIntegration(exported: unknown, id: string): exported is ClientIntegration {
  if (typeof exported !== 'object' || exported === null) return false
  const { id: named, name } = exported as { id?: unknown; name?: unknown }
  return named === id && (typeof name === 'string' || typeof name === 'function')
}

/* the language is settled first, so the first paint already speaks it, and the integration
   packages have registered, so the first render lists them */
void Promise.all([
  initLocale().catch((err) => console.error('initLocale failed', err)),
  loadIntegrationClients().catch((err) => console.error('loadIntegrationClients failed', err)),
]).then(() =>
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <TooltipProvider>
        {/* the last resort: a failure no inner boundary caught */}
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
        <UpdateCard />
      </TooltipProvider>
    </React.StrictMode>,
  ),
)
