import { useCallback, useEffect, useRef, useState } from 'react'
import { ACP_RUNTIMES, type AcpConnectionView, type AcpLoginStart, type AcpRuntimeId } from '../../shared/acp'
import { adminApi, api, ApiError } from '../lib/api'
import { useT, type PlainMessageKey } from '../lib/i18n'
import { AcpLoginFlow } from './AcpLoginFlow'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Callout } from './ui/callout'
import { CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from './ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Switch } from './ui/switch'
import { ToggleChipItem, ToggleChipMultiGroup } from './ui/toggle-chip'

interface RuntimeCopy {
  title: PlainMessageKey
  description: PlainMessageKey
  notConfigured: PlainMessageKey
  signInLabel: PlainMessageKey
  signInButton: PlainMessageKey
  reconnectButton: PlainMessageKey
  signInStep1: PlainMessageKey
  signInOpenLink: PlainMessageKey
}

const RUNTIME_COPY: Record<AcpRuntimeId, RuntimeCopy> = {
  antigravity: {
    title: 'admin.agentAntigravityTitle',
    description: 'admin.agentAntigravityDescription',
    notConfigured: 'admin.agentAntigravityNotConfigured',
    signInLabel: 'admin.agentAntigravitySignInLabel',
    signInButton: 'admin.agentAntigravitySignInButton',
    reconnectButton: 'admin.agentAntigravityReconnectButton',
    signInStep1: 'admin.agentAntigravitySignInStep1',
    signInOpenLink: 'admin.agentAntigravitySignInOpenLink',
  },
  'claude-acp': {
    title: 'admin.agentClaudeAcpTitle',
    description: 'admin.agentClaudeAcpDescription',
    notConfigured: 'admin.agentClaudeAcpNotConfigured',
    signInLabel: 'admin.agentClaudeAcpSignInLabel',
    signInButton: 'admin.agentClaudeAcpSignInButton',
    reconnectButton: 'admin.agentClaudeAcpReconnectButton',
    signInStep1: 'admin.agentClaudeAcpSignInStep1',
    signInOpenLink: 'admin.agentClaudeAcpSignInOpenLink',
  },
  'codex-acp': {
    title: 'admin.agentCodexAcpTitle',
    description: 'admin.agentCodexAcpDescription',
    notConfigured: 'admin.agentCodexAcpNotConfigured',
    signInLabel: 'admin.agentCodexAcpSignInLabel',
    signInButton: 'admin.agentCodexAcpSignInButton',
    reconnectButton: 'admin.agentCodexAcpReconnectButton',
    signInStep1: 'admin.agentCodexAcpSignInStep1',
    signInOpenLink: 'admin.agentCodexAcpSignInOpenLink',
  },
  'mistral-acp': {
    title: 'admin.agentMistralAcpTitle',
    description: 'admin.agentMistralAcpDescription',
    notConfigured: 'admin.agentMistralAcpNotConfigured',
    signInLabel: 'admin.agentMistralAcpSignInLabel',
    signInButton: 'admin.agentMistralAcpSignInButton',
    reconnectButton: 'admin.agentMistralAcpReconnectButton',
    signInStep1: 'admin.agentMistralAcpSignInStep1',
    signInOpenLink: 'admin.agentMistralAcpSignInOpenLink',
  },
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && typeof error.body.error === 'string' && error.body.error) return error.body.error
  return fallback
}

const MAX_EFFORT_UNLIMITED = '__all__'

function AdminAcpCard({
  runtime,
  view,
  onUpdate,
  onReplaceAll,
  onCheckStatus,
}: {
  runtime: AcpRuntimeId
  view: AcpConnectionView
  onUpdate: (next: AcpConnectionView) => void
  onReplaceAll: (next: Record<AcpRuntimeId, AcpConnectionView>) => void
  onCheckStatus: () => Promise<void>
}) {
  const t = useT()
  const copy = RUNTIME_COPY[runtime]
  const runtimeTitle = t(copy.title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [login, setLogin] = useState<AcpLoginStart | null>(null)
  const [code, setCode] = useState('')

  const onUpdateRef = useRef(onUpdate)
  useEffect(() => {
    onUpdateRef.current = onUpdate
  })

  // Auto-poll browser/device-auth sign-ins (Codex, Mistral Vibe) sequentially until approved.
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
        const result = await adminApi.completeAcpLogin(runtime, loginId)
        if (cancelled) return
        if ('pending' in result) {
          schedule()
          return
        }
        onUpdateRef.current(result)
        setLogin(null)
        setCode('')
      } catch (e) {
        if (cancelled) return
        setError(errorMessage(e, t('admin.saveFailed')))
        setLogin(null)
      }
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [login, runtime, t])

  async function run(action: () => Promise<AcpConnectionView>) {
    setBusy(true)
    setError(null)
    try {
      onUpdate(await action())
    } catch (e) {
      setError(errorMessage(e, t('admin.saveFailed')))
    } finally {
      setBusy(false)
    }
  }

  async function checkStatus() {
    setBusy(true)
    setError(null)
    try {
      await onCheckStatus()
    } finally {
      setBusy(false)
    }
  }

  async function makeDefault() {
    setBusy(true)
    setError(null)
    try {
      onReplaceAll(await adminApi.setDefaultAcp(runtime))
    } catch (e) {
      setError(errorMessage(e, t('admin.saveFailed')))
    } finally {
      setBusy(false)
    }
  }

  async function startLogin() {
    setBusy(true)
    setError(null)
    setCode('')
    try {
      const started = await adminApi.startAcpLogin(runtime)
      setLogin(started)
      if (!started.userCode) window.open(started.authUrl, '_blank', 'noopener')
    } catch (e) {
      setError(errorMessage(e, t('admin.saveFailed')))
    } finally {
      setBusy(false)
    }
  }

  async function completeLogin() {
    if (!login || !code.trim()) return
    setBusy(true)
    setError(null)
    try {
      const result = await adminApi.completeAcpLogin(runtime, login.loginId, code.trim())
      if ('pending' in result) return
      onUpdate(result)
      setLogin(null)
      setCode('')
    } catch (e) {
      setError(errorMessage(e, t('admin.saveFailed')))
    } finally {
      setBusy(false)
    }
  }

  async function cancelLogin() {
    setLogin(null)
    setCode('')
    await adminApi.cancelAcpLogin(runtime).catch(() => {})
  }

  const catalogModels = view.catalog?.models ?? []
  const allowedModelIds = (() => {
    if (view.allowedModels == null) return catalogModels.map((m) => m.id)
    const allowedSet = new Set(view.allowedModels)
    return catalogModels.filter((m) => allowedSet.has(m.id)).map((m) => m.id)
  })()
  const allowedModelSet = new Set(allowedModelIds)
  const allowedModels = catalogModels.filter((m) => allowedModelSet.has(m.id))
  const modelsBlocked = view.allowedModels != null && allowedModels.length === 0
  const defaultModelValue = allowedModelSet.has(view.model ?? '')
    ? view.model!
    : allowedModelSet.has(view.catalog?.model ?? '')
      ? view.catalog!.model
      : (allowedModels[0]?.id ?? '')

  const catalogEfforts = view.catalog?.efforts ?? []
  const maxEffortIndex = view.maxEffort ? catalogEfforts.findIndex((e) => e.id === view.maxEffort) : -1
  const maxEffortBlocked = !!view.maxEffort && catalogEfforts.length > 0 && maxEffortIndex < 0
  const maxEffortValue = !view.maxEffort
    ? MAX_EFFORT_UNLIMITED
    : maxEffortIndex >= 0
      ? catalogEfforts[maxEffortIndex]!.id
      : ''
  const allowedEfforts = !view.maxEffort
    ? catalogEfforts
    : maxEffortIndex >= 0
      ? catalogEfforts.slice(0, maxEffortIndex + 1)
      : []
  const allowedEffortSet = new Set(allowedEfforts.map((e) => e.id))
  const defaultEffortValue = allowedEffortSet.has(view.effort ?? '')
    ? view.effort!
    : allowedEffortSet.has(view.catalog?.effort ?? '')
      ? view.catalog!.effort!
      : (allowedEfforts[allowedEfforts.length - 1]?.id ?? '')
  const policyBlocked = modelsBlocked || maxEffortBlocked

  const statusBadge = !view.online
    ? t('admin.agentStatusOffline')
    : !view.catalog
      ? t('admin.agentStatusNotSignedIn')
      : !view.enabled
        ? t('admin.agentStatusOff')
        : policyBlocked
          ? t('admin.agentStatusPolicyBlocked')
          : t('admin.agentStatusReady')

  function updateAllowedModels(selected: string[]) {
    if (!view.catalog || selected.length === 0) return
    const selectedSet = new Set(selected)
    const ordered = catalogModels.filter((m) => selectedSet.has(m.id)).map((m) => m.id)
    if (ordered.length === 0) return
    const patch = ordered.length === catalogModels.length ? null : ordered
    void run(() => adminApi.updateAcp(runtime, { allowedModels: patch }))
  }

  return (
    <div className="flex flex-col gap-3">
      {error && <Callout tone="error">{error}</Callout>}
      {policyBlocked && (
        <Callout tone="error">{t('admin.agentPolicyBlockedCallout', { runtime: runtimeTitle })}</Callout>
      )}
      <SettingsCard>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <span>{runtimeTitle}</span>
            <Badge>{t('models.methodAcp')}</Badge>
            {view.isDefault && <Badge tone="brand">{t('admin.agentDefaultBadge')}</Badge>}
          </CardTitle>
          <CardDescription>{t(copy.description)}</CardDescription>
        </CardHeader>
        {!view.configured ? (
          <CardRow label={t('admin.agentStatusLabel')}>
            <span className="text-body text-ink-soft">{t(copy.notConfigured)}</span>
          </CardRow>
        ) : (
          <>
            <CardRow label={t('admin.agentStatusLabel')}>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={view.state === 'ready' ? 'brand' : undefined}>{statusBadge}</Badge>
                {view.online && view.maxConcurrent > 0 && (
                  <span className="text-caption text-ink-faint">
                    {t('admin.agentActiveRuns', { active: view.activeRuns, max: view.maxConcurrent })}
                  </span>
                )}
                {!view.online && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void checkStatus()}>
                    {t('admin.agentCheckStatusButton')}
                  </Button>
                )}
              </div>
            </CardRow>

            <CardRow label={t(copy.signInLabel)}>
              {login ? (
                <AcpLoginFlow
                  login={login}
                  code={code}
                  busy={busy}
                  showCancel
                  onCodeChange={setCode}
                  onComplete={() => void completeLogin()}
                  onCancel={() => void cancelLogin()}
                />
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" disabled={busy || !view.online} onClick={() => void startLogin()}>
                    {view.catalog ? t(copy.reconnectButton) : t(copy.signInButton)}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || !view.online}
                    onClick={() => void run(() => adminApi.refreshAcp(runtime))}
                  >
                    {t('admin.agentCheckExistingButton')}
                  </Button>
                  {view.catalog && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-accent-ink"
                      disabled={busy}
                      onClick={() => void run(() => adminApi.disconnectAcp(runtime))}
                    >
                      {t('admin.agentDisconnectButton')}
                    </Button>
                  )}
                </div>
              )}
            </CardRow>

            {view.catalog && (
              <>
                <CardRow label={t('admin.agentEnableLabel', { runtime: runtimeTitle })}>
                  <div className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-3">
                      <Switch
                        size="sm"
                        aria-label={t('admin.agentEnableLabel', { runtime: runtimeTitle })}
                        checked={view.enabled}
                        disabled={busy}
                        onCheckedChange={(enabled) => void run(() => adminApi.updateAcp(runtime, { enabled }))}
                      />
                      {view.enabled && !view.isDefault && (
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void makeDefault()}>
                          {t('admin.agentMakeDefaultButton')}
                        </Button>
                      )}
                    </div>
                    <span className="text-caption text-ink-faint">
                      {t('admin.agentEnableHint', { runtime: runtimeTitle })}
                    </span>
                  </div>
                </CardRow>

                {catalogModels.length > 0 && (
                  <CardRow label={t('admin.agentAllowedModelsLabel')}>
                    <div className="flex flex-col gap-2">
                      <ToggleChipMultiGroup
                        aria-label={`${runtimeTitle} ${t('admin.agentAllowedModelsLabel')}`}
                        value={allowedModelIds}
                        onValueChange={updateAllowedModels}
                        className="gap-2"
                      >
                        {catalogModels.map((option) => {
                          const checked = allowedModelSet.has(option.id)
                          const lastRemaining = checked && allowedModelIds.length <= 1
                          return (
                            <ToggleChipItem
                              key={option.id}
                              value={option.id}
                              size="sm"
                              disabled={busy || lastRemaining}
                              className="disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              {option.name}
                            </ToggleChipItem>
                          )
                        })}
                      </ToggleChipMultiGroup>
                      <span className="text-caption text-ink-faint">{t('admin.agentAllowedModelsHint')}</span>
                    </div>
                  </CardRow>
                )}

                {allowedModels.length > 0 && (
                  <CardRow
                    label={t('admin.agentDefaultModelLabel')}
                    control={
                      <Select
                        value={defaultModelValue}
                        disabled={busy}
                        onValueChange={(model) => void run(() => adminApi.updateAcp(runtime, { model }))}
                      >
                        <SelectTrigger aria-label={`${runtimeTitle} ${t('admin.agentDefaultModelLabel')}`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {allowedModels.map((option) => (
                            <SelectItem key={option.id} value={option.id}>
                              {option.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    }
                  />
                )}

                {catalogEfforts.length > 0 && (
                  <>
                    <CardRow
                      label={t('admin.agentMaxEffortLabel')}
                      control={
                        <Select
                          value={maxEffortValue}
                          disabled={busy}
                          onValueChange={(val) =>
                            void run(() =>
                              adminApi.updateAcp(runtime, {
                                maxEffort: val === MAX_EFFORT_UNLIMITED ? null : val,
                              }),
                            )
                          }
                        >
                          <SelectTrigger aria-label={`${runtimeTitle} ${t('admin.agentMaxEffortLabel')}`}>
                            <SelectValue placeholder={t('admin.agentMaxEffortUnavailable')} />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={MAX_EFFORT_UNLIMITED}>{t('admin.agentMaxEffortNoLimit')}</SelectItem>
                            {catalogEfforts.map((option) => (
                              <SelectItem key={option.id} value={option.id}>
                                {option.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      }
                    />

                    {allowedEfforts.length > 0 && (
                      <CardRow
                        label={t('admin.agentDefaultEffortLabel')}
                        control={
                          <Select
                            value={defaultEffortValue}
                            disabled={busy}
                            onValueChange={(effort) => void run(() => adminApi.updateAcp(runtime, { effort }))}
                          >
                            <SelectTrigger aria-label={`${runtimeTitle} ${t('admin.agentDefaultEffortLabel')}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {allowedEfforts.map((option) => (
                                <SelectItem key={option.id} value={option.id}>
                                  {option.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        }
                      />
                    )}
                  </>
                )}
              </>
            )}
          </>
        )}
      </SettingsCard>
    </div>
  )
}

/**
 * Admin → Doop Agent: instance-wide hosted ACP worker administration for
 * Antigravity, Claude Code (ACP), Codex (ACP), and Mistral Vibe (ACP).
 */
export function AdminAcp() {
  const t = useT()
  const [views, setViews] = useState<Record<AcpRuntimeId, AcpConnectionView> | null>(null)
  const [residentLimit, setResidentLimit] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const statusInFlightRef = useRef(false)

  const reloadViews = useCallback(async () => {
    if (statusInFlightRef.current) return
    statusInFlightRef.current = true
    try {
      const next = await adminApi.acp()
      setViews(next)
      setFailed(false)
    } catch {
      // Keep the current views on transient background refreshes.
    } finally {
      statusInFlightRef.current = false
    }
  }, [])

  useEffect(() => {
    adminApi
      .acp()
      .then(setViews)
      .catch(() => setFailed(true))
    api
      .agentAllowance()
      .then((allowance) => setResidentLimit(allowance.limit))
      .catch(() => {})
  }, [])

  useEffect(() => {
    const onFocus = () => {
      void reloadViews()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [reloadViews])

  const anyOffline = !!views && ACP_RUNTIMES.some((id) => views[id].configured && !views[id].online)
  useEffect(() => {
    if (!anyOffline) return
    let cancelled = false
    let timer: number | undefined
    const schedule = () => {
      if (cancelled) return
      timer = window.setTimeout(() => {
        void reloadViews().finally(() => {
          if (!cancelled) schedule()
        })
      }, 5000)
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [anyOffline, reloadViews])

  if (failed) return <p className="mt-7 text-copy text-ink-soft">{t('admin.agentLoadFailed')}</p>
  if (!views) return <p className="mt-7 text-copy text-ink-soft">{t('admin.loading')}</p>

  return (
    <div className="mt-4 flex flex-col gap-5">
      {residentLimit === 0 && <Callout>{t('admin.agentTaskLimitZeroCallout')}</Callout>}
      {ACP_RUNTIMES.map((runtime) => (
        <AdminAcpCard
          key={runtime}
          runtime={runtime}
          view={views[runtime]}
          onReplaceAll={setViews}
          onCheckStatus={reloadViews}
          onUpdate={(next) =>
            setViews((current) => {
              if (!current) return current
              const updated = { ...current, [runtime]: next }
              if (next.isDefault) {
                for (const id of ACP_RUNTIMES) {
                  if (id !== runtime && updated[id].isDefault) updated[id] = { ...updated[id], isDefault: false }
                }
              } else if (current[runtime].isDefault && !next.enabled) {
                const fallback = ACP_RUNTIMES.find((id) => id !== runtime && updated[id].enabled)
                if (fallback) updated[fallback] = { ...updated[fallback], isDefault: true }
              }
              return updated
            })
          }
        />
      ))}
    </div>
  )
}
