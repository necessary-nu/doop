import type { AcpLoginStart } from '../../shared/acp'
import { useT } from '../lib/i18n'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { CodeBlock } from './ui/code-block'
import { Dot } from './ui/dot'
import { Input } from './ui/input'

const acpSteps =
  'mb-3 ml-[18px] mt-[10px] list-decimal text-body/5.25 text-ink-soft [&_code]:font-mono [&_code]:text-label'
const acpWaiting = 'mt-[10px] flex items-center gap-[9px] text-body text-ink-soft'
const acpActions = 'mt-3 flex items-center gap-[10px] max-md:flex-col max-md:items-stretch'
const acpInput =
  'rounded-pill border-ink px-3 py-[10px] font-mono focus:ring-0 aria-invalid:border-accent-ink md:text-label'
const rowBtn = 'max-md:justify-center'

/**
 * Shared sign-in flow for hosted ACP runtimes, matching the OAuth & device-code
 * UX of ChatGPT and Le Chat in ModelAccount.tsx:
 * - Browser sign-in without a code (Mistral Vibe): opens sign-in tab and polls.
 * - Device-code sign-in (Codex): shows copyable CodeBlock + Open verification page and polls.
 * - Code/redirect paste (Antigravity, Claude Code): opens sign-in tab and focuses the paste input.
 */
export function AcpLoginFlow({
  login,
  code,
  busy,
  showCancel = false,
  onCodeChange,
  onComplete,
  onCancel,
}: {
  login: AcpLoginStart
  code: string
  busy: boolean
  showCancel?: boolean
  onCodeChange: (value: string) => void
  onComplete: () => void
  onCancel: () => void
}) {
  const t = useT()

  if (login.mode === 'browser' && login.userCode) {
    return (
      <>
        <ol className={acpSteps}>
          <li>{t('models.acpDeviceCodeStep')}</li>
        </ol>
        <CodeBlock text={login.userCode} />
        <p className={acpWaiting}>
          <Dot className="animate-[arrival-pulse_1.6s_ease-in-out_infinite] bg-brand" /> {t('models.waitingApproval')}
        </p>
        <div className={acpActions}>
          <Button asChild variant="primary" className={rowBtn}>
            <a href={login.authUrl} target="_blank" rel="noreferrer noopener">
              {t('models.openVerificationPage')}
            </a>
          </Button>
          {showCancel && (
            <Button variant="ghost" className={rowBtn} disabled={busy} onClick={onCancel}>
              {t('common.cancel')}
            </Button>
          )}
        </div>
      </>
    )
  }

  if (login.mode === 'browser') {
    return (
      <>
        <p className={cn(acpWaiting, 'mt-0')}>
          <Dot className="animate-[arrival-pulse_1.6s_ease-in-out_infinite] bg-brand" /> {t('models.waitingOtherTab')}
        </p>
        <div className={acpActions}>
          <Button asChild variant="ghost" className={rowBtn}>
            <a href={login.authUrl} target="_blank" rel="noreferrer noopener">
              {t('models.reopenSignIn')}
            </a>
          </Button>
          {showCancel && (
            <Button variant="ghost" className={rowBtn} disabled={busy} onClick={onCancel}>
              {t('common.cancel')}
            </Button>
          )}
        </div>
      </>
    )
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!busy && code.trim()) onComplete()
      }}
    >
      <ol className={acpSteps}>
        <li>{t('models.pasteStep1')}</li>
        <li>{t('models.acpSignInStep2')}</li>
      </ol>
      <Input
        className={acpInput}
        value={code}
        onChange={(e) => onCodeChange(e.target.value)}
        placeholder={t('models.acpSignInPlaceholder')}
        disabled={busy}
        autoFocus
        spellCheck={false}
      />
      <div className={acpActions}>
        <Button type="submit" variant="primary" className={rowBtn} disabled={busy || !code.trim()}>
          {busy ? t('models.connecting') : t('models.finishConnecting')}
        </Button>
        <Button asChild variant="ghost" className={rowBtn}>
          <a href={login.authUrl} target="_blank" rel="noreferrer noopener">
            {t('models.reopenSignIn')}
          </a>
        </Button>
        {showCancel && (
          <Button type="button" variant="ghost" className={rowBtn} disabled={busy} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        )}
      </div>
    </form>
  )
}
