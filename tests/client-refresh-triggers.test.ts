import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  installRefreshTriggers,
  mainSessionIdOf,
  REFRESH_THROTTLE_MS,
  selectionOf,
  type RefreshTriggerSessions,
} from '../src/client/refresh-triggers.ts'

/**
 * Client-side freshness triggers, exercised without React or a DOM.
 *
 * The install function is deliberately plain (subscriptions in, a disposer out)
 * so the interesting behaviour — WHEN a refresh happens, and when it must not —
 * is testable without rendering a slot. The properties pinned here:
 *
 * 1. No Antigravity conversation on screen means no request at all.
 * 2. Entering one, or changing its model, refreshes within the same tick.
 * 3. Events inside the throttle floor do not produce a second request, and
 *    nothing ever fires from a timer (there is no polling).
 */

interface FakeStore<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
  set(next: T): void
}

function store<T>(initial: T): FakeStore<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function harness() {
  const list = store<{ byId: Record<string, { retainedBy: { mainView?: number } } | undefined> }>({ byId: {} })
  const faces = new Map<string, FakeStore<unknown>>()
  const sessions = {
    list,
    binding(id: string) {
      const face = faces.get(id)
      return face === undefined ? undefined : { session: { projections: { faceOf: () => face } } }
    },
  }
  const show = (id: string, selection: unknown) => {
    const face = store<unknown>(selection)
    faces.set(id, face)
    list.set({ byId: { [id]: { retainedBy: { mainView: 1 } } } })
    return face
  }
  return { list, faces, sessions: sessions as unknown as RefreshTriggerSessions, show }
}

function tracker() {
  let now = 1_700_000_000_000
  const calls: number[] = []
  return {
    refresh: () => {
      calls.push(now)
      return Promise.resolve()
    },
    calls,
    advance: (ms: number) => { now += ms },
    now: () => now,
  }
}

const agy = (model: string) => ({ next: { provider: 'antigravity', model } })

test('pure helpers follow the same "one visible conversation" rule as the other surfaces', () => {
  assert.equal(mainSessionIdOf(undefined), undefined)
  assert.equal(mainSessionIdOf({ byId: {} }), undefined)
  assert.equal(mainSessionIdOf({ byId: { a: { retainedBy: {} } } }), undefined)
  assert.equal(mainSessionIdOf({ byId: { a: { retainedBy: { mainView: 1 } } } }), 'a')
  // Two retained conversations means "unknown", never a guess.
  assert.equal(mainSessionIdOf({
    byId: { a: { retainedBy: { mainView: 1 } }, b: { retainedBy: { mainView: 1 } } },
  }), undefined)

  assert.deepEqual(selectionOf({ next: { provider: 'antigravity', model: 'm' } }), { provider: 'antigravity', model: 'm' })
  // A recorded-but-retired selection still names the route the user chose.
  assert.deepEqual(selectionOf({ next: null, lastUsed: { provider: 'antigravity', model: 'm' } }), {
    provider: 'antigravity', model: 'm',
  })
  assert.equal(selectionOf(null), undefined)
  assert.equal(selectionOf({ next: { provider: 'antigravity' } }), undefined)
  assert.equal(selectionOf({ next: { provider: '', model: 'm' } }), undefined)
})

test('no service, no conversation, or another provider means no request at all', async () => {
  // Missing optional service must not throw and must not fire.
  const missing = tracker()
  const disposeMissing = installRefreshTriggers({ refresh: missing.refresh })
  disposeMissing()
  assert.equal(missing.calls.length, 0)

  const h = harness()
  const t = tracker()
  const dispose = installRefreshTriggers({ sessions: h.sessions, refresh: t.refresh, now: t.now })
  try {
    assert.equal(t.calls.length, 0, 'nothing visible yet')

    // A visible conversation running another provider is not Antigravity's.
    h.show('s1', { next: { provider: 'deepseek', model: 'chat' } })
    assert.equal(t.calls.length, 0)

    // Selecting Antigravity on that conversation is the transition that counts.
    h.faces.get('s1')!.set(agy('gemini-3-pro'))
    assert.equal(t.calls.length, 1)
  } finally {
    dispose()
  }
})

test('entering an Antigravity conversation refreshes immediately, once per change', async () => {
  const h = harness()
  const t = tracker()
  const dispose = installRefreshTriggers({ sessions: h.sessions, refresh: t.refresh, now: t.now })
  try {
    const face = h.show('s1', agy('gemini-3-pro'))
    assert.equal(t.calls.length, 1, 'opening an agy conversation refreshes in the same tick')

    // Re-emits of the same route (request headers, effort tweaks, unrelated
    // list churn) must not queue another probe.
    face.set(agy('gemini-3-pro'))
    h.list.set({ byId: { s1: { retainedBy: { mainView: 1 } } } })
    assert.equal(t.calls.length, 1)

    // Nothing polls: time alone never produces a request.
    t.advance(REFRESH_THROTTLE_MS * 10)
    assert.equal(t.calls.length, 1)

    // A real model change past the floor refreshes again.
    face.set(agy('gemini-3-flash'))
    assert.equal(t.calls.length, 2)

    // Switching the visible conversation is a new state even at the same model,
    // so it refreshes once the floor has passed.
    t.advance(REFRESH_THROTTLE_MS)
    h.show('s2', agy('gemini-3-flash'))
    assert.equal(t.calls.length, 3)
  } finally {
    dispose()
  }
})

test('events inside the 30s floor are absorbed instead of stacking probes', async () => {
  const h = harness()
  const t = tracker()
  const dispose = installRefreshTriggers({ sessions: h.sessions, refresh: t.refresh, now: t.now })
  try {
    const face = h.show('s1', agy('gemini-3-pro'))
    assert.equal(t.calls.length, 1)

    t.advance(REFRESH_THROTTLE_MS - 1_000)
    face.set(agy('gemini-3-flash'))
    assert.equal(t.calls.length, 1, 'a model switch inside the floor reuses the previous read')

    t.advance(2_000)
    face.set(agy('gemini-4-neon'))
    assert.equal(t.calls.length, 2, 'past the floor the next change refreshes again')
  } finally {
    dispose()
  }
})

test('a failing refresh is swallowed and the disposer releases every subscription', async () => {
  const h = harness()
  let calls = 0
  const dispose = installRefreshTriggers({
    sessions: h.sessions,
    refresh: () => {
      calls += 1
      // Both shapes a network action can fail in must stay out of the caller.
      if (calls === 1) throw new Error('synchronous failure')
      return Promise.reject(new Error('asynchronous failure'))
    },
    now: () => 1_700_000_000_000 + calls * 100_000,
  })
  const face = h.show('s1', agy('gemini-3-pro'))
  assert.equal(calls, 1)
  face.set(agy('gemini-3-flash'))
  assert.equal(calls, 2)
  // An unhandled rejection would fail this test process; nothing escaped.

  dispose()
  face.set(agy('gemini-4-neon'))
  h.list.set({ byId: {} })
  assert.equal(calls, 2, 'a disposed trigger stops observing')
})
