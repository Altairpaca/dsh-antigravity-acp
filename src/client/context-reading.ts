/**
 * The arithmetic behind the Antigravity context meter.
 *
 * Kept in a plain module (no JSX, no React) because it is the part worth
 * pinning in tests: the meter's whole point is that the parts add up to the
 * total, and that the total never outgrows the window.
 */

export type RowKey = 'messages' | 'tools' | 'system' | 'builtin'

export interface ContextRow {
  readonly key: RowKey
  readonly tokens: number
}

export interface ContextReading {
  /** agy's reported occupancy, clamped to the window. */
  readonly used: number
  /** agy's context window, in tokens. */
  readonly window: number
  /** The sum of `rows`: the figure the ring and the headline report. */
  readonly total: number
  readonly percent: number
  readonly rows: readonly ContextRow[]
}

function finiteCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Turn the two projections into one self-consistent reading.
 *
 * Three invariants the UI depends on:
 * - the rows always sum to `total`;
 * - `total` never exceeds `window` (so the meter cannot print >100% or a
 *   six-digit number against a smaller window);
 * - a heuristic that over-prices the DSH surface is scaled into the window
 *   instead of printing parts larger than the whole.
 *
 * `builtin` is the residual: everything agy counts that DSH never recorded —
 * agy's own system prompt, its built-in tool schemas, and the tool traffic
 * (file reads, command output) that lives only in agy's context.
 */
export function contextReadingOf(pressure: unknown, breakdown: unknown): ContextReading | undefined {
  const p = asRecord(pressure)
  const window = finiteCount(p?.contextWindow)
  if (window <= 0) return undefined

  const used = Math.min(finiteCount(p?.pressureTokens), window)
  const b = asRecord(breakdown)
  const rawMessages = finiteCount(b?.messageTokens)
  const rawTools = finiteCount(b?.toolsTokens)
  const rawSystem = finiteCount(b?.systemTokens)
  const rawVisible = rawMessages + rawTools + rawSystem
  const scale = rawVisible > window && rawVisible > 0 ? window / rawVisible : 1
  const messages = Math.round(rawMessages * scale)
  const tools = Math.round(rawTools * scale)
  const system = Math.round(rawSystem * scale)
  const visible = messages + tools + system

  const total = Math.min(Math.max(used, visible), window)
  // Rounding can move the scaled rows by a token or two; the residual takes the
  // exact remainder so `rows` sums to `total` without exception.
  const builtin = Math.max(0, total - visible)
  const rows: ContextRow[] = [
    { key: 'messages', tokens: messages },
    { key: 'tools', tokens: tools },
    { key: 'system', tokens: system },
    { key: 'builtin', tokens: builtin },
  ]
  const exact = rows.reduce((acc, row) => acc + row.tokens, 0)
  return {
    used,
    window,
    total: exact,
    percent: Math.min(100, Math.round((exact / window) * 100)),
    rows,
  }
}

/**
 * Compact token count: 402K / 1.05M.
 *
 * Millions keep two significant decimals because the figure this meter is read
 * against is usually a model window (828400, 1048576): "1M" would hide the
 * 48,576-token difference between the two windows.
 */
export function formatTokens(value: number): string {
  if (value < 1_000) return String(value)
  if (value < 1_000_000) {
    const thousands = value / 1_000
    return `${thousands >= 100 ? String(Math.round(thousands)) : String(Math.round(thousands * 10) / 10)}K`
  }
  return `${Math.round((value / 1_000_000) * 100) / 100}M`
}
