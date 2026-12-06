import React, { useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { PROVIDER_ID } from '../shared/constants.ts'
import { LoadState, ModeOptions, PreSessionPanel, SaveFeedback } from './pre-session-panel.tsx'
import { decodeCatalog, HttpError, isMode, post, record, useResource, type CatalogStatus } from './requests.ts'
import type { TextKey, Translate } from './ui-copy.ts'

interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}
interface FormSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: Record<string, unknown> | undefined
  revision: number | undefined
  writable: boolean
}
type FieldValue = string | number | boolean
type Operation = { op: 'set'; path: readonly string[]; value: FieldValue }
interface ConfigForm extends SnapshotSource<FormSnapshot> {
  mutate(ops: readonly Operation[], expectedRevision: number): Promise<boolean>
}
export interface ConfigForms {
  get(id: string): ConfigForm
  describe(): SnapshotSource<{ error: string | null }> & { ensure(): Promise<void> }
}
interface SessionRow {
  id: string
  blank: boolean
  retainedBy: Readonly<{ mainView?: number }>
}
interface SessionListState { byId: Record<string, SessionRow> }
export interface Sessions {
  binding(id: string): { session: { projections: { faceOf(key: string): SnapshotSource<unknown> } } } | undefined
}
export interface SettingsSectionProps {
  t: Translate
  useSessions: <T>(selector: (state: SessionListState) => T) => T
  configForms?: ConfigForms
  sessions?: Sessions
}
const emptySubscribe = () => () => {}
const emptySnapshot = () => undefined
function useSnapshot<T>(source?: SnapshotSource<T>) {
  return useSyncExternalStore(source ? cb => source.subscribe(cb) : emptySubscribe,
    source ? () => source.getSnapshot() : emptySnapshot, emptySnapshot)
}

/** A background or ambiguously retained session must never become the settings target. */
function selectMain({ byId }: SessionListState): SessionRow | undefined {
  const rows = Object.values(byId).filter(row => (row.retainedBy.mainView ?? 0) > 0)
  return rows.length === 1 ? rows[0] : undefined
}
const tabs = ['connection', 'currentSession', 'subagents', 'advanced'] as const
type Tab = typeof tabs[number]
const statuses = { idle: 'catalogIdle', refreshing: 'catalogBusy', ready: 'catalogReady', stale: 'catalogStale', unavailable: 'catalogUnavailable' } as const

function date(timestamp: number | null, unknown: string) {
  if (timestamp === null) return unknown
  const value = new Date(timestamp)
  return <time dateTime={value.toISOString()}>{value.toLocaleString()}</time>
}

function Catalog({ catalog, refreshing, failed, retry, denied, t }: {
  catalog?: CatalogStatus; refreshing: boolean; failed?: boolean; retry: () => void; denied: boolean; t: Translate
}) {
  return <section className="agy-settings-box agy-settings-stack">
    <div className="agy-settings-row agy-settings-heading">
      <h3>{t('connection')}</h3>
      <button type="button" disabled={denied || refreshing || !(catalog || failed)} onClick={retry}>{t(!denied && (failed || catalog?.status === 'unavailable') ? 'retry' : 'refresh')}</button>
    </div>
    {!catalog && !failed && <p role="status">{t(refreshing ? 'catalogBusy' : 'loading')}</p>}
    {failed && <p role="alert">{t('loadFailed')}</p>}
    {catalog && <>
      <p role="status" className="agy-settings-badge" data-state={refreshing ? 'refreshing' : catalog.status}>{t(statuses[refreshing ? 'refreshing' : catalog.status])}</p>
      <dl className="agy-settings-facts">
        <div><dt>{t('cliVersion')}</dt><dd>{catalog.cliVersion ?? t('unknown')}</dd></div>
        <div><dt>{t('catalogSource')}</dt><dd>{catalog.source ? t(catalog.source === 'acp' ? 'sourceAcp' : 'sourceSnapshot') : t('unknown')}</dd></div>
        <div><dt>{t('checkedAt')}</dt><dd>{date(catalog.checkedAt, t('unknown'))}</dd></div>
        <div><dt>{t('updatedAt')}</dt><dd>{date(catalog.updatedAt, t('unknown'))}</dd></div>
        <div><dt>{t('defaultModel')}</dt><dd>{catalog.defaultModel?.name ?? t('unknown')}</dd></div>
      </dl>
      {catalog.models.length ? <details><summary>{t('modelList')}</summary>
        <ul className="agy-settings-models">{catalog.models.map(model => <li key={model.id}>{model.name} <code>{model.id}</code></li>)}</ul>
      </details> : <p className="agy-muted">{t('noModels')}</p>}
    </>}
  </section>
}

interface ProfileDraft { revision: number; fields: Record<string, FieldValue> }
const fields = {
  binaryPath: 'binaryPath', discoveryWorkspace: 'discoveryWorkspace', requestTimeoutMs: 'requestTimeoutMs',
  stopGraceMs: 'stopGraceMs', sandbox: 'sandbox', defaultMode: 'defaultMode', subagentRoute: 'subagentRoute',
  enableMcpGateway: 'enableMcpGateway', enablePromptAppend: 'enablePromptAppend',
} as const satisfies Record<string, TextKey>
type Field = keyof typeof fields

export function SettingsSection({ t, configForms, useSessions, sessions }: SettingsSectionProps) {
  const id = useId()
  const [tab, setTab] = useState<Tab>('connection')
  const [visitedSession, setVisitedSession] = useState(false)
  const tabButtons = useRef<Array<HTMLButtonElement | null>>([])
  const selectTab = (next: Tab) => {
    setTab(next)
    if (next === 'currentSession') setVisitedSession(true)
  }
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : undefined
    if (next === undefined) return
    event.preventDefault()
    selectTab(tabs[next]!)
    tabButtons.current[next]?.focus()
  }

  const loadedCatalog = useResource('catalog-status', decodeCatalog)
  const [refreshed, setRefreshed] = useState<CatalogStatus>()
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const [refreshDenied, setRefreshDenied] = useState(false)
  const catalog = refreshFailed ? undefined : refreshed ?? loadedCatalog.data
  const denied = refreshDenied || loadedCatalog.status === 401 || loadedCatalog.status === 403
  const refresh = async () => {
    if (refreshing || denied) return
    if (!loadedCatalog.data) { loadedCatalog.retry(); return }
    setRefreshing(true)
    setRefreshFailed(false)
    try { setRefreshed(decodeCatalog(await post('catalog-refresh', {}))) }
    catch (error) {
      setRefreshDenied(error instanceof HttpError && (error.status === 401 || error.status === 403))
      setRefreshFailed(true)
    }
    finally { setRefreshing(false) }
  }

  const form = configForms?.get('antigravity')
  const describe = configForms?.describe()
  const snapshot = useSnapshot(form)
  const mirror = useSnapshot(describe)
  const [draft, setDraft] = useState<ProfileDraft>()
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  const [confirmSandbox, setConfirmSandbox] = useState(false)
  const profile = snapshot?.status === 'ready' ? snapshot.value : undefined
  const stale = draft !== undefined && snapshot?.revision !== draft.revision
  const writable = !!profile && snapshot?.writable === true && typeof snapshot.revision === 'number' && !stale && saveStatus !== 'saving'
  const value = (key: Field) => draft?.fields[key] ?? profile?.[key]
  const change = (field: Field, next: FieldValue) => {
    if (!writable || typeof snapshot?.revision !== 'number') return
    const revision = snapshot.revision
    setDraft(before => {
      const changed = { ...before?.fields }
      if (next === profile?.[field]) delete changed[field]
      else changed[field] = next
      return Object.keys(changed).length ? { revision: before?.revision ?? revision, fields: changed } : undefined
    })
    if (field === 'sandbox') setConfirmSandbox(false)
    setSaveStatus('idle')
  }
  const requiresConfirmation = draft?.fields.sandbox === false
  const discard = () => { setDraft(undefined); setConfirmSandbox(false); setSaveStatus('idle') }
  const save = async () => {
    if (!form || !draft || !writable || (requiresConfirmation && !confirmSandbox)) return
    setSaveStatus('saving')
    try {
      const ops = Object.entries(draft.fields).map(([key, value]): Operation => ({ op: 'set', path: [key], value }))
      if (await form.mutate(ops, draft.revision) !== true) throw new Error('Profile write refused')
      discard()
      setSaveStatus('saved')
    } catch { setSaveStatus('failed') }
  }
  const field = (key: Field, kind: 'text' | 'number' | 'checkbox' | 'mode', hint?: TextKey): ReactNode => {
    const current = value(key)
    if (current === undefined) return null
    if (kind === 'checkbox') return <label className="agy-settings-check">
      <input type="checkbox" checked={current === true} disabled={!writable} onChange={e => change(key, e.target.checked)} /> {t(fields[key])}
    </label>
    return <label className="agy-settings-field">
      <span>{t(fields[key])}{hint && <small>{t(hint)}</small>}</span>
      {kind === 'mode' ? <select value={isMode(current) ? current : ''} disabled={!writable} onChange={e => change(key, e.target.value)}><ModeOptions t={t} /></select>
        : <input type={kind} min={kind === 'number' ? 1 : undefined} value={typeof current === 'number' || typeof current === 'string' ? current : ''}
          disabled={!writable} onChange={e => change(key, kind === 'number' && Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : e.target.value)} />}
    </label>
  }
  const profileGroup = (children: ReactNode) => <section className="agy-settings-box agy-settings-stack">
    <h3>{t('profileSettings')}</h3>
    <p className="agy-muted">{t('profileHint')}</p>
    {!profile ? (snapshot?.status === 'loading'
      ? <LoadState failed={!!mirror?.error} retry={() => { void describe?.ensure().catch(() => {}) }} t={t} />
      : <p>{t('profileUnknown')}</p>) : <>
      {!snapshot?.writable && <p className="agy-muted">{t('profileReadOnly')}</p>}
      {children}
    </>}
  </section>

  const selected = useSessions(selectMain)
  const projection = useSnapshot(selected && sessions?.binding(selected.id)?.session.projections.faceOf('modelSelection') || undefined)
  const selection = record(projection) ? projection.next ?? projection.lastUsed : undefined
  const provider = record(selection) && typeof selection.provider === 'string' ? selection.provider : undefined
  const validFields = (['requestTimeoutMs', 'stopGraceMs'] as const).every(key => draft?.fields[key] === undefined
    || (typeof draft.fields[key] === 'number' && Number.isSafeInteger(draft.fields[key]) && draft.fields[key] > 0))

  const panelContent: Record<Tab, ReactNode> = {
    connection: <><Catalog catalog={catalog} refreshing={refreshing} failed={refreshFailed || (!catalog && loadedCatalog.failed)} retry={() => void refresh()} denied={denied} t={t} />
      {profileGroup(field('binaryPath', 'text'))}</>,
    currentSession: <>{visitedSession && (selected && provider === PROVIDER_ID
      ? <PreSessionPanel key={`${selected.id}:${selected.blank}`} sessionId={selected.id} blank={selected.blank} t={t} />
      : <p>{t(!selected ? 'noSession' : provider ? 'otherProvider' : 'providerUnknown')}</p>)}
      {profileGroup(<>{field('defaultMode', 'mode')}{field('enableMcpGateway', 'checkbox')}{field('enablePromptAppend', 'checkbox')}</>)}</>,
    subagents: <>
      <section className="agy-settings-box agy-settings-stack"><h3>{t('dshToAgy')}</h3>
        <p>{t('subagentTool')}</p>
        <p className="agy-muted">{t('teamUnavailable')}</p>
      </section>
      <section className="agy-settings-box agy-settings-stack"><h3>{t('agyToDsh')}</h3><p>{t('bridgePermissions')}</p></section>
      {profileGroup(field('subagentRoute', 'text', 'subagentRouteHint'))}
    </>,
    advanced: <>
      {profileGroup(<>{field('discoveryWorkspace', 'text')}{field('requestTimeoutMs', 'number')}{field('stopGraceMs', 'number')}{field('sandbox', 'checkbox')}
        <dl className="agy-settings-facts">
          {typeof profile?.autoApproveTools === 'boolean' && <div><dt>{t('autoApproveTools')}</dt><dd>{t(profile.autoApproveTools ? 'approvalBypassed' : 'approvalNative')}</dd></div>}
          {typeof profile?.allowNonLocalhost === 'boolean' && <div><dt>{t('allowNonLocalhost')}</dt><dd>{t(profile.allowNonLocalhost ? 'allowed' : 'notAllowed')}</dd></div>}
          {typeof profile?.mcpGatewayAllowWrite === 'boolean' && <div><dt>{t('allowMcpWrites')}</dt><dd>{t(profile.mcpGatewayAllowWrite ? 'allowed' : 'notAllowed')}</dd></div>}
        </dl>
      </>)}
      <details className="agy-settings-box"><summary>{t('diagnostics')}</summary>
        <p className="agy-muted">{t('diagnosticsHint')}</p>
        {catalog?.errorCode ? <p>{t('errorCode')}: <code>{catalog.errorCode}</code></p> : <p>{t(catalog ? 'noErrors' : loadedCatalog.failed || refreshFailed ? 'loadFailed' : 'loading')}</p>}
      </details>
    </>,
  }

  return <section className="agy-settings" data-agy-settings="true" aria-labelledby={`${id}-title`}>
    <h2 id={`${id}-title`}>{t('title')}</h2>
    <div className="agy-settings-tabs" role="tablist" aria-label={t('tabs')}>
      {tabs.map((item, index) => <button type="button" key={item} id={`${id}-${item}-tab`} role="tab" ref={node => { tabButtons.current[index] = node }}
        aria-controls={`${id}-${item}-panel`} aria-selected={tab === item} tabIndex={tab === item ? 0 : -1}
        onClick={() => selectTab(item)} onKeyDown={event => onTabKeyDown(event, index)}>{t(item)}</button>)}
    </div>
    {tabs.map(item => <div key={item} className="agy-settings-stack" id={`${id}-${item}-panel`} role="tabpanel"
      aria-labelledby={`${id}-${item}-tab`} hidden={tab !== item} tabIndex={tab === item ? 0 : -1}>
      {(tab === item || item === 'currentSession' && visitedSession) && panelContent[item]}
    </div>)}
    {(draft || saveStatus !== 'idle') && <div className="agy-settings-box agy-settings-stack">
      {stale && <p role="alert">{t('profileStale')}</p>}
      {requiresConfirmation && !stale && <>
        <p>{t('sandboxWarning')}</p>
        <label className="agy-settings-check"><input type="checkbox" checked={confirmSandbox} disabled={!writable}
          onChange={e => setConfirmSandbox(e.target.checked)} /> {t('confirmSandbox')}</label>
      </>}
      <div className="agy-settings-row">
        {draft && <><button type="button" disabled={!writable || !validFields || requiresConfirmation && !confirmSandbox} onClick={() => void save()}>{t('saveSettings')}</button>
          <button type="button" disabled={saveStatus === 'saving'} onClick={discard}>{t('discard')}</button></>}
        <SaveFeedback status={saveStatus} success="settingsSaved" dirty={!!draft} t={t} />
      </div>
    </div>}
  </section>
}
