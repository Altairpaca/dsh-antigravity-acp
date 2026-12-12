import React, { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { PROVIDER_ID, type AcpMode } from '../shared/constants.ts'
import {
  CONFIG_FIELDS,
  EFFECT_LABELS,
  configFieldsOf,
  type ConfigEffect,
  type ConfigFieldMeta,
  type ConfigGroup,
} from '../shared/config-meta.ts'
import type {
  PermissionApproval,
  PermissionStatus,
  SessionPermissionOverride,
  UsageQuotaBucket,
  UsageQuotaStatus,
} from '../shared/types.ts'
import { CliPanel } from './cli-panel.tsx'
import { LoadState, ModeOptions, PreSessionPanel, SaveFeedback } from './pre-session-panel.tsx'
import {
  decodeCatalog,
  decodeModels,
  decodePermission,
  decodeSessionInfo,
  decodeUsageQuota,
  HttpError,
  isMode,
  post,
  record,
  useResource,
  type CatalogStatus,
  type ModelsCatalog,
} from './requests.ts'
import { modeLabels, type TextKey, type Translate } from './ui-copy.ts'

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
export type JsonValue = string | number | boolean | readonly string[] | Readonly<Record<string, string>>
type Operation = { op: 'set'; path: readonly string[]; value: JsonValue }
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
  useSessions?: <T>(selector: (state: SessionListState) => T) => T
  configForms?: ConfigForms
  sessions?: Sessions
  embedded?: boolean
}
type SaveStatus = 'idle' | 'saving' | 'saved' | 'failed'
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
const tabs = ['connection', 'defaults', 'currentSession', 'subagents', 'advanced'] as const
type Tab = typeof tabs[number]
const groupHeadings: Record<ConfigGroup, TextKey> = {
  connection: 'connectionSection',
  defaults: 'defaultsSection',
  subagents: 'subagentsSection',
  advanced: 'advancedSection',
}
const statuses = { idle: 'catalogIdle', refreshing: 'catalogBusy', ready: 'catalogReady', stale: 'catalogStale', unavailable: 'catalogUnavailable' } as const
const quotaStatuses = {
  idle: 'quotaIdle',
  refreshing: 'quotaRefreshing',
  ready: 'quotaReady',
  stale: 'quotaStale',
  unavailable: 'quotaUnavailable',
} as const
const EMPTY_SESSIONS_STATE: SessionListState = { byId: {} }
const NON_NEGATIVE_NUMBERS = new Set(['sessionIdleTtlMs', 'maxCachedSessions'])
const FIELD_CHOICES: Partial<Record<string, readonly { value: string; label: TextKey }[]>> = {
  permissionOverrideApproval: [
    { value: 'dsh', label: 'approvalFollowDsh' },
    { value: 'allow', label: 'approvalAllow' },
    { value: 'deny', label: 'approvalDeny' },
  ],
  showSidebarQuotaScope: [
    { value: 'antigravity', label: 'quotaScopeAntigravity' },
    { value: 'always', label: 'quotaScopeAlways' },
  ],
  teamMcpMode: [
    { value: 'off', label: 'off' },
    { value: 'read-only', label: 'teamMcpReadOnly' },
    { value: 'collaborate', label: 'teamMcpCollaborate' },
  ],
}

function date(timestamp: number | null, unknown: string) {
  if (timestamp === null) return unknown
  const value = new Date(timestamp)
  return <time dateTime={value.toISOString()}>{value.toLocaleString()}</time>
}

/** Order-insensitive value identity for drafts (arrays and role maps included). */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (record(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}
function sameValue(left: unknown, right: unknown): boolean {
  return stable(left) === stable(right)
}
function stringArray(value: unknown): string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? [...value] : []
}
function stringMap(value: unknown): Record<string, string> {
  if (!record(value)) return {}
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry
  }
  return result
}
function isModeValue(value: unknown): value is AcpMode {
  return isMode(value)
}

function fieldIsValid(key: string, value: JsonValue): boolean {
  const meta = CONFIG_FIELDS.find(field => field.key === key)
  if (!meta) return true
  switch (meta.kind) {
    case 'number':
      return typeof value === 'number' && Number.isSafeInteger(value) && (NON_NEGATIVE_NUMBERS.has(key) ? value >= 0 : value > 0)
    case 'string-list':
    case 'route-list':
      return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim().length > 0)
    case 'role-map':
      return record(value) && Object.entries(value).every(([role, route]) => role.trim().length > 0
        && typeof route === 'string' && route.trim().length > 0)
    case 'text':
    case 'mode':
      return typeof value === 'string'
    case 'checkbox':
      return typeof value === 'boolean'
  }
}

function formatQuotaTime(timestamp: number | null): string {
  if (timestamp === null) return ''
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

function formatQuotaReset(resetTime: string | null | undefined, window?: string): string {
  if (!resetTime) return ''
  const parsed = new Date(resetTime)
  if (!Number.isFinite(parsed.getTime())) return resetTime
  // 24-hour with no meridiem, matching the sidebar card.
  const hour12 = false
  if (window === 'weekly') return parsed.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12 })
  return parsed.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12 })
}

function quotaWindowLabel(bucket: UsageQuotaBucket, t: Translate): string {
  if (bucket.window === '5h') return t('quotaWindow5h')
  if (bucket.window === 'weekly') return t('quotaWindowWeekly')
  return bucket.name
}

function QuotaCard({ quota, refreshing, failed, denied, onRefresh, t }: {
  quota?: UsageQuotaStatus
  refreshing: boolean
  failed?: boolean
  denied: boolean
  onRefresh: () => void
  t: Translate
}) {
  const effectiveStatus = refreshing ? 'refreshing' : quota?.status ?? 'idle'
  const updatedTime = formatQuotaTime(quota?.updatedAt ?? null)
  const hasError = failed || quota?.status === 'unavailable' || quota?.status === 'stale'
  const errorText = quota?.errorCode === 'ACP_AUTH_REQUIRED' ? t('quotaAuthRequired') : t('quotaLoadFailed')

  return <section className="agy-settings-box agy-settings-stack" data-agy-quota="true" aria-label={t('quotaTitle')}>
    <div className="agy-settings-row agy-settings-heading">
      <h3>{t('quotaTitle')}</h3>
      <button type="button" disabled={denied || refreshing} onClick={onRefresh}>
        {t(refreshing ? 'quotaRefreshing' : (failed || quota?.status === 'unavailable') ? 'retry' : 'quotaRefresh')}
      </button>
    </div>
    <div className="agy-quota-meta">
      <p role="status" className="agy-settings-badge" data-state={effectiveStatus === 'refreshing' ? 'refreshing' : effectiveStatus}>
        {t(quotaStatuses[effectiveStatus])}
      </p>
      {updatedTime && <small className="agy-muted">{t('quotaUpdated', { time: updatedTime })}</small>}
    </div>
    {!quota && !failed && <p role="status" className="agy-muted">{t(refreshing ? 'quotaRefreshing' : 'loading')}</p>}
    {hasError && <p role="alert">{errorText}{quota?.errorCode ? <> <code>{quota.errorCode}</code></> : null}</p>}
    {quota && quota.groups.length === 0 && !hasError && quota.status !== 'idle' && quota.status !== 'refreshing' && (
      <p className="agy-muted">{t('quotaEmpty')}</p>
    )}
    {quota && quota.groups.length > 0 && <>
      {/* Read as a 2x2 pool grid: one ROW per pool, one COLUMN per window.
          Each pool's verdict is derived from ITS OWN windows only. */}
      <p className="agy-muted agy-settings-quota-hint">{t('quotaPoolHint')}</p>
      <div className="agy-settings-quota-grid" role="table" aria-label={t('quotaPoolLabel')}>
        <div className="agy-settings-quota-grid-head" role="row">
          <div role="columnheader" />
          <div role="columnheader">{t('quotaGrid5h')}</div>
          <div role="columnheader">{t('quotaGridWeekly')}</div>
        </div>
        {quota.groups.map(group => {
          const cells = group.buckets.map(bucket => {
            const disabled = bucket.disabled === true
            const fraction = bucket.remainingFraction === null || disabled
              ? null : Math.max(0, Math.min(1, bucket.remainingFraction))
            const pct = fraction === null ? null : Math.round(fraction * 100)
            const exhausted = !disabled && pct !== null && pct <= 0
            const tone = disabled ? 'disabled' : exhausted ? 'danger' : pct !== null && pct <= 20 ? 'warn' : 'normal'
            return { bucket, disabled, exhausted, tone, ratio: disabled ? 0 : fraction ?? 0, pct }
          })
          const fiveHour = cells.find(cell => cell.bucket.window === '5h')
          const weekly = cells.find(cell => cell.bucket.window === 'weekly')
          const measurable = cells.filter(cell => cell.pct !== null)
          const poolExhausted = measurable.length > 0 && measurable.every(cell => cell.pct === 0)
          const poolTone = cells.some(cell => cell.tone === 'danger') ? 'danger'
            : cells.some(cell => cell.tone === 'warn') ? 'warn'
              : cells.every(cell => cell.tone === 'disabled') ? 'disabled' : 'normal'
          const renderCell = (cell: typeof cells[number] | undefined, labelKey: 'quotaGrid5h' | 'quotaGridWeekly') => {
            if (cell === undefined) return <div className="agy-settings-quota-cell" data-empty="true">
              <span className="agy-settings-quota-cell-label">{t(labelKey)}</span>
              <span className="agy-muted">{t('quotaNoWindows')}</span>
            </div>
            const reset = formatQuotaReset(cell.bucket.resetTime, cell.bucket.window)
            return <div className="agy-settings-quota-cell" data-tone={cell.tone} title={cell.bucket.description || undefined}>
              <div className="agy-settings-quota-cell-head">
                <span className="agy-settings-quota-cell-label">{t(labelKey)}</span>
                <span className="agy-quota-window-value"
                  data-disabled={cell.disabled ? 'true' : undefined}
                  data-exhausted={cell.exhausted ? 'true' : undefined}>
                  {cell.disabled ? t('quotaDisabled') : cell.exhausted ? t('quotaExhausted')
                    : cell.pct !== null ? t('quotaRemaining', { pct: cell.pct }) : t('unknown')}
                </span>
              </div>
              <div className="agy-usage-bar" role="progressbar"
                aria-label={`${group.name} ${t(labelKey)}`}
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={cell.pct ?? 0}>
                <div className="agy-usage-fill" data-tone={cell.tone}
                  style={{ transform: `translateX(${(cell.ratio - 1) * 100}%)` }} />
              </div>
              {reset && <span className="agy-quota-reset">{reset} {t('quotaResetSuffix')}</span>}
            </div>
          }
          return <div className="agy-settings-quota-grid-row" role="row" key={group.name} data-tone={poolTone}>
            <div role="rowheader" className="agy-settings-quota-pool" title={group.description || undefined}>
              <span className="agy-settings-quota-pool-name">
                {/gemini/i.test(group.name) ? t('quotaPoolGemini')
                  : /claude|gpt/i.test(group.name) ? t('quotaPoolThirdParty') : group.name}
              </span>
              <span className="agy-settings-quota-pool-state" data-tone={poolTone}>
                {poolExhausted ? t('quotaPoolExhausted') : t('quotaPoolOk')}
              </span>
            </div>
            <div role="cell">{renderCell(fiveHour, 'quotaGrid5h')}</div>
            <div role="cell">{renderCell(weekly, 'quotaGridWeekly')}</div>
          </div>
        })}
      </div>
    </>}
    {quota?.description && <small className="agy-muted">{quota.description}</small>}
  </section>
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

function EffectBadge({ effect, t }: { effect: ConfigEffect; t: Translate }) {
  const label = t(EFFECT_LABELS[effect] as TextKey)
  return <span className="agy-settings-effect" data-effect={effect} title={label}>{label}</span>
}

function EffectLegend({ t }: { t: Translate }) {
  return <div className="agy-settings-legend">
    <span className="agy-muted">{t('effectLegend')}</span>
    {(['next-conversation', 'next-turn', 'catalog'] as const).map(effect => <EffectBadge key={effect} effect={effect} t={t} />)}
  </div>
}

function StringListEditor({ id, value, disabled, t, onChange }: {
  id: string; value: readonly string[]; disabled: boolean; t: Translate; onChange: (next: string[]) => void
}) {
  const [entry, setEntry] = useState('')
  const add = () => {
    const next = entry.trim()
    if (!next || value.includes(next)) return
    onChange([...value, next])
    setEntry('')
  }
  return <div className="agy-settings-list-editor">
    {value.length === 0 ? <p className="agy-muted">{t('noEntries')}</p> : <ul className="agy-settings-chips">
      {value.map(item => <li key={item} className="agy-settings-chip">
        <code>{item}</code>
        <button type="button" aria-label={`${t('removeEntry')} ${item}`} disabled={disabled}
          onClick={() => onChange(value.filter(candidate => candidate !== item))}>{t('removeEntry')}</button>
      </li>)}
    </ul>}
    <div className="agy-settings-row">
      <input id={id} type="text" value={entry} disabled={disabled} aria-label={t('addEntry')} placeholder={t('addEntry')}
        onChange={event => setEntry(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add() } }} />
      <button type="button" disabled={disabled || !entry.trim()} onClick={add}>{t('addEntry')}</button>
    </div>
  </div>
}

function RouteCheckboxList({ providers, saved, disabled, t, onChange }: {
  providers: readonly { provider: string; name: string; models: readonly { id: string; name: string }[] }[]
  saved: readonly string[]
  disabled: boolean
  t: Translate
  onChange: (next: string[]) => void
}) {
  const known = new Set(providers.flatMap(group => group.models.map(model => `${group.provider}/${model.id}`)))
  const stale = saved.filter(route => !known.has(route))
  const toggle = (route: string) => onChange(saved.includes(route) ? saved.filter(item => item !== route) : [...saved, route])
  const routeRow = (route: string, label: string, missing = false) => <li key={route}
    className={missing ? 'agy-settings-choice agy-settings-stale' : 'agy-settings-choice'} data-route={route}>
    <label className="agy-settings-check">
      <input type="checkbox" checked={saved.includes(route)} disabled={disabled} onChange={() => toggle(route)} />
      <span><strong>{label}</strong> <code>{route}</code>{missing && <small>{t('notInCatalog')}</small>}</span>
    </label>
  </li>
  const groups = providers.filter(group => group.models.length > 0)
  if (!groups.length && !stale.length) return <p className="agy-muted">{t('noModelsAvailable')}</p>
  return <div className="agy-settings-route-groups" data-agy-route-list="bridgeAllowedRoutes">
    {groups.map(group => <fieldset key={group.provider} className="agy-settings-route-group">
      <legend>{group.name}</legend>
      <ul className="agy-settings-choice-list">
        {group.models.map(model => routeRow(`${group.provider}/${model.id}`, model.name))}
      </ul>
    </fieldset>)}
    {stale.length > 0 && <fieldset className="agy-settings-route-group agy-settings-stale-group">
      <legend>{t('savedRoutesGroup')}</legend>
      <ul className="agy-settings-choice-list">
        {stale.map(route => routeRow(route, route, true))}
      </ul>
    </fieldset>}
  </div>
}

function RoleMapEditor({ id, value, disabled, t, onChange }: {
  id: string; value: Record<string, string>; disabled: boolean; t: Translate; onChange: (next: Record<string, string>) => void
}) {
  const [role, setRole] = useState('')
  const [route, setRoute] = useState('')
  const entries = Object.entries(value)
  const add = () => {
    const name = role.trim().toLowerCase()
    const spec = route.trim()
    if (!name || !spec) return
    onChange({ ...value, [name]: spec })
    setRole('')
    setRoute('')
  }
  const update = (name: string, spec: string) => {
    const next = { ...value }
    if (spec.trim()) next[name] = spec.trim()
    else delete next[name]
    onChange(next)
  }
  return <div className="agy-settings-role-map">
    <p className="agy-muted">{t('roleMapHint')}</p>
    {entries.length === 0 ? <p className="agy-muted">{t('noEntries')}</p> : <ul className="agy-settings-role-rows">
      {entries.map(([name, spec]) => <li key={name} className="agy-settings-role-row">
        <code>{name}</code>
        <input type="text" aria-label={`${t('routeValue')} ${name}`} value={spec} disabled={disabled}
          onChange={event => update(name, event.target.value)} />
        <button type="button" aria-label={`${t('removeEntry')} ${name}`} disabled={disabled}
          onClick={() => update(name, '')}>{t('removeEntry')}</button>
      </li>)}
    </ul>}
    <div className="agy-settings-row">
      <input id={`${id}-role`} type="text" value={role} disabled={disabled} placeholder={t('roleName')}
        aria-label={t('roleName')} onChange={event => setRole(event.target.value)} />
      <input id={`${id}-route`} type="text" value={route} disabled={disabled} placeholder={t('routeValue')}
        aria-label={t('routeValue')} onChange={event => setRoute(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add() } }} />
      <button type="button" disabled={disabled || !role.trim() || !route.trim()} onClick={add}>{t('addEntry')}</button>
    </div>
  </div>
}

type OverrideDraft = {
  sandbox: '' | 'on' | 'off'
  autoApproveTools: '' | 'on' | 'off'
  approval: '' | PermissionApproval
  mode: '' | AcpMode
}
const emptyOverrideDraft: OverrideDraft = { sandbox: '', autoApproveTools: '', approval: '', mode: '' }
function draftOf(override: SessionPermissionOverride | null | undefined): OverrideDraft {
  if (!override) return { ...emptyOverrideDraft }
  return {
    sandbox: override.sandbox === undefined ? '' : override.sandbox ? 'on' : 'off',
    autoApproveTools: override.autoApproveTools === undefined ? '' : override.autoApproveTools ? 'on' : 'off',
    approval: override.approval ?? '',
    mode: override.mode ?? '',
  }
}
function overrideOf(draft: OverrideDraft): SessionPermissionOverride | null {
  const override: { sandbox?: boolean; autoApproveTools?: boolean; approval?: PermissionApproval; mode?: AcpMode } = {}
  if (draft.sandbox) override.sandbox = draft.sandbox === 'on'
  if (draft.autoApproveTools) override.autoApproveTools = draft.autoApproveTools === 'on'
  if (draft.approval) override.approval = draft.approval
  if (draft.mode) override.mode = draft.mode
  return Object.keys(override).length > 0 ? override : null
}
function approvalLabel(value: PermissionApproval): TextKey {
  return value === 'dsh' ? 'approvalFollowDsh' : value === 'allow' ? 'approvalAllow' : 'approvalDeny'
}

function PermissionPanel({ t, sessionId, status: loaded, failed, retry, withOverride, onChanged, note }: {
  t: Translate
  sessionId?: string
  status?: PermissionStatus
  failed?: boolean
  retry: () => void
  withOverride: boolean
  onChanged?: () => void
  note?: TextKey
}) {
  const [receipt, setReceipt] = useState<PermissionStatus>()
  const status = receipt && receipt.sessionId === sessionId ? receipt : loaded
  const [draft, setDraft] = useState<OverrideDraft>(() => draftOf(status?.override))
  const [feedback, setFeedback] = useState<SaveStatus>('idle')
  const [lastAction, setLastAction] = useState<'save' | 'clear'>('save')
  const [busy, setBusy] = useState(false)
  const overrideKey = status ? `${status.sessionId}:${stable(status.override ?? null)}` : ''
  const [syncedKey, setSyncedKey] = useState(overrideKey)
  useEffect(() => {
    if (overrideKey === syncedKey) return
    setSyncedKey(overrideKey)
    setDraft(draftOf(status?.override))
    setFeedback('idle')
  }, [overrideKey, syncedKey, status])

  const submit = async (override: SessionPermissionOverride | null, action: 'save' | 'clear') => {
    if (!sessionId || !status || busy) return
    setBusy(true)
    setFeedback('saving')
    setLastAction(action)
    try {
      const next = decodePermission(await post('permission', { sessionId, override }))
      if (next.sessionId !== sessionId || !sameValue(next.override ?? null, override)) {
        throw new Error('Missing permission override receipt')
      }
      setReceipt(next)
      // Adopt the Host's override as the synced baseline so the read-back
      // effect keeps the success receipt on screen instead of clearing it.
      setSyncedKey(`${next.sessionId}:${stable(next.override ?? null)}`)
      setDraft(draftOf(next.override))
      setFeedback('saved')
      onChanged?.()
    } catch {
      setFeedback('failed')
    } finally {
      setBusy(false)
    }
  }

  const mapping = <div className="agy-settings-stack">
    <h4>{t('permissionMapTitle')}</h4>
    <ul className="agy-settings-map">
      <li>{t('permissionMapDanger')}</li>
      <li>{t('permissionMapWorkspace')}</li>
      <li>{t('permissionMapReadOnly')}</li>
      <li>{t('permissionMapAsk')}</li>
    </ul>
  </div>

  return <section className="agy-settings-box agy-settings-stack" data-agy-permission="true" aria-label={t('permissionTitle')}>
    <h3>{t('permissionTitle')}</h3>
    <p className="agy-muted">{t('permissionIntro')}</p>
    {sessionId && failed && !status && <LoadState failed retry={retry} t={t} />}
    {sessionId && !status && !failed && <p role="status">{t('loading')}</p>}
    {!sessionId && <p className="agy-muted">{t(note ?? 'permissionNoConversation')}</p>}
    {!status && mapping}
    {status && <>
      <div className="agy-settings-stack">
        <h4>{t('permissionDshTitle')}</h4>
        {status.dsh.available ? <dl className="agy-settings-facts">
          <div><dt>{t('permissionPreset')}</dt><dd><code>{status.dsh.preset ?? t('unknown')}</code></dd></div>
          <div><dt>{t('permissionSandboxPolicy')}</dt><dd><code>{status.dsh.sandbox ?? t('unknown')}</code></dd></div>
          <div><dt>{t('permissionApprovalPolicy')}</dt><dd><code>{status.dsh.approval ?? t('unknown')}</code></dd></div>
        </dl> : <p className="agy-muted">{t('permissionDshUnavailable')}</p>}
      </div>
      <div className="agy-settings-stack">
        <h4>{t('permissionPlanTitle')}</h4>
        <p className="agy-muted">{t('permissionPreviewNote')}</p>
        <dl className="agy-settings-facts" data-agy-permission-plan="true">
          <div><dt>{t('permissionSource')}</dt><dd>{t(status.effective.source === 'dsh' ? 'permissionSourceDsh'
            : status.override ? 'permissionSourceOverride' : 'permissionSourceManual')}</dd></div>
          <div><dt>{t('permissionSandbox')}</dt><dd>{t(status.effective.sandbox ? 'on' : 'off')}</dd></div>
          <div><dt>{t('permissionAutoApprove')}</dt><dd>{t(status.effective.autoApproveTools ? 'on' : 'off')}</dd></div>
          <div><dt>{t('permissionApproval')}</dt><dd>{t(approvalLabel(status.effective.approval))}</dd></div>
          <div><dt>{t('permissionMode')}</dt><dd>{t(modeLabels[status.effective.mode])}</dd></div>
          <div><dt>{t('permissionReasons')}</dt><dd>{status.effective.reasons.join(' · ')}</dd></div>
        </dl>
      </div>
      <div className="agy-settings-stack">
        <h4>{t('permissionLiveTitle')}</h4>
        {status.live ? <dl className="agy-settings-facts" data-agy-permission-live="true">
          <div><dt>{t('permissionSandbox')}</dt><dd>{t(status.live.sandbox ? 'on' : 'off')}</dd></div>
          <div><dt>{t('permissionAutoApprove')}</dt><dd>{t(status.live.autoApproveTools ? 'on' : 'off')}</dd></div>
        </dl> : <p className="agy-muted">{t('permissionLiveMissing')}</p>}
        <p className="agy-muted">{t('permissionLiveHint')}</p>
        {status.stale && <p role="alert" className="agy-settings-warning" data-agy-permission-drift="true">{t('permissionDrift')}</p>}
      </div>
      {mapping}
      {status.override
        ? <p className="agy-muted">{t('permissionOverrideCurrent')}: <span>{describeOverride(status.override, t)}</span></p>
        : <p className="agy-muted">{t('permissionOverrideNone')}</p>}
      {withOverride && sessionId && <fieldset className="agy-settings-box agy-settings-stack agy-settings-override"
        data-agy-permission-override="true" disabled={busy}>
        <legend>{t('permissionOverrideTitle')}</legend>
        <p className="agy-muted">{t('permissionOverrideHint')}</p>
        <label className="agy-settings-field">
          <span>{t('permissionOverrideSandbox')}</span>
          <select data-agy-override="sandbox" value={draft.sandbox} onChange={event => setDraft({ ...draft, sandbox: event.target.value as OverrideDraft['sandbox'] })}>
            <option value="">{t('inherit')}</option>
            <option value="on">{t('on')}</option>
            <option value="off">{t('off')}</option>
          </select>
        </label>
        <label className="agy-settings-field">
          <span>{t('permissionOverrideAutoApprove')}</span>
          <select data-agy-override="autoApproveTools" value={draft.autoApproveTools} onChange={event => setDraft({ ...draft, autoApproveTools: event.target.value as OverrideDraft['autoApproveTools'] })}>
            <option value="">{t('inherit')}</option>
            <option value="on">{t('on')}</option>
            <option value="off">{t('off')}</option>
          </select>
        </label>
        <label className="agy-settings-field">
          <span>{t('permissionOverrideApproval')}</span>
          <select data-agy-override="approval" value={draft.approval} onChange={event => setDraft({ ...draft, approval: event.target.value as OverrideDraft['approval'] })}>
            <option value="">{t('inherit')}</option>
            <option value="dsh">{t('approvalFollowDsh')}</option>
            <option value="allow">{t('approvalAllow')}</option>
            <option value="deny">{t('approvalDeny')}</option>
          </select>
        </label>
        <label className="agy-settings-field">
          <span>{t('permissionOverrideMode')}</span>
          <select data-agy-override="mode" value={draft.mode} onChange={event => setDraft({ ...draft, mode: event.target.value as OverrideDraft['mode'] })}>
            <option value="">{t('inherit')}</option>
            <ModeOptions t={t} />
          </select>
        </label>
        <div className="agy-settings-row">
          <button type="button" disabled={busy || !status || sameValue(overrideOf(draft), status.override ?? null)}
            onClick={() => void submit(overrideOf(draft), 'save')}>{t('saveOverride')}</button>
          <button type="button" disabled={busy || !status?.override} onClick={() => void submit(null, 'clear')}>{t('clearOverride')}</button>
          <SaveFeedback status={feedback} success={lastAction === 'clear' ? 'overrideCleared' : 'overrideSaved'}
            dirty={!sameValue(overrideOf(draft), status?.override ?? null)} t={t} />
        </div>
      </fieldset>}
      {!withOverride && status && <p className="agy-muted">{t('overrideSessionHint')}</p>}
      {!withOverride && !sessionId && <p className="agy-muted">{t('agyOnlyOverride')}</p>}
    </>}
  </section>
}

function describeOverride(override: SessionPermissionOverride, t: Translate): string {
  const parts: string[] = []
  if (override.sandbox !== undefined) parts.push(`${t('permissionOverrideSandbox')}=${t(override.sandbox ? 'on' : 'off')}`)
  if (override.autoApproveTools !== undefined) parts.push(`${t('permissionOverrideAutoApprove')}=${t(override.autoApproveTools ? 'on' : 'off')}`)
  if (override.approval !== undefined) parts.push(`${t('permissionOverrideApproval')}=${t(approvalLabel(override.approval))}`)
  if (override.mode !== undefined) parts.push(`${t('permissionOverrideMode')}=${t(modeLabels[override.mode])}`)
  return parts.join(' · ')
}

interface ProfileDraft { revision: number; fields: Record<string, JsonValue> }

export function SettingsSection({ t, configForms, useSessions, sessions, embedded }: SettingsSectionProps) {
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
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  const [confirmSandbox, setConfirmSandbox] = useState(false)
  const [confirmAutoApprove, setConfirmAutoApprove] = useState(false)
  const profile = snapshot?.status === 'ready' ? snapshot.value : undefined
  const stale = draft !== undefined && snapshot?.revision !== draft.revision
  const writable = !!profile && snapshot?.writable === true && typeof snapshot.revision === 'number' && !stale && saveStatus !== 'saving'
  const valueOf = (key: string): unknown => draft && key in draft.fields ? draft.fields[key] : profile?.[key]
  const change = (key: string, next: JsonValue) => {
    if (!writable || typeof snapshot?.revision !== 'number') return
    const revision = snapshot.revision
    setDraft(before => {
      const fields = { ...before?.fields }
      if (sameValue(next, profile?.[key])) delete fields[key]
      else fields[key] = next
      return Object.keys(fields).length ? { revision: before?.revision ?? revision, fields } : undefined
    })
    if (key === 'sandbox') setConfirmSandbox(false)
    if (key === 'autoApproveTools') setConfirmAutoApprove(false)
    setSaveStatus('idle')
  }
  const discard = () => {
    setDraft(undefined)
    setConfirmSandbox(false)
    setConfirmAutoApprove(false)
    setSaveStatus('idle')
  }
  const needsSandboxConfirm = draft?.fields.sandbox === false
  const needsAutoApproveConfirm = draft?.fields.autoApproveTools === true
  const requiresConfirmation = needsSandboxConfirm || needsAutoApproveConfirm
  const confirmationGiven = (!needsSandboxConfirm || confirmSandbox) && (!needsAutoApproveConfirm || confirmAutoApprove)
  const draftValid = !draft || Object.entries(draft.fields).every(([key, value]) => fieldIsValid(key, value))
  const save = async () => {
    if (!form || !draft || !writable || !draftValid || (requiresConfirmation && !confirmationGiven)) return
    setSaveStatus('saving')
    try {
      const ops = Object.entries(draft.fields).map(([key, value]): Operation => ({ op: 'set', path: [key], value }))
      if (await form.mutate(ops, draft.revision) !== true) throw new Error('Profile write refused')
      discard()
      setSaveStatus('saved')
    } catch { setSaveStatus('failed') }
  }

  const loadedQuota = useResource('usage-status', decodeUsageQuota)
  const [refreshedQuota, setRefreshedQuota] = useState<UsageQuotaStatus>()
  const [quotaRefreshing, setQuotaRefreshing] = useState(false)
  const [quotaFailed, setQuotaFailed] = useState(false)
  const [quotaDenied, setQuotaDenied] = useState(false)
  const quota = refreshedQuota ?? loadedQuota.data
  const quotaAuthDenied = quotaDenied || loadedQuota.status === 401 || loadedQuota.status === 403
  const autoQuotaAttempted = useRef(false)

  const refreshQuota = async (auto = false) => {
    if (quotaRefreshing || quotaAuthDenied) return
    if (!auto && !loadedQuota.data && loadedQuota.failed) {
      loadedQuota.retry()
    }
    setQuotaRefreshing(true)
    setQuotaFailed(false)
    try {
      setRefreshedQuota(decodeUsageQuota(await post('usage-refresh', { auto })))
    } catch (error) {
      setQuotaDenied(error instanceof HttpError && (error.status === 401 || error.status === 403))
      setQuotaFailed(true)
    } finally {
      setQuotaRefreshing(false)
    }
  }

  useEffect(() => {
    if (autoQuotaAttempted.current || quotaAuthDenied || quotaRefreshing) return
    if (loadedQuota.data?.status === 'idle' || loadedQuota.data?.status === 'stale') {
      autoQuotaAttempted.current = true
      void refreshQuota(true)
    }
  }, [loadedQuota.data?.status, quotaAuthDenied, quotaRefreshing])

  const selectSession = useSessions ?? (<T,>(selector: (state: SessionListState) => T): T => selector(EMPTY_SESSIONS_STATE))
  const selected = selectSession(selectMain)
  // Ask the Host for the authoritative selection: a draft's composer choice may
  // not be projected into the client yet, and settings must never guess.
  const sessionInfo = useResource(selected ? `session?sessionId=${encodeURIComponent(selected.id)}` : undefined, decodeSessionInfo)
  const isAgy = !!selected && sessionInfo.data?.sessionId === selected.id && sessionInfo.data.provider === PROVIDER_ID
  const sessionLoading = !!selected && !sessionInfo.data && !sessionInfo.failed

  const permissionPath = isAgy && (tab === 'defaults' || tab === 'currentSession')
    ? `permission?sessionId=${encodeURIComponent(selected!.id)}` : undefined
  const permission = useResource(permissionPath, decodePermission)
  const models = useResource(tab === 'subagents' ? 'models' : undefined, decodeModels)
  const modelCatalog: ModelsCatalog | undefined = models.data

  const followDsh = valueOf('permissionFollowDsh') === true
  const effectBadge = (effect: ConfigEffect) => <EffectBadge effect={effect} t={t} />

  const renderField = (meta: ConfigFieldMeta): ReactNode => {
    const key = meta.key
    const label = t((meta.label ?? key) as TextKey)
    const hint = meta.hint ? <small>{t(meta.hint as TextKey)}</small> : undefined
    const current = valueOf(key)
    const dependencyDisabled = (key === 'sandbox' || key === 'autoApproveTools') && followDsh
    const disabled = !writable || dependencyDisabled
    const fieldId = `${id}-${key}`
    switch (meta.kind) {
      case 'checkbox':
        return <div className="agy-settings-field agy-settings-field-checkbox" key={key} data-field={key}>
          <label className="agy-settings-check">
            <input type="checkbox" checked={current === true} disabled={disabled} onChange={event => change(key, event.target.checked)} />
            <span>{label}{hint}{dependencyDisabled && <small>{t('disabledByFollowDsh')}</small>}</span>
          </label>
          {effectBadge(meta.effect)}
        </div>
      case 'mode':
        return <label className="agy-settings-field" key={key} data-field={key}>
          <span>{label}{hint}</span>
          <select value={isModeValue(current) ? current : 'default'} disabled={disabled}
            onChange={event => change(key, event.target.value)}>
            <ModeOptions t={t} />
          </select>
          {effectBadge(meta.effect)}
        </label>
      case 'number': {
        const shown = typeof current === 'number' || typeof current === 'string' ? current : ''
        return <label className="agy-settings-field" key={key} data-field={key}>
          <span>{label}{hint}</span>
          <input type="number" min={NON_NEGATIVE_NUMBERS.has(key) ? 0 : 1} step={1} value={shown} disabled={disabled}
            onChange={event => change(key, event.target.value === '' ? '' : event.target.valueAsNumber)} />
          {effectBadge(meta.effect)}
        </label>
      }
      case 'text': {
        const choices = FIELD_CHOICES[key]
        if (choices) {
          return <label className="agy-settings-field" key={key} data-field={key}>
            <span>{label}{hint}</span>
            <select value={typeof current === 'string' ? current : choices[0]!.value} disabled={disabled}
              onChange={event => change(key, event.target.value)}>
              {choices.map(choice => <option key={choice.value} value={choice.value}>{t(choice.label)}</option>)}
            </select>
            {effectBadge(meta.effect)}
          </label>
        }
        return <label className="agy-settings-field" key={key} data-field={key}>
          <span>{label}{hint}</span>
          <input type="text" value={typeof current === 'string' ? current : ''} disabled={disabled}
            onChange={event => change(key, event.target.value)} />
          {effectBadge(meta.effect)}
        </label>
      }
      case 'string-list':
      case 'route-list':
      case 'role-map': {
        const list = stringArray(current)
        const roleMap = stringMap(current)
        const listStatus = key === 'bridgeAllowedRoutes'
          ? models.data ? null : models.failed ? <LoadState failed retry={models.retry} t={t} />
            : <p role="status" className="agy-muted">{t('loading')}</p>
          : null
        let editor: ReactNode
        if (meta.kind === 'route-list') {
          editor = <>{listStatus}<RouteCheckboxList providers={modelCatalog?.dsh ?? []} saved={list}
            disabled={!writable} t={t} onChange={next => change(key, next)} /></>
        } else if (meta.kind === 'role-map') {
          editor = <RoleMapEditor id={fieldId} value={roleMap} disabled={!writable} t={t} onChange={next => change(key, next)} />
        } else {
          editor = <StringListEditor id={fieldId} value={list} disabled={!writable} t={t}
            onChange={next => change(key, next)} />
        }
        return <div className="agy-settings-box agy-settings-stack agy-settings-composite" key={key} data-field={key}>
          <div className="agy-settings-row agy-settings-heading">
            <span>{label}{hint}</span>
            {effectBadge(meta.effect)}
          </div>
          {editor}
        </div>
      }
    }
  }

  const renderGroup = (group: ConfigGroup) => {
    const all = configFieldsOf(group).filter(field => !field.legacy)
    const basic = all.filter(field => !field.advanced)
    const advanced = all.filter(field => field.advanced)
    return <section className="agy-settings-box agy-settings-stack" data-agy-group={group}>
      <h3>{t(groupHeadings[group])}</h3>
      {basic.length > 0 && <div className="agy-settings-stack">{basic.map(renderField)}</div>}
      {advanced.length > 0 && <details className="agy-settings-advanced">
        <summary>{t('advancedOptions')}</summary>
        <div className="agy-settings-stack">{advanced.map(renderField)}</div>
      </details>}
    </section>
  }

  const withProfile = (children: ReactNode) => !profile ? (snapshot?.status === 'loading'
    ? <section className="agy-settings-box"><LoadState failed={!!mirror?.error} retry={() => { void describe?.ensure().catch(() => {}) }} t={t} /></section>
    : <section className="agy-settings-box"><p>{t('profileUnknown')}</p></section>)
    : <>{!snapshot?.writable && <p className="agy-muted">{t('profileReadOnly')}</p>}{children}</>

  const diagnostics = <details className="agy-settings-box" data-agy-diagnostics="true">
    <summary>{t('diagnostics')}</summary>
    <p className="agy-muted">{t('diagnosticsHint')}</p>
    {catalog?.errorCode ? <p>{t('errorCode')}: <code>{catalog.errorCode}</code></p>
      : <p>{t(catalog ? 'noErrors' : loadedCatalog.failed || refreshFailed ? 'loadFailed' : 'loading')}</p>}
  </details>

  const permissionProps = {
    t,
    sessionId: isAgy && selected ? selected.id : undefined,
    status: isAgy ? permission.data : undefined,
    failed: isAgy ? permission.failed : undefined,
    retry: permission.retry,
    note: selected && !isAgy ? 'permissionNoAgyConversation' as const : undefined,
  }

  const panelContent: Record<Tab, ReactNode> = {
    connection: <>
      <CliPanel t={t} />
      <QuotaCard
        quota={quota}
        refreshing={quotaRefreshing}
        failed={quotaFailed || (!quota && loadedQuota.failed)}
        denied={quotaAuthDenied}
        onRefresh={() => void refreshQuota(false)}
        t={t}
      />
      <Catalog catalog={catalog} refreshing={refreshing} failed={refreshFailed || (!catalog && loadedCatalog.failed)}
        retry={() => void refresh()} denied={denied} t={t} />
      {withProfile(renderGroup('connection'))}
    </>,
    defaults: <><PermissionPanel {...permissionProps} withOverride={false} />
      {withProfile(renderGroup('defaults'))}</>,
    currentSession: <>{visitedSession && (selected && isAgy
      ? <>
        <PreSessionPanel key={`${selected.id}:${selected.blank}`} sessionId={selected.id} blank={selected.blank} t={t} />
        <PermissionPanel {...permissionProps} withOverride onChanged={permission.retry} />
      </>
      : <section className="agy-settings-box agy-settings-stack">
        <h3>{t('currentSession')}</h3>
        <p>{t(!selected ? 'noSession' : sessionLoading ? 'loading' : sessionInfo.failed ? 'loadFailed' : 'otherProvider')}</p>
        {selected && !sessionLoading && !sessionInfo.failed && !isAgy && <p className="agy-muted">{t('agyOnlySession')}</p>}
        <p className="agy-muted">{t('globalSettingsNote')}</p>
      </section>)}
    </>,
    subagents: <>
      <section className="agy-settings-box agy-settings-stack">
        <h3>{t('dshToAgy')}</h3>
        <p>{t('subagentTool')}</p>
        <p className="agy-muted">{t('teamSubagentHint')}</p>
      </section>
      <section className="agy-settings-box agy-settings-stack">
        <h3>{t('agyToDsh')}</h3>
        <p>{t('bridgePermissions')}</p>
      </section>
      {withProfile(renderGroup('subagents'))}
    </>,
    advanced: <>{withProfile(renderGroup('advanced'))}{diagnostics}</>,
  }

  return <section className="agy-settings" data-agy-settings="true" data-embedded={embedded ? 'true' : undefined} aria-labelledby={embedded ? undefined : `${id}-title`} aria-label={embedded ? t('title') : undefined}>
    {!embedded && <h2 id={`${id}-title`}>{t('title')}</h2>}
    <p className="agy-muted">{t('profileHint')}</p>
    <EffectLegend t={t} />
    <div className="agy-settings-tabs" role="tablist" aria-label={t('tabs')}>
      {tabs.map((item, index) => <button type="button" key={item} id={`${id}-${item}-tab`} role="tab" ref={node => { tabButtons.current[index] = node }}
        aria-controls={`${id}-${item}-panel`} aria-selected={tab === item} tabIndex={tab === item ? 0 : -1}
        onClick={() => selectTab(item)} onKeyDown={event => onTabKeyDown(event, index)}>{t(item)}</button>)}
    </div>
    {tabs.map(item => <div key={item} className="agy-settings-stack" id={`${id}-${item}-panel`} role="tabpanel"
      aria-labelledby={`${id}-${item}-tab`} hidden={tab !== item} tabIndex={tab === item ? 0 : -1}>
      {(tab === item || item === 'currentSession' && visitedSession) && panelContent[item]}
    </div>)}
    {(draft || saveStatus !== 'idle') && <div className="agy-settings-box agy-settings-stack" data-agy-save-bar="true">
      {stale && <p role="alert">{t('profileStale')}</p>}
      {requiresConfirmation && !stale && <>
        {needsSandboxConfirm && <>
          <p>{t('sandboxWarning')}</p>
          <label className="agy-settings-check"><input type="checkbox" checked={confirmSandbox} disabled={!writable}
            onChange={event => setConfirmSandbox(event.target.checked)} /> {t('confirmSandbox')}</label>
        </>}
        {needsAutoApproveConfirm && <>
          <p>{t('autoApproveWarning')}</p>
          <label className="agy-settings-check"><input type="checkbox" checked={confirmAutoApprove} disabled={!writable}
            onChange={event => setConfirmAutoApprove(event.target.checked)} /> {t('confirmAutoApprove')}</label>
        </>}
      </>}
      <div className="agy-settings-row">
        {draft && <><button type="button" disabled={!writable || !draftValid || requiresConfirmation && !confirmationGiven}
          onClick={() => void save()}>{t('saveSettings')}</button>
          <button type="button" disabled={saveStatus === 'saving'} onClick={discard}>{t('discard')}</button></>}
        <SaveFeedback status={saveStatus} success="settingsSaved" dirty={!!draft} t={t} />
      </div>
    </div>}
  </section>
}
