import { PROVIDER_ID } from '../shared/constants.ts'
import { post } from './requests.ts'

/**
 * Activity-driven freshness for the model list and the quota readout.
 *
 * The Host caches both on purpose (a probe is an `agy` subprocess, not a cheap
 * HTTP call), so "when did the user last look at this conversation" is the only
 * signal that can keep them from going stale: opening an old conversation or
 * switching its model must not show yesterday's model list or an old quota.
 *
 * Three properties matter and are what the tests pin:
 *
 * 1. It never polls. There is no interval here — the only triggers are a new
 *    visible conversation, a new Antigravity selection on it, and the initial
 *    evaluation. No agy conversation means no request at all.
 * 2. It is throttled. A 30s floor absorbs the burst that a conversation switch
 *    produces (session list → model selection → request header) so entering one
 *    conversation costs one catalogue probe and one quota read, not three.
 * 3. It is fire-and-forget. Nothing here is awaited by a render, and a failed
 *    request (signed out, Host restarted, mid-navigation) is swallowed: the
 *    surfaces that display the data own their own error states.
 */

/** Minimum gap between two activity-driven refreshes. */
export const REFRESH_THROTTLE_MS = 30_000

/** The subset of DSH's client snapshot store this module relies on. */
export interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface SessionRowLike {
  readonly retainedBy: Readonly<{ mainView?: number }>
}

interface SessionListStateLike {
  readonly byId: Record<string, SessionRowLike | undefined>
}

interface ModelSelectionProjectionLike {
  readonly projections: {
    faceOf(key: string): SnapshotSource<unknown> | undefined
  }
}

/** Structural face of the optional DSH `sessions` service used for the visible conversation. */
export interface RefreshTriggerSessions {
  readonly list: SnapshotSource<SessionListStateLike>
  binding(id: string): { readonly session: ModelSelectionProjectionLike } | undefined
}

export interface RefreshTriggerOptions {
  readonly sessions?: RefreshTriggerSessions
  /** Network action; injectable so the trigger logic is testable without a DOM. */
  readonly refresh?: () => Promise<unknown> | unknown
  /** Injected clock, for deterministic throttle tests. */
  readonly now?: () => number
  readonly throttleMs?: number
}

/**
 * The one conversation on screen.
 *
 * Same rule the quota card and the Settings page use: exactly one session may
 * be retained by `mainView`. Zero or several means the answer is unknown, and an
 * unknown session must never be assumed to be Antigravity's.
 */
export function mainSessionIdOf(list: SessionListStateLike | undefined): string | undefined {
  if (list === undefined) return undefined
  const retained = Object.keys(list.byId).filter(id => ((list.byId[id]?.retainedBy.mainView) ?? 0) > 0)
  return retained.length === 1 ? retained[0] : undefined
}

/**
 * The route the visible conversation would dispatch to, read from the live
 * `modelSelection` projection (a draft's choice included, because that is what
 * the user is looking at).
 */
export function selectionOf(value: unknown): { provider: string; model: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as {
    next?: { provider?: unknown; model?: unknown } | null
    lastUsed?: { provider?: unknown; model?: unknown } | null
  }
  const selection = record.next ?? record.lastUsed
  if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return undefined
  if (!selection.provider || !selection.model) return undefined
  return { provider: selection.provider, model: selection.model }
}

/**
 * Both reads are forced, not `catalog-status`/`usage-status`:
 *
 * - `/catalog-status` is stale-while-revalidate against the Host's reuse window
 *   (10 minutes by default), which is exactly the lag being fixed. Entering a
 *   conversation must re-probe agy so a newly added or retired model appears
 *   within seconds; the Host then announces the changed list to the picker.
 * - `/usage-refresh` is the same read the quota card and Settings already use,
 *   so all three surfaces share one snapshot. `auto: true` lets the Host's own
 *   coalescing (15s, 30s after a failure) absorb a second trigger, which is what
 *   keeps the card, the panel and this trigger from probing twice in a row.
 */
async function refreshBoth(): Promise<void> {
  await Promise.allSettled([
    post('catalog-refresh', {}),
    post('usage-refresh', { auto: true }),
  ])
}

/**
 * Install the trigger on the client context. Returns a disposer for the plugin
 * effect; every subscription it creates is released by it.
 */
export function installRefreshTriggers(options: RefreshTriggerOptions): () => void {
  const sessions = options.sessions
  if (!sessions?.list) return () => {}
  const refresh = options.refresh ?? refreshBoth
  const now = options.now ?? Date.now
  const configured = options.throttleMs
  const throttleMs = typeof configured === 'number' && Number.isFinite(configured)
    ? Math.max(0, configured)
    : REFRESH_THROTTLE_MS

  let lastFireAt = Number.NEGATIVE_INFINITY
  let lastKey: string | undefined
  let currentSessionId: string | undefined
  let currentFace: SnapshotSource<unknown> | undefined
  let detachFace: (() => void) | undefined

  const fire = (key: string): void => {
    if (key === lastKey) return
    // Marked as seen even when throttled: the data behind this key was read
    // moments ago, and re-firing on the next unrelated snapshot event would
    // defeat the floor without improving freshness.
    lastKey = key
    const at = now()
    if (at - lastFireAt < throttleMs) return
    lastFireAt = at
    try {
      void Promise.resolve(refresh()).catch(() => undefined)
    } catch {
      // A synchronous throw from an injected action must not escape into React.
    }
  }

  const evaluate = (face: SnapshotSource<unknown>): void => {
    const selection = selectionOf(face.getSnapshot())
    if (!selection || selection.provider !== PROVIDER_ID) {
      // Leaving Antigravity for another provider clears the key, so switching
      // back fires immediately instead of being deduplicated as unchanged.
      lastKey = undefined
      return
    }
    fire(`${currentSessionId}\u0000${selection.provider}\u0000${selection.model}`)
  }

  const attach = (): void => {
    const sessionId = mainSessionIdOf(sessions.list.getSnapshot())
    // Resolve the projection on every list change: the binding does not exist
    // until the conversation is opened, so "same session, new binding" is a
    // real transition that must attach instead of returning early.
    const face = sessionId === undefined
      ? undefined
      : sessions.binding(sessionId)?.session.projections.faceOf('modelSelection')
    if (sessionId === currentSessionId && face === currentFace) return
    detachFace?.()
    detachFace = undefined
    currentSessionId = sessionId
    currentFace = face
    lastKey = undefined
    if (face === undefined) return
    const listener = () => evaluate(face)
    detachFace = face.subscribe(listener)
    listener()
  }

  const detachList = sessions.list.subscribe(attach)
  attach()
  return () => {
    detachList()
    detachFace?.()
    detachFace = undefined
    currentFace = undefined
    currentSessionId = undefined
  }
}
