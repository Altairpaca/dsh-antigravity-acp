import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { UsageQuotaBucket, UsageQuotaGroup, UsageQuotaStatus } from '../shared/types.ts'
import { decodeUsageQuota, HttpError, post, useResource } from './requests.ts'
import type { Translate } from './ui-copy.ts'

/**
 * Quota surfaces: the sidebar footer card and the main-area panel behind it.
 *
 * Both read the SAME Host snapshot (`plugins/antigravity/usage-status`) and share
 * one loader, so a refresh in the panel is what the card later shows. The card
 * itself is a pure render decision gated on `showSidebarQuota`: the slot entry
 * stays registered (nothing churns the slot ledger when the toggle flips), and
 * an unset/off toggle runs no background poll at all.
 */

/** The layout's MainPanelId, shared by the footer card and the `main` cell. */
export const QUOTA_PANEL_ID = 'antigravity-quota'

/** How often an opened panel re-reads quota while it stays on screen. */
/**
 * How often a visible quota surface re-reads the Host's CACHED status.
 *
 * This is a plain GET of `usage-status` (no `agy` subprocess), so it is cheap
 * enough to run on a short interval and is what keeps the sidebar card aligned
 * with the Host between page reloads. A *probe* (`usage-refresh`) stays on
 * explicit actions, the Host's own activity triggers, and one settle-triggered
 * refresh per finished turn.
 */
const QUOTA_STATUS_POLL_MS = 8_000

interface QuotaLoader {
  readonly quota?: UsageQuotaStatus
  readonly loading: boolean
  readonly refreshing: boolean
  readonly failed: boolean
  readonly denied: boolean
  refresh(auto?: boolean): Promise<void>
  retryLoad(): void
}

/**
 * One quota loader per mounted surface.
 *
 * The Settings page keeps its own copy on purpose: it is a form, not a readout.
 * Here the concern is a footer card that must never poll while hidden, so the
 * caller passes `active` and the effect owns both the initial load and the
 * interval.
 */
function useQuota(active: boolean, settleTick = 0): QuotaLoader {
  const loaded = useResource(active ? 'usage-status' : undefined, decodeUsageQuota)
  const [refreshed, setRefreshed] = useState<UsageQuotaStatus>()
  const [refreshing, setRefreshing] = useState(false)
  const [failed, setFailed] = useState(false)
  const [denied, setDenied] = useState(false)
  // An auto-refresh that failed must not retry on every render: one attempt per
  // idle/stale observation is enough, and the user can always press refresh.
  const autoAttempted = useRef(false)
  const quota = refreshed ?? loaded.data
  const authDenied = denied || loaded.status === 401 || loaded.status === 403

  const refresh = async (auto = false) => {
    if (!active || refreshing || authDenied) return
    if (!auto && !loaded.data && loaded.failed) {
      loaded.retry()
      return
    }
    setRefreshing(true)
    setFailed(false)
    try {
      setRefreshed(decodeUsageQuota(await post('usage-refresh', { auto })))
    } catch (error) {
      setDenied(error instanceof HttpError && (error.status === 401 || error.status === 403))
      setFailed(true)
    } finally {
      setRefreshing(false)
    }
  }

  // Re-checked after each load settles; the guard keeps it to one attempt.
  useEffect(() => {
    if (!active || autoAttempted.current || authDenied || refreshing) return
    if (loaded.data?.status === 'idle' || loaded.data?.status === 'stale') {
      autoAttempted.current = true
      void refresh(true)
    }
  }, [active, authDenied, refreshing, loaded.data?.status])

  // Re-read the Host cache while this surface is visible: the card used to show
  // whatever it fetched at mount until the user reloaded the page.
  const reread = useRef(loaded.retry)
  reread.current = loaded.retry
  useEffect(() => {
    if (!active) return
    // A hidden tab is not being read: skip the interval's read there and catch
    // up the moment it becomes visible again.
    const tick = () => { if (document.visibilityState !== 'hidden') reread.current() }
    const timer = setInterval(tick, QUOTA_STATUS_POLL_MS)
    const onVisibility = () => { if (document.visibilityState === 'visible') reread.current() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [active])

  // A finished turn moved the numbers. Ask the Host for a fresh probe — its
  // tracker coalesces, so this cannot spawn one `agy` per turn — and the poll
  // above keeps every other surface aligned with the result.
  const lastSettle = useRef(settleTick)
  useEffect(() => {
    if (!active) {
      lastSettle.current = settleTick
      return
    }
    if (settleTick === lastSettle.current) return
    lastSettle.current = settleTick
    void refresh(true)
  }, [active, settleTick])

  return {
    quota,
    loading: active && !quota && !loaded.failed && !failed,
    refreshing,
    failed: failed || (active && !quota && loaded.failed === true),
    denied: authDenied,
    refresh,
    retryLoad: loaded.retry,
  }
}

type Tone = 'normal' | 'warn' | 'danger' | 'disabled'

interface BucketReading {
  readonly bucket: UsageQuotaBucket
  readonly group: string
  readonly fraction: number | null
  readonly percent: number | null
  readonly tone: Tone
}

/**
 * One quota POOL — `Gemini Models` and `Claude and GPT models` are separate
 * pools with independent 5-hour and weekly limits, so they never share a
 * verdict. Antigravity reports them as `groups`; a group absent from the
 * payload is still shown, as unavailable, rather than silently dropped.
 */
interface QuotaPool {
  readonly name: string
  readonly description?: string
  /** The 5-hour window, when this pool reports one. */
  readonly fiveHour?: BucketReading
  /** The weekly window, when this pool reports one. */
  readonly weekly?: BucketReading
  /** Every reading in the pool, for the "worst" verdict the pool's own badge uses. */
  readonly readings: readonly BucketReading[]
  /** Worst tone WITHIN this pool only. One exhausted pool never colours another. */
  readonly tone: Tone
  /** Whether every measurable window in this pool is exhausted. */
  readonly exhausted: boolean
}

function toneOf(disabled: boolean, percent: number | null): Tone {
  if (disabled) return 'disabled'
  if (percent === null) return 'normal'
  if (percent <= 0) return 'danger'
  if (percent <= 20) return 'warn'
  return 'normal'
}

function toReading(bucket: UsageQuotaBucket, group: string): BucketReading {
  const disabled = bucket.disabled === true
  const fraction = bucket.remainingFraction === null || disabled
    ? null
    : Math.max(0, Math.min(1, bucket.remainingFraction))
  const percent = fraction === null ? null : Math.round(fraction * 100)
  return { bucket, group, fraction, percent, tone: toneOf(disabled, percent) }
}

/** Windows in display order: the 5-hour window always precedes the weekly one. */
function windowRank(bucket: UsageQuotaBucket): number {
  if (bucket.window === '5h') return 0
  if (bucket.window === 'weekly') return 1
  return 2
}

function poolOf(group: UsageQuotaGroup): QuotaPool {
  const readings = [...group.buckets]
    .sort((left, right) => windowRank(left) - windowRank(right))
    .map(bucket => toReading(bucket, group.name))
  const measurable = readings.filter(reading => reading.percent !== null)
  // A pool is exhausted only when it has something to run out of AND all of it
  // is gone. An all-disabled pool (no applicable window) is NOT exhausted.
  const exhausted = measurable.length > 0 && measurable.every(reading => reading.percent === 0)
  const tone: Tone = readings.some(reading => reading.tone === 'danger') ? 'danger'
    : readings.some(reading => reading.tone === 'warn') ? 'warn'
      : readings.every(reading => reading.tone === 'disabled') ? 'disabled' : 'normal'
  return {
    name: group.name,
    ...(group.description === undefined ? {} : { description: group.description }),
    fiveHour: readings.find(reading => reading.bucket.window === '5h'),
    weekly: readings.find(reading => reading.bucket.window === 'weekly'),
    readings,
    tone,
    exhausted,
  }
}

/** Every pool in report order, independent of each other. */
function poolsOf(quota: UsageQuotaStatus | undefined): QuotaPool[] {
  return (quota?.groups ?? []).map(poolOf)
}

/** A short, human pool name: Antigravity names them for humans, so keep that. */
function poolLabel(pool: QuotaPool, t: Translate): string {
  if (/gemini/i.test(pool.name)) return t('quotaPoolGemini')
  if (/claude|gpt/i.test(pool.name)) return t('quotaPoolThirdParty')
  return pool.name
}

function quotaWindowLabel(bucket: UsageQuotaBucket, t: Translate): string {
  if (bucket.window === '5h') return t('quotaWindow5h')
  if (bucket.window === 'weekly') return t('quotaWindowWeekly')
  return bucket.name
}

/**
 * The same two windows, named for a ~232px-wide card.
 *
 * The full labels ("5-hour limit", "Weekly limit") do not fit beside a name and
 * a percentage, and an unlabelled bar is exactly the ambiguity this card must
 * not have. The compact form keeps the distinction and the full name stays in
 * the accessible label and the panel.
 */
function compactWindowLabel(bucket: UsageQuotaBucket, t: Translate): string {
  if (bucket.window === '5h') return t('quotaWindow5hShort')
  if (bucket.window === 'weekly') return t('quotaWindowWeeklyShort')
  return bucket.name
}

function parseReset(resetTime: string | null | undefined): Date | undefined {
  if (!resetTime) return undefined
  const parsed = new Date(resetTime)
  return Number.isFinite(parsed.getTime()) ? parsed : undefined
}

function formatReset(resetTime: string | null | undefined): string {
  const parsed = parseReset(resetTime)
  if (parsed === undefined) return resetTime ?? ''
  return parsed.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/**
 * The reset time as a card-sized stamp.
 *
 * Always 24-hour with no AM/PM marker: `hour12: false` is what guarantees that,
 * because the surrounding locale may otherwise pick a 12-hour clock. A 5-hour
 * window resets inside the same day, so the clock time is the whole story; a
 * weekly window needs the date or "18:29" would be ambiguous.
 */
function formatResetCompact(reading: BucketReading): string {
  const parsed = parseReset(reading.bucket.resetTime)
  if (parsed === undefined) return ''
  const hour12 = false
  if (reading.bucket.window === 'weekly') {
    return parsed.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12 })
  }
  return parsed.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12 })
}

function formatTime(timestamp: number | null): string {
  if (timestamp === null) return ''
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

function readingValue(reading: BucketReading, t: Translate): string {
  if (reading.bucket.disabled === true) return t('quotaDisabled')
  if (reading.percent !== null && reading.percent <= 0) return t('quotaExhausted')
  return reading.percent === null ? t('unknown') : t('quotaRemaining', { pct: reading.percent })
}

/** Shared empty/error/loading explanation, phrased for a readout rather than a form. */
function QuotaNotice({ state, t }: { state: QuotaLoader; t: Translate }) {
  if (state.denied) return <p role="alert" className="agy-quota-notice">{t('quotaDenied')}</p>
  if (state.loading) return <p role="status" className="agy-quota-notice">{t('loading')}</p>
  if (state.failed || state.quota?.status === 'unavailable') {
    return <p role="alert" className="agy-quota-notice">
      {state.quota?.errorCode === 'ACP_AUTH_REQUIRED' ? t('quotaAuthRequired') : t('quotaLoadFailed')}
    </p>
  }
  if (state.quota && poolsOf(state.quota).length === 0
    && state.quota.status !== 'idle' && state.quota.status !== 'refreshing') {
    return <p role="status" className="agy-quota-notice">{t('quotaEmpty')}</p>
  }
  return null
}

function Bar({ reading, label, t }: { reading: BucketReading; label: string; t: Translate }) {
  const ratio = reading.bucket.disabled === true ? 0 : reading.fraction ?? 0
  return <div className="agy-usage-bar" role="progressbar" aria-label={label}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={reading.percent ?? 0}>
    <div className="agy-usage-fill" data-tone={reading.tone} style={{ transform: `translateX(${(ratio - 1) * 100}%)` }} />
  </div>
}

/**
 * The sidebar footer card.
 *
 * Registers into `sidebar.footer.action` — the list the shell draws directly
 * above the Settings seat — so it reads as a bottom-pinned sibling of Settings
 * rather than a global panel icon.
 *
 * Per-pool independence is the whole point here: the card shows ONE row per
 * pool, each with its own verdict. A pool that ran out never implies the other
 * one did, so there is no single global "tone" for the card.
 */
export function QuotaFooterEntry({ wide, showQuota, open, settleTick = 0, t }: {
  readonly wide: boolean
  readonly showQuota: boolean
  readonly open: () => void
  /** Increments when the visible conversation finishes a turn. */
  readonly settleTick?: number
  readonly t: Translate
}) {
  const state = useQuota(showQuota, settleTick)
  // A disabled toggle registers nothing visible and polls nothing.
  if (!showQuota) return null
  const pools = poolsOf(state.quota)
  const label = pools.length === 0
    ? t('quotaTitle')
    : `${t('quotaTitle')} · ${pools.map(pool => `${poolLabel(pool, t)} ${pool.exhausted ? t('quotaExhausted') : worstText(pool, t)}`).join(' · ')}`

  if (!wide) {
    // The rail has room for ONE glyph: show the most constrained pool, and let
    // the panel carry the rest. Never merge the two pools into one number.
    const tightestPool = tightestPoolOf(pools)
    return <button type="button" className="agy-quota-rail" aria-label={label} title={label} onClick={open}>
      <QuotaRing reading={tightestPool?.readings.find(r => r.percent !== null)} tone={tightestPool?.tone ?? 'normal'} size={18} />
    </button>
  }
  return <button type="button" className="agy-quota-foot" aria-label={label} title={label} onClick={open}>
    <span className="agy-quota-foot-top">
      <span className="agy-quota-foot-name">{t('quotaTitle')}</span>
      <span className="agy-quota-foot-spacer" />
      {state.loading && <span className="agy-quota-foot-value">{t('loading')}</span>}
    </span>
    {(state.quota?.status === 'stale' || state.quota?.status === 'unavailable') && <span className="agy-quota-foot-stamp">
      {state.quota?.status === 'stale' && <span data-stale="true">{t('quotaStaleShort')}</span>}
      {state.quota?.status === 'unavailable' && <span data-stale="true">{t('quotaUnavailable')}</span>}
    </span>}
    {pools.map(pool => <PoolRow key={pool.name} pool={pool} t={t} />)}
  </button>
}

/** The lowest remaining fraction inside one pool — its own bottleneck. */
function poolBottleneck(pool: QuotaPool): BucketReading | undefined {
  return pool.readings.reduce<BucketReading | undefined>(
    (worst, reading) => reading.fraction === null ? worst
      : worst === undefined || (worst.fraction !== null && reading.fraction < worst.fraction) ? reading : worst,
    undefined)
}

function worstText(pool: QuotaPool, t: Translate): string {
  const bottleneck = poolBottleneck(pool)
  if (bottleneck === undefined) {
    return pool.readings.every(reading => reading.tone === 'disabled') ? t('quotaDisabled') : t('unknown')
  }
  return readingValue(bottleneck, t)
}

/** Choose a pool for a single glyph without ever combining the two. */
function tightestPoolOf(pools: readonly QuotaPool[]): QuotaPool | undefined {
  return pools.reduce<QuotaPool | undefined>((worst, pool) => {
    if (worst === undefined) return pool
    const a = poolBottleneck(pool)?.fraction ?? null
    const b = poolBottleneck(worst)?.fraction ?? null
    if (a === null) return worst
    if (b === null) return pool
    return a < b ? pool : worst
  }, undefined)
}

/**
 * One window of one pool.
 *
 * The window's NAME lives in the shared column header, not on every bar: that
 * is what frees the horizontal space the bar needs. Each line therefore carries
 * only its reading, its bar, and (when agy reports one) its reset time.
 */
function PoolWindowLine({ pool, reading, t }: {
  readonly pool: QuotaPool
  readonly reading: BucketReading
  readonly t: Translate
}) {
  const poolName = poolLabel(pool, t)
  const windowText = quotaWindowLabel(reading.bucket, t)
  const reset = formatResetCompact(reading)
  return <span className="agy-quota-foot-window" data-tone={reading.tone}>
    <span className="agy-quota-foot-window-row">
      <span className="agy-quota-foot-window-value" data-tone={reading.tone}
        data-exhausted={reading.percent === 0 ? 'true' : undefined}
        data-disabled={reading.tone === 'disabled' ? 'true' : undefined}>
        {readingValue(reading, t)}
      </span>
      <span className="agy-quota-foot-window-bar">
        <Bar reading={reading} label={`${poolName} ${windowText}`} t={t} />
      </span>
    </span>
    {/* The window NAME rides the reset line, so a window costs two rows, not three. */}
    <span className="agy-quota-foot-window-reset">
      <span className="agy-quota-foot-window-label">{compactWindowLabel(reading.bucket, t)}</span>
      {reset && <span className="agy-quota-foot-window-reset-time">{reset} {t('quotaResetSuffix')}</span>}
    </span>
  </span>
}

/**
 * One pool in the footer: its name, its own verdict, then ONE LABELLED line per
 * window. The label is what makes the two bars distinguishable — a bare bar
 * next to a percentage says nothing about which limit it belongs to.
 */
function PoolRow({ pool, t }: { readonly pool: QuotaPool; readonly t: Translate }) {
  const columns = pool.fiveHour !== undefined && pool.weekly !== undefined ? 2 : 1
  return <span className="agy-quota-foot-pool" data-tone={pool.tone}>
    <span className="agy-quota-foot-pool-head">
      <span className="agy-quota-foot-pool-name">{poolLabel(pool, t)}</span>
      <span className="agy-quota-foot-pool-value" data-tone={pool.tone}>
        {pool.exhausted ? t('quotaPoolExhausted') : worstText(pool, t)}
      </span>
    </span>
    {/* No header row: each window's name sits on its own reset line. */}
    <span className="agy-quota-foot-windows" data-windows={columns}>
      {pool.fiveHour && <PoolWindowLine pool={pool} reading={pool.fiveHour} t={t} />}
      {pool.weekly && <PoolWindowLine pool={pool} reading={pool.weekly} t={t} />}
      {pool.fiveHour === undefined && pool.weekly === undefined && pool.readings.map(reading =>
        <PoolWindowLine key={reading.bucket.id} pool={pool} reading={reading} t={t} />)}
    </span>
  </span>
}

/** A ring filled by ONE reading; `size` matches the seat it sits in. */
function QuotaRing({ reading, tone, size }: {
  readonly reading?: BucketReading
  readonly tone: Tone
  readonly size: number
}) {
  const radius = 5.5
  const circumference = 2 * Math.PI * radius
  const filled = (reading?.fraction ?? 0) * circumference
  return <svg viewBox="0 0 14 14" width={size} height={size} aria-hidden="true" data-tone={tone} className="agy-quota-ring">
    <circle className="agy-quota-ring-track" cx="7" cy="7" r={radius} />
    <circle className="agy-quota-ring-fill" cx="7" cy="7" r={radius}
      strokeDasharray={`${filled} ${circumference}`} transform="rotate(-90 7 7)" />
  </svg>
}

/**
 * One cell of the 2x2 grid: a single window of a single pool.
 *
 * This is the unit the user reads — "Gemini, 5 hours, 96%" — so its ARIA label
 * names both dimensions instead of relying on visual position.
 */
function PoolCell({ pool, window: labelKey, reading, t }: {
  readonly pool: QuotaPool
  readonly window: 'quotaGrid5h' | 'quotaGridWeekly'
  readonly reading?: BucketReading
  readonly t: Translate
}) {
  const poolName = poolLabel(pool, t)
  const windowText = t(labelKey)
  if (reading === undefined) {
    return <div className="agy-quota-cell" data-empty="true" aria-label={`${poolName} ${windowText}`}>
      <span className="agy-quota-window-head">
        <span className="agy-quota-window-label">{windowText}</span>
        <span className="agy-quota-window-value agy-muted">{t('quotaNoWindows')}</span>
      </span>
    </div>
  }
  const reset = formatResetCompact(reading)
  return <div className="agy-quota-cell" data-tone={reading.tone} aria-label={`${poolName} ${windowText}`}>
    <span className="agy-quota-window-head">
      <span className="agy-quota-window-label">{windowText}</span>
      <span className="agy-quota-window-value"
        data-exhausted={reading.percent === 0 ? 'true' : undefined}
        data-disabled={reading.tone === 'disabled' ? 'true' : undefined}>
        {readingValue(reading, t)}
      </span>
    </span>
    <span className="agy-quota-window-bar">
      <Bar reading={reading} label={`${poolName} ${windowText}`} t={t} />
    </span>
    {reset !== '' && <span className="agy-quota-window-reset">{reset} {t('quotaResetSuffix')}</span>}
  </div>
}

/**
 * The main-area panel the card opens.
 *
 * Lays the pools out as a 2x2 grid: one ROW per pool, one COLUMN per window.
 * The row header carries the pool's own verdict, so an exhausted GPT/Claude
 * pool is legible next to a healthy Gemini pool without either colour bleeding
 * into the other.
 */
export function QuotaPanel({ close, t }: { readonly close: () => void; readonly t: Translate }) {
  // The panel polls the Host cache like the sidebar card does; the previous
  // 60s interval spawned an `agy` probe every minute just to look at it.
  const state = useQuota(true)

  const pools = poolsOf(state.quota)
  const updated = formatTime(state.quota?.updatedAt ?? null)
  const gridColumns = ['', t('quotaGrid5h'), t('quotaGridWeekly')]

  return <section className="agy-quota-panel" data-agy-quota-panel="true" aria-label={t('quotaTitle')}>
    <header className="agy-quota-panel-head">
      <div className="agy-quota-panel-title">
        <h2>{t('quotaTitle')}</h2>
        <div className="agy-quota-meta">
          {state.quota && <small className="agy-muted" data-status={state.quota.status}>
            {t(state.quota.status === 'ready' ? 'quotaReady'
              : state.quota.status === 'stale' ? 'quotaStale'
                : state.quota.status === 'unavailable' ? 'quotaUnavailable' : 'quotaIdle')}
          </small>}
          {updated && <small className="agy-muted">{t('quotaUpdated', { time: updated })}</small>}
        </div>
      </div>
      <div className="agy-quota-panel-actions">
        <button type="button" disabled={state.denied || state.refreshing}
          onClick={() => void state.refresh(false)}>
          {t(state.refreshing ? 'quotaRefreshing' : 'quotaRefresh')}
        </button>
        <button type="button" onClick={close}>{t('quotaClosePanel')}</button>
      </div>
    </header>
    <QuotaNotice state={state} t={t} />
    {pools.length > 0 && <>
      <p className="agy-muted agy-quota-pool-hint">{t('quotaPoolHint')}</p>
      <div className="agy-quota-grid" role="table" aria-label={t('quotaPoolLabel')}>
        <div className="agy-quota-grid-head" role="row">
          {gridColumns.map((text, index) => <div key={text || `corner-${index}`} role="columnheader"
            className="agy-quota-grid-col">{text}</div>)}
        </div>
        {pools.map(pool => <div className="agy-quota-grid-row" role="row" key={pool.name} data-tone={pool.tone}>
          <div role="rowheader" className="agy-quota-grid-pool" title={pool.description || undefined}>
            <span className="agy-quota-grid-pool-name">{poolLabel(pool, t)}</span>
            <span className="agy-quota-grid-pool-state" data-tone={pool.tone}>
              {pool.exhausted ? t('quotaPoolExhausted') : t('quotaPoolOk')}
            </span>
          </div>
          <div role="cell"><PoolCell pool={pool} window="quotaGrid5h" reading={pool.fiveHour} t={t} /></div>
          <div role="cell"><PoolCell pool={pool} window="quotaGridWeekly" reading={pool.weekly} t={t} /></div>
        </div>)}
      </div>
    </>}
    {state.quota?.description && <small className="agy-muted">{state.quota.description}</small>}
  </section>
}


/* ------------------------------------------------------------------ *
 * Slot adapters
 *
 * These are the components handed to `slots.register`. They own the wiring the
 * presentational halves above must not know about: the stored settings document
 * (never a draft), the layout service, and the bound translator.
 * ------------------------------------------------------------------ */

interface ConfigFormLike {
  getSnapshot(): { status: string; value: Record<string, unknown> | undefined }
  subscribe(listener: () => void): () => void
}

interface ConfigFormsLike {
  get(id: string): ConfigFormLike
}

/** One row of the session list; `retainedBy.mainView` marks the visible one. */
interface SessionRowLike {
  readonly retainedBy: Readonly<{ mainView?: number }>
  /** Host running state: true while a turn streams in that session. */
  readonly running?: boolean
}

interface SessionListStateLike {
  readonly byId: Record<string, SessionRowLike>
}

interface SessionsLike {
  readonly list: {
    getSnapshot(): SessionListStateLike
    subscribe(listener: () => void): () => void
  }
  binding(id: string): {
    readonly session: { readonly projections: { faceOf(key: string): {
      getSnapshot(): unknown
      subscribe(listener: () => void): () => void
    } } }
  } | undefined
}

/**
 * The conversation currently on screen.
 *
 * Mirrors the rule the Settings page uses: exactly one session may be retained
 * by `mainView`. Zero or several means the answer is unknown, and an unknown
 * session must never be assumed to be an Antigravity one.
 */
function useMainSessionId(sessions: SessionsLike | undefined): string | undefined {
  // These two callbacks are part of React's dependency comparison, so they must
  // keep a stable identity across renders: an inline arrow would resubscribe on
  // every render.
  const subscribe = useMemo(
    () => sessions ? (listener: () => void) => sessions.list.subscribe(listener) : NO_SUBSCRIBE,
    [sessions],
  )
  const getSnapshot = useMemo(
    () => sessions ? () => sessions.list.getSnapshot() : NO_VALUE,
    [sessions],
  )
  const list = useSyncExternalStore(subscribe, getSnapshot, NO_VALUE)
  return mainSessionIdOf(list)
}

/** Pure so it can be memoised by the caller and unit-tested on its own. */
function mainSessionIdOf(list: SessionListStateLike | undefined): string | undefined {
  if (list === undefined) return undefined
  const ids = Object.keys(list.byId)
  const retained = ids.filter(id => ((list.byId[id]?.retainedBy.mainView) ?? 0) > 0)
  return retained.length === 1 ? retained[0] : undefined
}

/**
 * Counts finished turns of the visible conversation.
 *
 * `0` until a turn settles, then `1`, `2`, … — a counter rather than a boolean
 * so a surface can react to every completion. Switching conversations re-arms
 * the watcher without counting the switch itself as a finished turn.
 */
function useTurnSettleTick(sessions: SessionsLike | undefined, sessionId: string | undefined): number {
  const subscribe = useMemo(
    () => sessions ? (listener: () => void) => sessions.list.subscribe(listener) : NO_SUBSCRIBE,
    [sessions],
  )
  const getSnapshot = useMemo(() => sessions ? () => sessions.list.getSnapshot() : NO_VALUE, [sessions])
  const list = useSyncExternalStore(subscribe, getSnapshot, NO_VALUE) as SessionListStateLike | undefined
  const running = sessionId !== undefined && list?.byId[sessionId]?.running === true
  const [tick, setTick] = useState(0)
  const lastSession = useRef(sessionId)
  const wasRunning = useRef(running)
  useEffect(() => {
    if (lastSession.current !== sessionId) {
      lastSession.current = sessionId
      wasRunning.current = running
      return
    }
    if (wasRunning.current && !running) setTick(value => value + 1)
    wasRunning.current = running
  }, [running, sessionId])
  return tick
}

/**
 * Whether the visible conversation is running THIS plugin's provider.
 *
 * Read from the live `modelSelection` projection rather than from a draft: a
 * session that merely has Antigravity selected but has not started still counts,
 * because that is what the user is looking at.
 */
function useConversationIsAntigravity(sessions: SessionsLike | undefined, sessionId: string | undefined): boolean {
  const face = useMemo(
    () => sessions !== undefined && sessionId !== undefined
      ? sessions.binding(sessionId)?.session.projections.faceOf('modelSelection')
      : undefined,
    [sessions, sessionId],
  )
  const subscribe = useMemo(
    () => face ? (listener: () => void) => face.subscribe(listener) : NO_SUBSCRIBE,
    [face],
  )
  const getSnapshot = useMemo(
    () => face ? () => face.getSnapshot() : NO_VALUE,
    [face],
  )
  const value = useSyncExternalStore(subscribe, getSnapshot, NO_VALUE)
  if (value === null || typeof value !== 'object') return false
  const record = value as { next?: { provider?: unknown } | null, lastUsed?: { provider?: unknown } | null }
  const provider = record.next?.provider ?? record.lastUsed?.provider
  return provider === 'antigravity'
}

interface LayoutLike {
  selectPanel(panelId: string | null): void
}

const NO_SUBSCRIBE = () => () => {}
const NO_VALUE = () => undefined

/**
 * Read `showSidebarQuota` from the STORED profile document.
 *
 * Deliberately not from a Settings draft: an unsaved toggle must not move the
 * sidebar, while a landed save flips it live. Until the document loads the
 * answer is `false`, so a cold start never flashes a quota card.
 */
function useSidebarQuotaSettings(configForms: ConfigFormsLike | undefined): {
  readonly enabled: boolean
  readonly scope: 'antigravity' | 'always'
} {
  const form = configForms?.get('antigravity')
  const subscribe = useMemo(
    () => form ? (listener: () => void) => form.subscribe(listener) : NO_SUBSCRIBE,
    [form],
  )
  const getSnapshot = useMemo(
    () => form ? () => form.getSnapshot() : NO_VALUE,
    [form],
  )
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, NO_VALUE)
  const ready = snapshot?.status === 'ready'
  return {
    enabled: ready && snapshot.value?.showSidebarQuota === true,
    // An unknown scope falls back to the narrower one: never show more than asked.
    scope: snapshot?.value?.showSidebarQuotaScope === 'always' ? 'always' : 'antigravity',
  }
}

/** `sidebar.footer.action` contributor: the collapsed rail and the expanded card. */
export function QuotaFooterSlot({ wide, configForms, layout, sessions, t }: {
  readonly wide?: boolean
  readonly configForms?: ConfigFormsLike
  readonly layout?: LayoutLike
  readonly sessions?: SessionsLike
  readonly t: Translate
}) {
  const { enabled, scope } = useSidebarQuotaSettings(configForms)
  const sessionId = useMainSessionId(sessions)
  const isAntigravity = useConversationIsAntigravity(sessions, sessionId)
  const settleTick = useTurnSettleTick(sessions, sessionId)
  // `always` ignores the conversation; `antigravity` requires proving it.
  const visible = enabled && (scope === 'always' || isAntigravity)
  return <QuotaFooterEntry
    wide={wide !== false}
    showQuota={visible}
    settleTick={settleTick}
    open={() => { layout?.selectPanel(QUOTA_PANEL_ID) }}
    t={t}
  />
}

/** `main` contributor: the panel the footer card opens. */
export function QuotaPanelSlot({ layout, t }: { readonly layout?: LayoutLike; readonly t: Translate }) {
  return <QuotaPanel t={t} close={() => { layout?.selectPanel(null) }} />
}
