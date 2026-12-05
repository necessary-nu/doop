import { useEffect, useRef, useState } from 'react'
import type { AcpConnectionView, AcpLoginStart, AcpRuntimeId } from '../../shared/acp'
import { api, ApiError } from '../lib/api'
import { useT, type PlainMessageKey } from '../lib/i18n'
import { AcpLoginFlow } from './AcpLoginFlow'
import { AppIcon } from './ui/brand-mark'
import { AvailableRow, ConnectionRow, FieldError, ModelSelect } from './ConnectionTable'
import { Badge } from './ui/badge'
import { Button } from './ui/button'

const RUNTIME_UI: Record<
  AcpRuntimeId,
  { brand: 'gemini' | 'claude' | 'openai' | 'mistral'; name: PlainMessageKey; short: PlainMessageKey }
> = {
  antigravity: { brand: 'gemini', name: 'models.antigravityName', short: 'models.antigravityShort' },
  'claude-acp': { brand: 'claude', name: 'models.claudeAcpName', short: 'models.claudeAcpShort' },
  'codex-acp': { brand: 'openai', name: 'models.codexAcpName', short: 'models.codexAcpShort' },
  'mistral-acp': { brand: 'mistral', name: 'models.mistralAcpName', short: 'models.mistralAcpShort' },
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && typeof error.body.error === 'string' && error.body.error) return error.body.error
  return fallback
}

interface AcpConnectionRowProps {
  runtime: AcpRuntimeId
  view: AcpConnectionView | undefined
  isDefault: boolean
  onMakeDefault: () => void
  onChanged: (next: AcpConnectionView) => void
  onCheckStatus?: () => Promise<void> | void
}

/**
 * Settings → Doop Agent row for a hosted ACP runtime (Antigravity, Claude Code,
 * Codex, or Mistral Vibe). Mirrors ChatGPT and Le Chat: clicking Connect opens
 * the sign-in tab immediately (or shows the device CodeBlock), with inline
 * completion or background polling.
 */
export function AcpConnectionRow({
  runtime,
  view,
  isDefault,
  onMakeDefault,
  onChanged,
  onCheckStatus,
}: AcpConnectionRowProps) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [login, setLogin] = useState<AcpLoginStart | null>(null)
  const [code, setCode] = useState('')

  const meta = RUNTIME_UI[runtime]
  const name = t(meta.name)
  const short = t(meta.short)
  const online = view?.online ?? true

  const onChangedRef = useRef(onChanged)
  useEffect(() => {
    onChangedRef.current = onChanged
  })

  useEffect(() => {
    if (!login || login.mode !== 'browser') return
    let cancelled = false
    let timer: number | undefined
    const loginId = login.loginId
    const schedule = () => {
      if (cancelled) return
      timer = window.setTimeout(() => {
        void poll()
      }, 2000)
    }
    const poll = async () => {
      if (cancelled) return
      try {
        const result = await api.completeAcpLogin(runtime, loginId)
        if (cancelled) return
        if ('pending' in result) {
          schedule()
          return
        }
        setLogin(null)
        setCode('')
        onChangedRef.current(result)
      } catch (e) {
        if (cancelled) return
        setError(errorMessage(e, t('models.failedRetry')))
        setLogin(null)
      }
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [login, runtime, t])

  async function checkStatus() {
    if (!onCheckStatus) return
    setBusy(true)
    setError(undefined)
    try {
      await onCheckStatus()
    } finally {
      setBusy(false)
    }
  }

  async function run(action: () => Promise<AcpConnectionView>) {
    setBusy(true)
    setError(undefined)
    try {
      const next = await action()
      onChanged(next)
    } catch (e) {
      setError(errorMessage(e, t('models.failedRetry')))
    } finally {
      setBusy(false)
    }
  }

  async function startLogin() {
    setBusy(true)
    setError(undefined)
    setCode('')
    try {
      const started = await api.startAcpLogin(runtime)
      setLogin(started)
      if (!started.userCode) window.open(started.authUrl, '_blank', 'noopener')
    } catch (e) {
      setError(errorMessage(e, t('models.failedRetry')))
    } finally {
      setBusy(false)
    }
  }

  async function completeLogin() {
    if (!login || !code.trim()) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await api.completeAcpLogin(runtime, login.loginId, code.trim())
      if ('pending' in result) return
      setLogin(null)
      setCode('')
      onChanged(result)
    } catch (e) {
      setError(errorMessage(e, t('models.failedRetry')))
    } finally {
      setBusy(false)
    }
  }

  async function cancelLogin() {
    setLogin(null)
    setCode('')
    setError(undefined)
    await api.cancelAcpLogin(runtime).catch(() => {})
  }

  if (view?.catalog) {
    const catalog = view.catalog
    return (
      <ConnectionRow
        mark={<AppIcon brand={meta.brand} />}
        name={name}
        tag={<Badge>{t('models.methodAcp')}</Badge>}
        sub={view.online ? short : <span className="text-accent-ink">{t('models.acpOffline')}</span>}
        state={view.enabled ? 'on' : 'off'}
        isDefault={isDefault}
        busy={busy}
        model={
          <ModelSelect
            name={name}
            models={catalog.models}
            model={view.model ?? catalog.model}
            onModel={(model) => void run(() => api.updateAcp(runtime, { model }))}
            {...(catalog.efforts.length > 0
              ? {
                  efforts: catalog.efforts,
                  effort: view.effort ?? catalog.effort ?? catalog.efforts[0]?.id,
                  onEffort: (effort: string) => void run(() => api.updateAcp(runtime, { effort })),
                }
              : {})}
            disabled={busy || !view.online}
          />
        }
        onToggle={(enabled) => void run(() => api.updateAcp(runtime, { enabled }))}
        onMakeDefault={onMakeDefault}
        onDisconnect={() => void run(() => api.disconnectAcp(runtime))}
        menuItems={[
          ...(!view.online && onCheckStatus
            ? [{ label: t('models.refresh'), onSelect: () => void checkStatus() }]
            : []),
          { label: t('models.acpRefreshModels'), onSelect: () => void run(() => api.refreshAcp(runtime)) },
          { label: t('models.acpReconnect'), onSelect: () => void startLogin() },
        ]}
        panel={
          login ? (
            <AcpLoginFlow
              login={login}
              code={code}
              busy={busy}
              showCancel
              onCodeChange={setCode}
              onComplete={() => void completeLogin()}
              onCancel={() => void cancelLogin()}
            />
          ) : undefined
        }
        error={error}
      />
    )
  }

  return (
    <AvailableRow
      mark={<AppIcon brand={meta.brand} />}
      name={name}
      tag={<Badge>{t('models.methodAcp')}</Badge>}
      sub={online ? short : <span className="text-accent-ink">{t('models.acpOffline')}</span>}
      action={
        login ? (
          <Button size="sm" variant="ghost" onClick={() => void cancelLogin()}>
            {t('common.cancel')}
          </Button>
        ) : !online && onCheckStatus ? (
          <Button size="sm" variant="ghost" onClick={() => void checkStatus()} disabled={busy}>
            {t('models.refresh')}
          </Button>
        ) : (
          <Button size="sm" onClick={() => void startLogin()} disabled={busy || !online}>
            {t('models.connect')}
          </Button>
        )
      }
      panel={
        login || error ? (
          <>
            {login && (
              <AcpLoginFlow
                login={login}
                code={code}
                busy={busy}
                onCodeChange={setCode}
                onComplete={() => void completeLogin()}
                onCancel={() => void cancelLogin()}
              />
            )}
            <FieldError>{error}</FieldError>
          </>
        ) : undefined
      }
      open={!!login || !!error}
    />
  )
}
