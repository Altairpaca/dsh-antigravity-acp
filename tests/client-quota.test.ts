import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { act, createElement as h, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * The quota sidebar surfaces, exercised against the REAL built client bundle.
 *
 * Two properties matter more than the markup and are what these tests pin:
 *
 * 1. A disabled toggle renders nothing and issues no request. The card is a
 *    render decision, so a fresh install must not poll quota at all.
 * 2. The gate reads the STORED profile document, never a Settings draft, so an
 *    unsaved toggle cannot move the sidebar while a saved one flips it live.
 */

const require = createRequire(import.meta.url)
const bundle = readFileSync(process.env.AGY_CLIENT_TEST_BUNDLE ?? new URL('../lib/client.js', import.meta.url), 'utf8')
const PLUGIN_ID = '@altairpaca/antigravity'

interface SlotProps {
  wide?: boolean
  t: (key: string, values?: Record<string, unknown>) => string
  [key: string]: unknown
}

type SlotComponent = ComponentType<SlotProps>

interface Fixture {
  render(slot: string, props?: Record<string, unknown>): Promise<void>
  slots: Map<string, { component: SlotComponent; inject?: () => Record<string, unknown> }>
  requests: string[]
  ports: number[]
  document: Document
  query(selector: string): HTMLElement | null
  get(selector: string): HTMLElement
  text(): string
  respond(body: unknown): void
  fail(status: number): void
  setProvider(next: string | undefined): Promise<void>
  /** Flip the visible conversation's Host running flag (turn streaming). */
  setRunning(next: boolean): Promise<void>
  /** Fire a `visibilitychange` on the document, as a returning tab would. */
  emitVisibility(): Promise<void>
}

/**
 * The REAL two-pool payload Antigravity reports. These are independent pools:
 * exhausting `Claude and GPT models` says NOTHING about `Gemini Models`.
 */
const QUOTA_READY = {
  status: 'ready',
  checkedAt: 1,
  updatedAt: 1,
  errorCode: null,
  description: 'Within each group, models share a weekly limit and a 5-hour limit.',
  groups: [
    {
      name: 'Gemini Models',
      description: 'Models within this group: Gemini 4 Neon',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.49, resetTime: '2026-12-13T01:29:13Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.96, resetTime: '2026-12-09T15:05:05Z' },
      ],
    },
    {
      name: 'Claude and GPT models',
      description: 'Models within this group: Claude Opus 5.5',
      buckets: [
        // The weekly window is spent; the 5-hour window is not applicable.
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0, resetTime: '2026-12-12T03:04:08Z' },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', disabled: true, remainingFraction: 1 },
      ],
    },
  ],
}

const texts: Record<string, string> = {
  quotaTitle: 'Antigravity account quota', quotaRefresh: 'Refresh quota', quotaRefreshing: 'Refreshing…',
  quotaReady: 'Synced', quotaIdle: 'Waiting', quotaStale: 'Stale', quotaUnavailable: 'Unavailable',
  quotaUpdated: 'Updated {time}', quotaWindow5h: '5-hour window', quotaWindowWeekly: 'Weekly window',
  quotaRemaining: '{pct}% left', quotaExhausted: 'Exhausted', quotaDisabled: 'Not applicable',
  quotaReset: 'Resets {time}', quotaEmpty: 'No quota groups returned.', quotaLoadFailed: 'Could not read quota.',
  quotaAuthRequired: 'Sign in with agy first.', quotaDenied: 'No permission to read quota.',
  quotaClosePanel: 'Back to conversation', loading: 'Loading…', unknown: 'Unknown',
  quotaPoolGemini: 'Gemini', quotaPoolThirdParty: 'GPT / Claude', quotaPoolLabel: 'Quota pools',
  quotaPoolExhausted: 'This pool is exhausted', quotaPoolOk: 'Available',
  quotaPoolHint: 'Each pool tracks its own 5-hour and weekly limit; exhausting one does not affect the other.',
  quotaGrid5h: '5 hours', quotaGridWeekly: 'Weekly', quotaNoWindows: 'This pool returned no windows.',
  showSidebarQuotaScope: 'Where the quota card shows', quotaScopeAntigravity: 'Antigravity only',
  quotaScopeAlways: 'Every conversation',
  quotaWindow5hShort: '5-hour', quotaWindowWeeklyShort: 'Weekly', quotaStaleShort: 'Refresh failed',
  quotaResetSuffix: 'reset',
}

async function fixture(context: TestContext, startup: {
  showSidebarQuota?: boolean
  showSidebarQuotaScope?: 'antigravity' | 'always'
  /** The visible conversation's provider; undefined = no session on screen. */
  provider?: string
} = {}): Promise<Fixture> {
  // A real origin matters: the plugin resolves routes against document.baseURI.
  // `pretendToBeVisual` makes jsdom report `document.visibilityState === 'visible'`,
  // which is what a real browser reports; without it jsdom says 'prerender' and
  // the card's visibility-triggered re-read would look broken in tests only.
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1:3080/', pretendToBeVisual: true })
  const { document } = dom.window
  const globals = { document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const root = createRoot(document.getElementById('root')!)
  const cleanups: Array<() => void> = []
  const requests: string[] = []
  const ports: number[] = []
  let pending: Array<{ body?: unknown; status?: number }> = []

  // Snapshot store over the STORED profile document, which is what the card reads.
  let stored: { status: string; value: Record<string, unknown> | undefined } = startup.showSidebarQuota === undefined
    ? { status: 'loading', value: undefined }
    : {
      status: 'ready',
      value: {
        showSidebarQuota: startup.showSidebarQuota,
        showSidebarQuotaScope: startup.showSidebarQuotaScope ?? 'antigravity',
      },
    }
  const listeners = new Set<() => void>()

  // A minimal `sessions` service: one session (or none) retained by mainView,
  // plus the modelSelection projection the scope gate reads.
  let provider = startup.provider
  let running = false
  const sessionListeners = new Set<() => void>()
  const modelListeners = new Set<() => void>()
  const SESSION_ID = 'sess-1'
  // Stable identities, exactly as the real snapshot stores guarantee: a fresh
  // object per getSnapshot() would make useSyncExternalStore re-render forever.
  let listSnapshot: { byId: Record<string, { retainedBy: { mainView: number }, running: boolean }> } = buildList()
  let modelSnapshot: { next: { provider: string } | null, lastUsed: null } | null = buildModel()
  function buildList() {
    return provider === undefined
      ? { byId: {} }
      : { byId: { [SESSION_ID]: { retainedBy: { mainView: 1 }, running } } }
  }
  function buildModel() {
    return provider === undefined ? null : { next: { provider }, lastUsed: null }
  }
  const sessionsService = {
    list: {
      getSnapshot: () => listSnapshot,
      subscribe: (listener: () => void) => { sessionListeners.add(listener); return () => sessionListeners.delete(listener) },
    },
    binding: (id: string) => id !== SESSION_ID || provider === undefined ? undefined : {
      session: {
        projections: {
          faceOf: () => ({
            getSnapshot: () => modelSnapshot,
            subscribe: (listener: () => void) => { modelListeners.add(listener); return () => modelListeners.delete(listener) },
          }),
        },
      },
    },
  }

  context.after(async () => {
    await act(async () => root.unmount())
    for (const cleanup of cleanups.reverse()) cleanup()
    dom.window.close()
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const slots = new Map<string, { component: SlotComponent; inject?: () => Record<string, unknown> }>()

  vm.runInNewContext(bundle, {
    document,
    navigator: { clipboard: { async writeText() {} } },
    fetch: async (input: string) => {
      requests.push(String(input))
      const queued = pending.shift()
      if (queued === undefined) return { ok: true, status: 200, json: async () => QUOTA_READY }
      if (queued.status !== undefined) return { ok: false, status: queued.status, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => queued.body }
    },
    URL,
    AbortController,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    window: {
      __ModuleLoader__: { load(entry: { factory: (require: (id: string) => unknown) => { apply: (ctx: object) => void } }) {
        const loaded = entry.factory(id => {
          assert.ok(!id.startsWith('@deepseek-ai/'), `unexpected runtime client package: ${id}`)
          return require(id)
        })
        loaded.apply({
          locale: {
            register: () => () => {},
            bind: () => ((key: string, values?: Record<string, unknown>) =>
              (texts[key] ?? key).replace(/\{(\w+)\}/g, (_, token: string) => String(values?.[token] ?? `{${token}}`))),
          },
          slots: {
            register(
              { name, key, id, inject }: { name: string; key?: string; id?: string; inject?: unknown },
              component: SlotComponent,
            ) {
              // The real framework computes a contributor's props from `inject`
              // and hands them to the component; mirror that coupling.
              const resolve = typeof inject === 'function' ? inject as () => Record<string, unknown> : undefined
              slots.set(`${name}:${key ?? id ?? ''}`, { component, inject: resolve })
              return () => { slots.delete(`${name}:${key ?? id ?? ''}`) }
            },
            inject(_name: string, register: () => () => void) { cleanups.push(register()) },
          },
          effect(attach: () => () => void) { cleanups.push(attach()) },
          get(service: string) {
            if (service === 'configForms') return {
              get: () => ({
                getSnapshot: () => stored,
                subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
              }),
            }
            if (service === 'layout') return {
              selectPanel: (panelId: string | null) => { ports.push(panelId === null ? 0 : 1) },
            }
            if (service === 'sessions') return sessionsService
            return undefined
          },
        })
      } },
    },
  })

  const setStored = (next: typeof stored) => {
    stored = next
    for (const listener of listeners) listener()
  }
  // Exposed for the tests that flip the toggle after mount.
  ;(dom.window as unknown as { __setStored: typeof setStored }).__setStored = setStored
  const setProvider = async (next: string | undefined) => {
    provider = next
    listSnapshot = buildList()
    modelSnapshot = buildModel()
    await act(async () => {
      for (const listener of sessionListeners) listener()
      for (const listener of modelListeners) listener()
    })
  }
  const setRunning = async (next: boolean) => {
    running = next
    listSnapshot = buildList()
    await act(async () => {
      for (const listener of sessionListeners) listener()
    })
  }
  const emitVisibility = async () => {
    await act(async () => {
      document.dispatchEvent(new dom.window.Event('visibilitychange'))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }

  const query = (selector: string) => document.querySelector<HTMLElement>(selector)
  async function render(slot: string, props: Record<string, unknown> = {}) {
    const entry = slots.get(slot)
    assert.ok(entry, `slot ${slot} was not registered`)
    const t = (key: string, values?: Record<string, unknown>) =>
      (texts[key] ?? key).replace(/\{(\w+)\}/g, (_, token: string) => String(values?.[token] ?? `{${token}}`))
    const injected = entry.inject?.() ?? {}
    await act(async () => { root.render(h(entry.component, { wide: true, t, ...injected, ...props })) })
    // Let the loader's fetch and the resulting state updates settle.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
  return {
    render, slots, requests, ports, document, query,
    get(selector) { const element = query(selector); assert.ok(element, `missing ${selector}`); return element },
    text: () => document.getElementById('root')?.textContent ?? '',
    setProvider,
    setRunning,
    emitVisibility,
    respond(body) { pending.push({ body }) },
    fail(status) { pending.push({ status }) },
  }
}

const flushToggle = async (f: Fixture, enabled: boolean) => {
  const setter = (f.document.defaultView as unknown as { __setStored?: (s: unknown) => void }).__setStored
  assert.ok(setter, 'fixture exposes the stored-document setter')
  await act(async () => { setter({ status: 'ready', value: { showSidebarQuota: enabled } }) })
}
/** The card and the panel deliberately share one id; the SLOT name keeps them apart. */
const footerKey = 'sidebar.footer.action:antigravity-quota'
const panelKey = 'main:antigravity-quota'

test('an OFF toggle renders no quota card and issues no request', async t => {
  const f = await fixture(t, { showSidebarQuota: false, provider: 'antigravity' })
  await f.render(footerKey)
  assert.equal(f.text(), '', 'a disabled card draws nothing')
  assert.deepEqual(f.requests, [], 'a fresh install polls nothing')
})

test('a document that has not loaded yet stays silent instead of flashing a card', async t => {
  const f = await fixture(t, { provider: 'antigravity' })
  await f.render(footerKey)
  assert.equal(f.text(), '', 'loading is not a reason to draw a quota surface')
  assert.deepEqual(f.requests, [])
  // A landed save flips it live: the entry was already registered.
  await flushToggle(f, true)
  assert.ok(f.query('[data-tone]') ?? f.query('.agy-quota-foot'), 'the card appears without re-registering')
})

test('the card keeps the two pools SEPARATE and never merges their verdicts', async t => {
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(footerKey)

  // One row per pool, not one combined figure.
  const pools = Array.from(f.document.querySelectorAll('.agy-quota-foot-pool'))
  assert.equal(pools.length, 2, 'each pool gets its own row')
  assert.deepEqual(pools.map(pool => pool.querySelector('.agy-quota-foot-pool-name')?.textContent),
    ['Gemini', 'GPT / Claude'])

  // Gemini is healthy; GPT/Claude weekly is spent. Those verdicts must differ.
  const gemini = pools[0]!
  const thirdParty = pools[1]!
  assert.equal(gemini.dataset.tone, 'normal', 'a healthy pool stays normal')
  assert.equal(thirdParty.dataset.tone, 'danger', 'only the exhausted pool is in danger')
  assert.match(thirdParty.textContent ?? '', /This pool is exhausted/)
  assert.doesNotMatch(gemini.textContent ?? '', /exhausted/i, 'Gemini is NOT marked exhausted')
  // The whole card has no single global tone attribute to bleed across pools.
  assert.equal(f.get('.agy-quota-foot').hasAttribute('data-tone'), false)

  await act(async () => f.get('.agy-quota-foot').click())
  assert.deepEqual(f.ports, [1], 'opening is exactly layout.selectPanel(id)')
})

test('each window names itself on its RESET line, so no header row is needed', async t => {
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(footerKey)

  // The old shared header row is gone: that row cost vertical space.
  assert.equal(f.document.querySelectorAll('.agy-quota-foot-window-head').length, 0,
    'no separate header row')

  // Every window still states WHICH limit it is — now on its reset line.
  const lines = Array.from(f.document.querySelectorAll('.agy-quota-foot-window'))
  assert.equal(lines.length, 4)
  assert.deepEqual(lines.map(line =>
    line.querySelector('.agy-quota-foot-window-reset .agy-quota-foot-window-label')?.textContent),
    ['5-hour', 'Weekly', '5-hour', 'Weekly'])

  // A window therefore costs exactly two rows: reading+bar, then name+reset.
  const first = lines[0]!
  assert.equal(first.children.length, 2, 'reading+bar, then name+reset — nothing more')
  assert.match(first.querySelector('.agy-quota-foot-window-row')!.textContent ?? '', /96% left/)
  const resetLine = first.querySelector('.agy-quota-foot-window-reset')!
  assert.match(resetLine.textContent ?? '', /5-hour/)
  assert.match(resetLine.textContent ?? '', /reset$/)

  // Values/bars appear once each, never duplicated into the label row.
  assert.equal(f.document.querySelectorAll('.agy-quota-foot-window-value').length, 4)
  assert.equal(f.document.querySelectorAll('.agy-quota-foot-window-reset-time').length, 3,
    'three measurable windows carry a reset; the disabled one does not')

  // Side-by-side columns survive.
  const grid = f.get('.agy-quota-foot-windows')
  assert.equal(grid.getAttribute('data-windows'), '2')
  assert.match(f.document.defaultView!.getComputedStyle(grid).gridTemplateColumns, /1fr 1fr|repeat\(2/)
})

test('the reset stamp is 24-hour, has no AM/PM and no “at/重置于” prefix', async t => {
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(footerKey)

  const resets = Array.from(f.document.querySelectorAll('.agy-quota-foot-window-reset-time')).map(n => n.textContent ?? '')
  assert.equal(resets.length, 3, 'the three measurable windows state a reset')
  for (const text of resets) {
    // Trailing word only: "<time> reset", never "Resets at <time>" / "重置于 <time>".
    assert.match(text, /^[\d/:,. ]+reset$/, `unexpected reset wording: ${text}`)
    assert.doesNotMatch(text, /\b(AM|PM|am|pm)\b/, `24-hour clock must not print a meridiem: ${text}`)
    assert.doesNotMatch(text, /重置于|Resets? at/, `no prefix wording: ${text}`)
  }
  // A weekly window carries a date; a 5-hour window is clock-only.
  const weekly = resets.find(text => text.includes('/'))
  assert.ok(weekly, 'the weekly reset shows a date')
  assert.match(resets.find(text => !text.includes('/')) ?? '', /^\d{1,2}:\d{2} reset$/,
    'the 5-hour reset is a bare 24-hour clock time plus the trailing word')
  // Explicitly: 18:xx, never "6:xx PM".
  assert.ok(resets.every(text => !/\d{2}:\d{2}\s*(AM|PM)/i.test(text)))
})

test('the panel lays the pools out as a 2x2 grid: pool per row, window per column', async t => {
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(panelKey)

  // The title names the PRODUCT, not a generic "account quota".
  assert.match(f.text(), /Antigravity account quota/)

  const headers = Array.from(f.document.querySelectorAll('.agy-quota-grid-col')).map(h => h.textContent)
  assert.deepEqual(headers, ['', '5 hours', 'Weekly'], 'left column is the pool, then 5h and weekly')

  const rows = Array.from(f.document.querySelectorAll('.agy-quota-grid-row'))
  assert.equal(rows.length, 2, 'one row per pool')
  assert.deepEqual(rows.map(row => row.querySelector('.agy-quota-grid-pool-name')?.textContent),
    ['Gemini', 'GPT / Claude'])

  // Row 1 = Gemini: 5h 96%, weekly 49%, both available.
  const geminiCells = Array.from(rows[0]!.querySelectorAll('.agy-quota-cell')).map(cell => cell.textContent ?? '')
  assert.match(geminiCells[0]!, /96% left/)
  assert.match(geminiCells[1]!, /49% left/)
  assert.equal(rows[0]!.getAttribute('data-tone'), 'normal')

  // Row 2 = GPT/Claude: weekly exhausted, 5h disabled — and that stays INSIDE row 2.
  const thirdCells = Array.from(rows[1]!.querySelectorAll('.agy-quota-cell'))
  assert.match(thirdCells[0]!.textContent ?? '', /Not applicable/, 'the disabled 5-hour window says so')
  assert.match(thirdCells[1]!.textContent ?? '', /Exhausted/)
  assert.equal(rows[1]!.getAttribute('data-tone'), 'danger')

  // Gemini's cells were never marked exhausted by the other pool.
  assert.equal(rows[0]!.querySelector('[data-exhausted="true"]'), null)

  assert.match(f.text(), /Each pool tracks its own/)
  assert.match(f.text(), /Synced/)
})

test('the panel refreshes and closes', async t => {
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(panelKey)
  const buttons = Array.from(f.document.querySelectorAll('button'))
  const refresh = buttons.find(button => (button.textContent ?? '').includes('Refresh quota'))
  assert.ok(refresh, 'the panel offers a refresh')
  await act(async () => refresh!.click())
  assert.ok(f.requests.some(url => url.endsWith('usage-refresh')), 'refresh hits the host route')

  const close = buttons.find(button => (button.textContent ?? '').includes('Back to conversation'))
  assert.ok(close)
  await act(async () => close!.click())
  assert.deepEqual(f.ports, [0], 'closing is layout.selectPanel(null)')
})

test('the collapsed rail degrades to one glyph button', async t => {
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(footerKey, { wide: false })
  assert.ok(f.query('.agy-quota-rail'), 'the rail variant is used')
  assert.equal(f.query('.agy-quota-foot'), null)
})

test('one exhausted pool never exhausts the other, and a disabled window is not 0%', async t => {
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  // Gemini fully spent; GPT/Claude healthy on both windows.
  f.respond({
    ...QUOTA_READY,
    groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0 },
        { id: 'gemini-5h', name: '5h', window: '5h', remainingFraction: 0 },
      ] },
      { name: 'Claude and GPT models', buckets: [
        { id: '3p-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.7 },
        { id: '3p-5h', name: '5h', window: '5h', remainingFraction: 0.9 },
      ] },
    ],
  })
  await f.render(panelKey)
  const rows = Array.from(f.document.querySelectorAll('.agy-quota-grid-row'))
  assert.equal(rows[0]!.getAttribute('data-tone'), 'danger', 'the spent pool is in danger')
  assert.match(rows[0]!.textContent ?? '', /This pool is exhausted/)
  assert.equal(rows[1]!.getAttribute('data-tone'), 'normal', 'the healthy pool is untouched')
  assert.match(rows[1]!.textContent ?? '', /Available/)
  // And the healthy pool's cells say 70%/90%, not 0%.
  assert.equal(rows[1]!.querySelector('[data-exhausted="true"]'), null)
  assert.match(rows[1]!.textContent ?? '', /70% left/)
})

test('a denied or failing read explains itself instead of showing an empty board', async t => {
  const denied = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  denied.fail(401)
  await denied.render(panelKey)
  assert.match(denied.text(), /No permission to read quota/)
  assert.equal(denied.query('.agy-quota-groups'), null)
})

/* ------------------------------------------------------------------ *
 * showSidebarQuotaScope: who sees the card
 * ------------------------------------------------------------------ */

test('scope "antigravity": the card shows only while an AGY conversation is on screen', async t => {
  const f = await fixture(t, { showSidebarQuota: true, showSidebarQuotaScope: 'antigravity', provider: 'antigravity' })
  await f.render(footerKey)
  assert.ok(f.query('.agy-quota-foot'), 'visible in an Antigravity conversation')

  // Switching to another provider hides it — and stops polling.
  const before = f.requests.length
  await f.setProvider('opencode-go')
  assert.equal(f.query('.agy-quota-foot'), null, 'hidden outside an Antigravity conversation')

  // Returning to Antigravity brings it back without re-registering the slot.
  await f.setProvider('antigravity')
  assert.ok(f.query('.agy-quota-foot'), 'visible again in an Antigravity conversation')
  assert.ok(f.requests.length >= before)
})

test('scope "antigravity": no session on screen means no card', async t => {
  const f = await fixture(t, { showSidebarQuota: true, showSidebarQuotaScope: 'antigravity', provider: undefined })
  await f.render(footerKey)
  assert.equal(f.text(), '', 'an unknown conversation is never assumed to be Antigravity')
  assert.deepEqual(f.requests, [], 'and it polls nothing')
})

test('scope "always": the card shows in every conversation', async t => {
  const f = await fixture(t, { showSidebarQuota: true, showSidebarQuotaScope: 'always', provider: 'opencode-go' })
  await f.render(footerKey)
  assert.ok(f.query('.agy-quota-foot'), 'visible even outside an Antigravity conversation')

  await f.setProvider(undefined)
  assert.ok(f.query('.agy-quota-foot'), 'still visible with no session on screen')

  await f.setProvider('antigravity')
  assert.ok(f.query('.agy-quota-foot'))
})

test('the master toggle still wins over the scope', async t => {
  const f = await fixture(t, { showSidebarQuota: false, showSidebarQuotaScope: 'always', provider: 'antigravity' })
  await f.render(footerKey)
  assert.equal(f.text(), '', 'an OFF toggle hides the card regardless of scope')
  assert.deepEqual(f.requests, [])
})

test('the panel keeps the shared three-row window unit with a full-width bar', async t => {
  // The sidebar CARD keeps its original compact two-column layout; only the
  // opened panel adopts the stacked window unit. This pins that split so the
  // two surfaces cannot silently drift back together.
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(panelKey)
  const style = f.document.defaultView!.getComputedStyle

  assert.equal(f.document.querySelectorAll('.agy-quota-cell .agy-quota-window-head').length, 4,
    'one shared window head per cell')
  assert.equal(f.document.querySelectorAll('.agy-quota-cell .agy-quota-window-value').length, 4)

  const bars = Array.from(f.document.querySelectorAll('.agy-quota-cell .agy-usage-bar'))
  assert.equal(bars.length, 4)
  for (const bar of bars) {
    assert.equal(style(bar).width, '100%', 'the bar is not capped at a fixed short width')
    assert.equal(style(bar).maxWidth || 'none', 'none')
  }
  assert.equal(f.document.querySelectorAll('.agy-quota-cell-bar').length, 0,
    'the short-bar wrapper is gone')
})

test('the card re-reads the Host cache without a page reload', async t => {
  // The complaint this pins: the sidebar card kept its mount-time snapshot
  // until the browser was reloaded, while the Host already held fresher data.
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(footerKey)
  const reads = () => f.requests.filter(url => url.endsWith('usage-status')).length
  const before = reads()
  assert.ok(before >= 1, 'the first load reads the cached status')

  // A returning tab re-reads immediately (a cheap GET, never an agy probe).
  await f.emitVisibility()
  assert.equal(reads(), before + 1)
  assert.equal(f.requests.filter(url => url.endsWith('usage-refresh')).length, 0,
    'visibility alone must not spawn an agy probe')
})

test('a finished turn asks the Host for a fresh probe', async t => {
  const f = await fixture(t, { showSidebarQuota: true, provider: 'antigravity' })
  await f.render(footerKey)
  const probes = () => f.requests.filter(url => url.endsWith('usage-refresh')).length

  // Nothing happens while the turn streams or before any turn ran.
  await f.setRunning(true)
  assert.equal(probes(), 0)
  await f.setRunning(false)
  assert.equal(probes(), 1, 'the settled turn refreshes the cached quota')
})
