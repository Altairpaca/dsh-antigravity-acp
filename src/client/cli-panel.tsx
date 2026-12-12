import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import type {
  CliAuthStatus,
  CliInstallStage,
  CliInstallStatus,
  CliLoginPhase,
  CliStatusPayload,
} from '../shared/types.ts'
import {
  cancelCliLogin,
  decodeCliStatus,
  HttpError,
  request,
  startCliInstall,
  startCliLogin,
  submitCliLoginCode,
} from './requests.ts'
import type { TextKey, Translate } from './ui-copy.ts'

/**
 * The Antigravity CLI card in Settings → Connection.
 *
 * It reports what the Host observed about the official `agy` executable, offers
 * install/update from the official release, and drives the `agy login
 * --no-browser` flow: the exact sign-in URL agy printed, the authorization code
 * pasted back, then `agy login --status` confirmation by the Host. The card
 * never touches token material; the Host only forwards the URL and redacted
 * status, and the compliance note below states that contract.
 *
 * While an install or an interactive login is in flight the card polls the same
 * GET so progress survives closing/reopening Settings. When neither is active
 * it runs no timer at all.
 */

const CLI_POLL_MS = 1_000
const ACTIVE_LOGIN_PHASES: ReadonlySet<CliLoginPhase> = new Set(['starting', 'waiting-code', 'submitting', 'verifying'])
const STAGE_KEYS: Partial<Record<CliInstallStage, TextKey>> = {
  checking: 'cliStageChecking',
  downloading: 'cliStageDownloading',
  verifying: 'cliStageVerifying',
  extracting: 'cliStageExtracting',
  installing: 'cliStageInstalling',
  done: 'cliStageDone',
  failed: 'cliStageFailed',
}
/** Known Host error codes, mapped to their localized sentence. */
const CLI_ERROR_KEYS: Readonly<Record<string, TextKey>> = {
  CLI_NOT_FOUND: 'cliErrNotFound',
  CLI_VERSION_FAILED: 'cliErrVersion',
  CLI_STATUS_FAILED: 'cliErrStatus',
  CLI_RELEASE_FETCH_FAILED: 'cliErrRelease',
  CLI_PLATFORM_UNSUPPORTED: 'cliErrPlatform',
  CLI_DOWNLOAD_FAILED: 'cliErrDownload',
  CLI_CHECKSUM_MISMATCH: 'cliErrChecksum',
  CLI_EXTRACT_FAILED: 'cliErrExtract',
  CLI_INSTALL_FAILED: 'cliInstallFailed',
  CLI_INSTALL_IN_PROGRESS: 'cliInstallBusy',
  CLI_TARGET_UNWRITABLE: 'cliErrUnwritable',
  LOGIN_START_FAILED: 'cliErrLoginStart',
  LOGIN_CODE_INVALID: 'cliErrLoginCode',
  LOGIN_NOT_WAITING_CODE: 'cliErrLoginNotWaiting',
  LOGIN_FAILED: 'cliLoginFailed',
  LOGIN_VERIFY_FAILED: 'cliErrLoginVerify',
  LOGIN_TIMEOUT: 'cliLoginTimeout',
  LOGIN_CANCELLED: 'cliLoginCancelled',
}

type Busy = 'install' | 'login' | 'code' | 'cancel' | null
interface ActionFailure { readonly code: string | null }

function errorText(t: Translate, code: string | null, fallback: TextKey): string {
  const key = code === null ? undefined : CLI_ERROR_KEYS[code]
  return t(key ?? fallback)
}

/** Bytes as megabytes with one decimal — the only unit the Host reports in. */
function megabytes(bytes: number): string {
  return (bytes / 1_048_576).toFixed(1)
}

function downloadedText(t: Translate, install: CliInstallStatus): string {
  const downloaded = megabytes(install.receivedBytes)
  return install.totalBytes === null
    ? t('cliInstallProgress', { downloaded })
    : t('cliInstallDownloaded', { downloaded, total: megabytes(install.totalBytes) })
}

function downloadPercent(install: CliInstallStatus): number {
  if (install.totalBytes === null || install.totalBytes <= 0) return 0
  return Math.max(0, Math.min(100, Math.round(install.receivedBytes / install.totalBytes * 100)))
}

function authText(t: Translate, auth: CliAuthStatus): string {
  if (auth.signedIn === true) {
    return auth.account === null ? t('cliSignedIn') : t('cliSignedInAs', { account: auth.account, method: auth.method ?? t('unknown') })
  }
  return auth.signedIn === false ? t('cliNotSignedIn') : t('cliAuthUnknown')
}

function failureOf(error: unknown): ActionFailure {
  return { code: error instanceof HttpError ? error.code : null }
}

export function CliPanel({ t }: { t: Translate }) {
  const ids = useId()
  const [snapshot, setSnapshot] = useState<CliStatusPayload>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState<Busy>(null)
  const [installFailure, setInstallFailure] = useState<ActionFailure | null>(null)
  const [loginFailure, setLoginFailure] = useState<ActionFailure | null>(null)
  const [code, setCode] = useState('')
  const [copied, setCopied] = useState(false)
  const alive = useRef(true)
  const inFlight = useRef(false)
  const urlInput = useRef<HTMLInputElement>(null)
  const codeInput = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    try {
      const next = decodeCliStatus(await request('cli-status'))
      if (!alive.current) return
      setSnapshot(next)
      setLoadFailed(false)
    } catch {
      if (alive.current) setLoadFailed(true)
    } finally {
      inFlight.current = false
    }
  }, [])

  const merge = useCallback((patch: Partial<CliStatusPayload>) => {
    setSnapshot(previous => previous === undefined ? previous : { ...previous, ...patch })
  }, [])

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  // One read on mount; polling below only exists while work is in flight.
  useEffect(() => {
    void load()
  }, [load])

  const installActive = snapshot?.install.active === true
  const loginActive = snapshot !== undefined && ACTIVE_LOGIN_PHASES.has(snapshot.login.phase)
  useEffect(() => {
    if (!installActive && !loginActive) return
    if (typeof setInterval !== 'function') return
    const timer = setInterval(() => { void load() }, CLI_POLL_MS)
    return () => clearInterval(timer)
  }, [installActive, loginActive, load])

  const waitingCode = snapshot?.login.phase === 'waiting-code'
  useEffect(() => {
    if (waitingCode) codeInput.current?.focus()
    else setCopied(false)
  }, [waitingCode])

  const installCli = async () => {
    if (busy !== null) return
    setBusy('install')
    setInstallFailure(null)
    try {
      merge(await startCliInstall())
    } catch (error) {
      setInstallFailure(failureOf(error))
      // A 409 means another install is already running: pick its progress up.
      void load()
    } finally {
      setBusy(null)
    }
  }

  const startLogin = async () => {
    if (busy !== null) return
    setBusy('login')
    setLoginFailure(null)
    setCode('')
    setCopied(false)
    try {
      merge(await startCliLogin())
    } catch (error) {
      setLoginFailure(failureOf(error))
    } finally {
      setBusy(null)
    }
  }

  const submitCode = async () => {
    const trimmed = code.trim()
    if (busy !== null || trimmed === '') return
    setBusy('code')
    setLoginFailure(null)
    try {
      merge(await submitCliLoginCode(trimmed))
      setCode('')
    } catch (error) {
      setLoginFailure(failureOf(error))
    } finally {
      setBusy(null)
    }
  }

  const cancelLogin = async () => {
    if (busy !== null) return
    setBusy('cancel')
    setLoginFailure(null)
    try {
      merge(await cancelCliLogin())
    } catch (error) {
      setLoginFailure(failureOf(error))
    } finally {
      setBusy(null)
    }
  }

  const openUrl = () => {
    const url = snapshot?.login.url
    if (url === null || url === undefined) return
    try {
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, '_blank', 'noopener,noreferrer')
      }
    } catch { /* a popup blocker refuses; the read-only URL stays selectable */ }
  }

  const copyUrl = async () => {
    const url = snapshot?.login.url
    if (url === null || url === undefined) return
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
        await navigator.clipboard.writeText(url)
        setCopied(true)
        return
      }
    } catch { /* clipboard permission refused: fall back to selecting the field */ }
    const input = urlInput.current
    if (input !== null) {
      input.focus()
      input.select()
    }
  }

  const binary = snapshot?.binary
  const release = snapshot?.release
  const platform = snapshot?.platform
  const auth = snapshot?.auth
  const login = snapshot?.login

  if (snapshot === undefined) {
    return <section className="agy-settings-box agy-settings-stack agy-cli-card" data-agy-cli="true" aria-label={t('cliTitle')}>
      <h3>{t('cliTitle')}</h3>
      {loadFailed
        ? <>
          <p role="alert">{t('cliLoadFailed')}</p>
          <div className="agy-cli-actions">
            <button type="button" onClick={() => { setLoadFailed(false); void load() }}>{t('retry')}</button>
          </div>
        </>
        : <p role="status" className="agy-muted">{t('loading')}</p>}
    </section>
  }

  const install = snapshot.install
  const installBusy = installActive || busy === 'install'
  const stageKey = install === undefined ? undefined : STAGE_KEYS[install.stage]
  const downloaded = install === undefined ? '' : megabytes(install.receivedBytes)
  const percent = install === undefined ? 0 : downloadPercent(install)
  const installLabel = binary?.available !== true
    ? t('cliInstall')
    : release?.updateAvailable === true
      ? t('cliUpdate', { version: release.latestVersion ?? t('unknown') })
      : t('cliReinstall')
  const installDisabled = platform?.installable === false || installBusy || busy !== null
  const installError = installFailure ?? (install !== undefined && (install.stage === 'failed' || install.errorCode !== null)
    ? { code: install.errorCode }
    : null)
  const loginCanStart = login !== undefined && loginFailure === null
    && (login.phase === 'idle' || login.phase === 'succeeded')
  const loginBlocked = binary?.available !== true

  return <section className="agy-settings-box agy-settings-stack agy-cli-card" data-agy-cli="true" aria-label={t('cliTitle')}>
    <div className="agy-settings-row agy-settings-heading">
      <h3>{t('cliTitle')}</h3>
      <button type="button" disabled={busy !== null} onClick={() => { void load() }}>{t('cliRefresh')}</button>
    </div>

    <section className="agy-cli-section" data-agy-cli-install="true" aria-label={t('cliSectionInstall')}>
      <h4>{t('cliSectionInstall')}</h4>
      <dl className="agy-settings-facts agy-cli-facts">
        <div>
          <dt>{t('cliPath')}</dt>
          <dd>{binary?.path || t('cliNotInstalled')}</dd>
        </div>
        <div>
          <dt>{t('cliVersion')}</dt>
          <dd>{binary?.available === true ? binary.version ?? t('unknown') : t('cliNotInstalled')}</dd>
        </div>
        <div>
          <dt>{t('cliLatest')}</dt>
          <dd>
            {release?.latestVersion ?? t('unknown')}
            {binary?.available === true && release?.updateAvailable === false && <span className="agy-cli-up-to-date"> {t('cliUpToDate')}</span>}
          </dd>
        </div>
      </dl>
      <div className="agy-cli-actions">
        <button type="button" disabled={installDisabled} onClick={() => void installCli()}>
          {installBusy ? t('cliInstallBusy') : installLabel}
        </button>
        {platform?.installable === false && <span className="agy-cli-note">{t('cliInstallUnsupported')}</span>}
      </div>
      {installActive && install !== undefined && <>
        <div className="agy-cli-progress" role="status" data-agy-cli-progress="true">
          <div className="agy-cli-progress-meta">
            <span>{stageKey === undefined ? t('cliInstallBusy') : t(stageKey)}</span>
            {install.stage === 'downloading' && <span className="agy-cli-progress-bytes">{downloadedText(t, install)}</span>}
          </div>
          {install.totalBytes !== null && install.totalBytes > 0 && (
            <div className="agy-cli-progress-track" role="progressbar" aria-label={t('cliInstallProgress', { downloaded })}
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
              <span className="agy-cli-progress-fill" style={{ width: `${percent}%` }} />
            </div>
          )}
        </div>
      </>}
      {!installActive && install.stage === 'done' && (
        <p role="status" className="agy-cli-done">
          {t('cliInstallDone', { version: install.toVersion ?? binary?.version ?? release?.latestVersion ?? t('unknown') })}
        </p>
      )}
      {!installActive && install.stage === 'failed' && <p role="status">{t('cliStageFailed')}</p>}
      {installError !== null && (
        <p role="alert" className="agy-cli-error">
          {errorText(t, installError.code, 'cliInstallFailed')}
          {installError.code !== null && <> <code>{installError.code}</code></>}
        </p>
      )}
    </section>

    <section className="agy-cli-section" data-agy-cli-login="true" aria-label={t('cliSectionLogin')}>
      <h4>{t('cliSectionLogin')}</h4>
      {auth !== undefined && <p role="status" className="agy-cli-auth" data-signed-in={auth.signedIn === null ? 'unknown' : String(auth.signedIn)}>
        {authText(t, auth)}
      </p>}
      {loginBlocked && <p className="agy-muted">{t('cliInstallFirst')}</p>}
      {loginFailure !== null && (
        <p role="alert" className="agy-cli-error">
          {errorText(t, loginFailure.code, 'cliLoginFailed')}
          {loginFailure.code !== null && <> <code>{loginFailure.code}</code></>}
        </p>
      )}
      {login?.phase === 'starting' && <p role="status">{t('cliLoginStarting')}</p>}
      {login?.phase === 'submitting' && <p role="status">{t('cliLoginSubmitting')}</p>}
      {login?.phase === 'verifying' && <p role="status">{t('cliLoginVerifying')}</p>}
      {login?.phase === 'waiting-code' && <>
        <p>{t('cliLoginWaitingCode')}</p>
        <div className="agy-cli-url-field">
          <label className="agy-cli-url-label" htmlFor={`${ids}-url`}>{t('cliLoginUrl')}</label>
          <input id={`${ids}-url`} ref={urlInput} className="agy-cli-url" type="text" readOnly
            value={login.url ?? ''} aria-label={t('cliLoginUrl')}
            onFocus={event => event.currentTarget.select()} />
          <div className="agy-cli-url-actions">
            <button type="button" disabled={!login.url} onClick={openUrl}>{t('cliOpenBrowser')}</button>
            <button type="button" disabled={!login.url} onClick={() => void copyUrl()}>
              {copied ? t('cliCopied') : t('cliCopyUrl')}
            </button>
          </div>
        </div>
        <div className="agy-cli-code-row">
          <label className="agy-cli-code-label" htmlFor={`${ids}-code`}>{t('cliLoginCode')}</label>
          <input id={`${ids}-code`} ref={codeInput} className="agy-cli-code" type="text" spellCheck={false} autoComplete="off"
            placeholder={t('cliLoginCodePlaceholder')} aria-label={t('cliLoginCode')}
            value={code} disabled={busy !== null}
            onChange={event => setCode(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void submitCode()
              }
            }} />
          <button type="button" disabled={busy !== null || code.trim() === ''} onClick={() => void submitCode()}>
            {t('cliSubmitCode')}
          </button>
        </div>
        <div className="agy-cli-actions">
          <button type="button" disabled={busy !== null} onClick={() => void cancelLogin()}>{t('cliCancel')}</button>
        </div>
      </>}
      {login?.phase === 'succeeded' && <p role="status" className="agy-cli-success">
        {t('cliLoginSucceeded')}
        {login.account !== null && <> <span className="agy-muted">{login.account}</span></>}
      </p>}
      {login?.phase === 'failed' && <p role="alert" className="agy-cli-error">
        {errorText(t, login.errorCode, 'cliLoginFailed')}
        {login.errorCode !== null && <> <code>{login.errorCode}</code></>}
      </p>}
      {login?.phase === 'cancelled' && <p role="alert" className="agy-cli-error">{t('cliLoginCancelled')}</p>}
      {loginCanStart && <div className="agy-cli-actions">
        <button type="button" disabled={loginBlocked || busy !== null} onClick={() => void startLogin()}>{t('cliLogin')}</button>
      </div>}
      {(loginFailure !== null || login?.phase === 'failed' || login?.phase === 'cancelled') && <div className="agy-cli-actions">
        <button type="button" disabled={loginBlocked || busy !== null} onClick={() => void startLogin()}>{t('cliRetryLogin')}</button>
      </div>}
      {login?.message !== null && login?.message !== undefined && login.phase !== 'idle' && (
        <small className="agy-muted agy-cli-message">{login.message}</small>
      )}
    </section>

    <small className="agy-muted agy-cli-compliance">{t('cliCompliance')}</small>
  </section>
}
