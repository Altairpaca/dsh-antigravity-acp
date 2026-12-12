import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { contextReadingOf, formatTokens } from './context-reading.ts'
import type { RowKey } from './context-reading.ts'
import type { Translate } from './ui-copy.ts'

/**
 * The context meter for an Antigravity conversation.
 *
 * DSH's native meter is fed by the generic `contextPressure` fold, which prices
 * "what this request carries". That is exactly right for an adapter that sends
 * the whole transcript on every request — and exactly wrong for ACP: `agy`
 * keeps its own context, so its window occupancy counts the files it read and
 * the commands it ran, none of which live in DSH's transcript. The native
 * meter therefore showed a provider-exact total next to three DSH-only parts
 * that could never add up to it (measured: parts ≈ 14k against 402k of real
 * agy occupancy).
 *
 * This meter replaces it for Antigravity conversations only:
 *
 * - the total is agy's own reported occupancy, clamped to its window;
 * - the parts are DSH's heuristic composition PLUS one residual bucket that
 *   absorbs everything agy counts but DSH cannot see, so the parts sum to the
 *   total by construction instead of merely looking broken.
 *
 * The native meter is hidden visually (see styles.ts, `[data-agy-context]`)
 * rather than by withholding provider data: `request/context` keeps its
 * contextWindow so other surfaces that read it (usage statistics, the
 * model catalog) stay correct.
 */

interface Face<T = unknown> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface SessionRowLike {
  readonly retainedBy: Readonly<{ mainView?: number }>
}

interface SessionListStateLike {
  readonly byId: Record<string, SessionRowLike | undefined>
}

/** The slice of the `sessions` service this component reads. */
export interface SessionsLike {
  readonly list: Face<SessionListStateLike>
  binding(id: string): {
    readonly session: {
      readonly projections: { faceOf(key: string): Face | undefined }
    }
  } | undefined
}

const NO_SUBSCRIBE = () => () => {}
const NO_VALUE = () => undefined

/** Attribute marking the composer dock that hosts this meter. */
export const DOCK_ATTRIBUTE = 'data-agy-context'

/** The conversation currently on screen, using the same rule as the quota card. */
function useMainSessionId(sessions: SessionsLike | undefined): string | undefined {
  const subscribe = useMemo(
    () => sessions ? (listener: () => void) => sessions.list.subscribe(listener) : NO_SUBSCRIBE,
    [sessions],
  )
  const getSnapshot = useMemo(() => sessions ? () => sessions.list.getSnapshot() : NO_VALUE, [sessions])
  const list = useSyncExternalStore(subscribe, getSnapshot, NO_VALUE) as SessionListStateLike | undefined
  if (list === undefined) return undefined
  const retained = Object.keys(list.byId).filter(id => ((list.byId[id]?.retainedBy.mainView) ?? 0) > 0)
  return retained.length === 1 ? retained[0] : undefined
}

function useFace(face: Face | undefined): unknown {
  const subscribe = useMemo(
    () => face ? (listener: () => void) => face.subscribe(listener) : NO_SUBSCRIBE,
    [face],
  )
  const getSnapshot = useMemo(() => face ? () => face.getSnapshot() : NO_VALUE, [face])
  return useSyncExternalStore(subscribe, getSnapshot, NO_VALUE)
}

function faceOf(sessions: SessionsLike | undefined, sessionId: string | undefined, key: string): Face | undefined {
  if (sessions === undefined || sessionId === undefined) return undefined
  return sessions.binding(sessionId)?.session.projections.faceOf(key)
}

interface SelectionReading {
  readonly provider: string | undefined
  readonly model: string | undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function selectionOf(value: unknown): SelectionReading {
  const record = asRecord(value)
  const next = asRecord(record?.next)
  const lastUsed = asRecord(record?.lastUsed)
  const provider = next?.provider ?? lastUsed?.provider
  const model = next?.model ?? lastUsed?.model
  return {
    provider: typeof provider === 'string' ? provider : undefined,
    model: typeof model === 'string' ? model : undefined,
  }
}

/** Ring geometry, identical to the native meter so the two never look unlike. */
const RADIUS = 5.5
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

const ROW_LABEL: Record<RowKey, 'agyCtxMessages' | 'agyCtxTools' | 'agyCtxSystem' | 'agyCtxBuiltin'> = {
  messages: 'agyCtxMessages',
  tools: 'agyCtxTools',
  system: 'agyCtxSystem',
  builtin: 'agyCtxBuiltin',
}

/** Popover width in CSS px; also the clamp margin used when positioning. */
const PANEL_WIDTH = 272

export interface AgyContextMeterProps {
  readonly sessions?: SessionsLike
  readonly t: Translate
}

export function AgyContextMeter({ sessions, t }: AgyContextMeterProps) {
  const sessionId = useMainSessionId(sessions)
  const selection = selectionOf(useFace(faceOf(sessions, sessionId, 'modelSelection')))
  const pressure = useFace(faceOf(sessions, sessionId, 'contextPressure'))
  const breakdown = useFace(faceOf(sessions, sessionId, 'contextBreakdown'))
  const reading = contextReadingOf(pressure, breakdown)
  const visible = selection.provider === 'antigravity' && reading !== undefined

  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<{ left: number, bottom: number } | undefined>(undefined)

  // Hide the native meter only while this one is actually on screen, and only
  // inside this composer's dock: both meters read the same projection, and two
  // readings of the same number are worse than none.
  useEffect(() => {
    const dock = rootRef.current?.closest('[data-composer-dock]')
    if (dock === null || dock === undefined) return
    if (visible) dock.setAttribute(DOCK_ATTRIBUTE, '1')
    else dock.removeAttribute(DOCK_ATTRIBUTE)
    return () => { dock.removeAttribute(DOCK_ATTRIBUTE) }
  }, [visible])

  // A conversation switch can remove the meter while its panel is open.
  useEffect(() => {
    if (!visible && open) setOpen(false)
  }, [visible, open])

  useEffect(() => {
    if (!open) return
    const trigger = triggerRef.current
    if (trigger === null) return
    const rect = trigger.getBoundingClientRect()
    // `window.innerWidth` is the live viewport; the documentElement fallback
    // keeps the placement sane in a headless/DOM test host that exposes no
    // window metrics, where an unguarded NaN would reach the CSS.
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || PANEL_WIDTH + 16
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0
    const left = Math.max(8, Math.min(rect.left, viewportWidth - PANEL_WIDTH - 8))
    setAnchor({ left, bottom: Math.max(8, viewportHeight - rect.top + 8) })
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (!visible || reading === undefined) return null

  const percent = reading.percent
  const tone = percent >= 90 ? 'danger' : percent >= 75 ? 'warn' : 'normal'
  const label = t('agyCtxAria', { percent })

  return <div ref={rootRef} className="agy-ctx" data-tone={tone}>
    <button
      ref={triggerRef}
      type="button"
      className="agy-ctx-trigger"
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={label}
      onClick={() => { setOpen(!open) }}
    >
      <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
        <circle className="agy-ctx-track" cx="7" cy="7" r={RADIUS} />
        <circle
          className="agy-ctx-fill"
          cx="7"
          cy="7"
          r={RADIUS}
          strokeDasharray={`${CIRCUMFERENCE * percent / 100} ${CIRCUMFERENCE}`}
          transform="rotate(-90 7 7)"
        />
      </svg>
      <span className="agy-ctx-percent">{`${percent}%`}</span>
    </button>
    {open && anchor !== undefined && createPortal(
      <div
        ref={panelRef}
        className="agy-ctx-panel"
        style={{ left: anchor.left, bottom: anchor.bottom, width: PANEL_WIDTH }}
        role="dialog"
        aria-label={t('agyCtxTitle')}
      >
        <div className="agy-ctx-head">
          <span className="agy-ctx-title">{t('agyCtxTitle')}</span>
          <span className="agy-ctx-head-percent" data-tone={tone}>{`${percent}%`}</span>
          <span className="agy-ctx-figures">
            {`${formatTokens(reading.total)} / ${formatTokens(reading.window)}`}
          </span>
        </div>
        <div className="agy-ctx-bar" aria-hidden="true">
          {reading.rows.filter(row => row.tokens > 0).map(row => (
            <div
              key={row.key}
              className="agy-ctx-segment"
              data-row={row.key}
              style={{ width: `${reading.total > 0 ? percent * row.tokens / reading.total : 0}%` }}
            />
          ))}
        </div>
        <dl className="agy-ctx-rows">
          {reading.rows.map(row => (
            <div key={row.key} className="agy-ctx-row">
              <dt>
                <span className="agy-ctx-swatch" data-row={row.key} aria-hidden="true" />
                {t(ROW_LABEL[row.key])}
              </dt>
              <dd>{formatTokens(row.tokens)}</dd>
            </div>
          ))}
        </dl>
        <div className="agy-ctx-foot">
          <span className="agy-ctx-window">{t('agyCtxWindow', { model: selection.model ?? 'agy', size: formatTokens(reading.window) })}</span>
          <span className="agy-ctx-hint">{t('agyCtxHint')}</span>
        </div>
      </div>,
      document.body,
    )}
  </div>
}
