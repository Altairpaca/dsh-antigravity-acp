import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { act, createElement as h, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * The Antigravity context meter surface, exercised against the REAL built
 * client bundle.
 *
 * Three properties matter here and are what these tests pin:
 *
 * 1. It renders ONLY for an Antigravity conversation — every other provider
 *    keeps DSH's native meter untouched.
 * 2. While it renders, the composer dock is marked so the native meter is
 *    hidden (two meters reading the same projection is worse than one).
 * 3. The popover's parts add up to the total it prints, and a provider figure
 *    above the window is clamped rather than printed as millions.
 */

const require = createRequire(import.meta.url)
const bundle = readFileSync(process.env.AGY_CLIENT_TEST_BUNDLE ?? new URL('../lib/client.js', import.meta.url), 'utf8')

const SLOT = 'conversation.composer.dock:antigravity/context-meter'

const texts: Record<string, string> = {
  agyCtxAria: 'agy context {percent}% used',
  agyCtxTitle: 'agy context',
  agyCtxMessages: 'Conversation',
  agyCtxTools: 'Tools',
  agyCtxSystem: 'System prompt',
  agyCtxBuiltin: 'agy built-in',
  agyCtxWindow: '{model} · {size} window',
  agyCtxHint: 'The total is agy own window occupancy.',
}

interface ProjectionState {
  modelSelection?: unknown
  contextPressure?: unknown
  contextBreakdown?: unknown
}

interface Fixture {
  render(): Promise<void>
  setProjections(next: ProjectionState): Promise<void>
  document: Document
  dock: HTMLElement
  query(selector: string): HTMLElement | null
  get(selector: string): HTMLElement
  text(): string
}

function face<T>(get: () => T, subscribe: (listener: () => void) => () => void) {
  return { getSnapshot: get, subscribe }
}

async function fixture(context: TestContext, startup: ProjectionState = {}): Promise<Fixture> {
  const dom = new JSDOM(
    '<div data-composer-dock><div id="root"></div><span class="native-meter" style="anchor-name: --dsh-context-x"></span></div>',
    { url: 'http://127.0.0.1:3080/' },
  )
  const { document } = dom.window
  const globals = { document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const root = createRoot(document.getElementById('root')!)
  const cleanups: Array<() => void> = []
  const dock = document.querySelector<HTMLElement>('[data-composer-dock]')!

  // Snapshot stores with STABLE identities: a fresh object per getSnapshot()
  // makes useSyncExternalStore re-render forever.
  let projections: ProjectionState = { ...startup }
  const listeners = new Map<string, Set<() => void>>()
  const notify = (key: string) => { for (const listener of listeners.get(key) ?? []) listener() }
  const SESSION_ID = 'sess-1'
  const listSnapshot = { byId: { [SESSION_ID]: { retainedBy: { mainView: 1 } } } }

  const sessionsService = {
    list: face(() => listSnapshot, () => () => {}),
    binding: (id: string) => id !== SESSION_ID ? undefined : {
      session: {
        projections: {
          faceOf: (key: string) => {
            if (!listeners.has(key)) listeners.set(key, new Set())
            return face(
              () => projections[key as keyof ProjectionState],
              (listener: () => void) => {
                listeners.get(key)!.add(listener)
                return () => { listeners.get(key)!.delete(listener) }
              },
            )
          },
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

  const slots = new Map<string, { component: ComponentType<Record<string, unknown>>; inject?: () => Record<string, unknown> }>()

  vm.runInNewContext(bundle, {
    document,
    navigator: { clipboard: { async writeText() {} } },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    URL,
    AbortController,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    window: {
      innerWidth: 1024,
      innerHeight: 768,
      __ModuleLoader__: { load(entry: { factory: (req: (id: string) => unknown) => { apply: (ctx: object) => void } }) {
        const loaded = entry.factory(id => require(id))
        loaded.apply({
          locale: {
            register: () => () => {},
            bind: () => ((key: string, values?: Record<string, unknown>) =>
              (texts[key] ?? key).replace(/\{(\w+)\}/g, (_, token: string) => String(values?.[token] ?? `{${token}}`))),
          },
          slots: {
            register(
              { name, key, id, inject }: { name: string; key?: string; id?: string; inject?: unknown },
              component: ComponentType<Record<string, unknown>>,
            ) {
              const resolve = typeof inject === 'function' ? inject as () => Record<string, unknown> : undefined
              slots.set(`${name}:${key ?? id ?? ''}`, { component, inject: resolve })
              return () => { slots.delete(`${name}:${key ?? id ?? ''}`) }
            },
            inject(_name: string, register: () => () => void) { cleanups.push(register()) },
          },
          effect(attach: () => () => void) { cleanups.push(attach()) },
          get(service: string) {
            if (service === 'sessions') return sessionsService
            if (service === 'configForms') {
              return { get: () => ({ getSnapshot: () => ({ status: 'ready', value: {} }), subscribe: () => () => {} }) }
            }
            if (service === 'layout') return { selectPanel: () => {} }
            return undefined
          },
        })
      } },
    },
  })

  const query = (selector: string) => document.querySelector<HTMLElement>(selector)

  async function render() {
    const entry = slots.get(SLOT)
    assert.ok(entry, `slot ${SLOT} was not registered (registered: ${[...slots.keys()].join(', ')})`)
    const t = (key: string, values?: Record<string, unknown>) =>
      (texts[key] ?? key).replace(/\{(\w+)\}/g, (_, token: string) => String(values?.[token] ?? `{${token}}`))
    await act(async () => { root.render(h(entry.component, { t, ...(entry.inject?.() ?? {}) })) })
  }

  async function setProjections(next: ProjectionState) {
    projections = { ...next }
    await act(async () => {
      for (const key of Object.keys(projections)) notify(key)
    })
  }

  return {
    render,
    setProjections,
    document,
    dock,
    query,
    get(selector: string) {
      const found = query(selector)
      assert.ok(found, `expected ${selector} in ${document.body.innerHTML.slice(0, 800)}`)
      return found
    },
    text: () => document.body.textContent ?? '',
  }
}

const AGY = { next: { provider: 'antigravity', model: 'gemini-4-neon' }, lastUsed: null }
const PRESSURE = { contextWindow: 1_048_576, pressureTokens: 402_090 }
const BREAKDOWN = { systemTokens: 2_430, toolsTokens: 800, messageTokens: 11_229 }

test('renders nothing for a non-Antigravity conversation and leaves the native meter alone', async t => {
  const view = await fixture(t, {
    modelSelection: { next: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, lastUsed: null },
    contextPressure: PRESSURE,
    contextBreakdown: BREAKDOWN,
  })
  await view.render()
  assert.equal(view.query('.agy-ctx'), null)
  assert.equal(view.dock.hasAttribute('data-agy-context'), false)
})

test('renders nothing before a provider reports pressure and a window', async t => {
  const view = await fixture(t, { modelSelection: AGY })
  await view.render()
  assert.equal(view.query('.agy-ctx'), null)
  assert.equal(view.dock.hasAttribute('data-agy-context'), false)
})

test('shows agy occupancy, hides the native meter and splits the total into parts that add up', async t => {
  const view = await fixture(t, {
    modelSelection: AGY,
    contextPressure: PRESSURE,
    contextBreakdown: BREAKDOWN,
  })
  await view.render()

  // The ring reads agy's own occupancy: 402,090 / 1,048,576 ≈ 38%.
  const trigger = view.get('.agy-ctx-trigger')
  assert.match(trigger.textContent ?? '', /38%/)
  assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog')
  // The dock is marked so the native meter yields (styles.ts hides it there).
  assert.equal(view.dock.getAttribute('data-agy-context'), '1')

  await act(async () => { trigger.click() })
  const panel = view.get('.agy-ctx-panel')
  // The popover is portaled out of the composer so no ancestor can clip it.
  assert.equal(panel.parentElement, view.document.body)
  assert.match(panel.textContent ?? '', /402K \/ 1\.05M/)

  const rows = panel.querySelectorAll('.agy-ctx-row')
  assert.equal(rows.length, 4, 'expected messages / tools / system / builtin')
  const labels = [...rows].map(row => row.querySelector('dt')?.textContent ?? '')
  assert.deepEqual(labels.map(label => label.trim()), ['Conversation', 'Tools', 'System prompt', 'agy built-in'])
  // The residual bucket carries everything agy counts and DSH cannot see.
  assert.match(rows[3].textContent ?? '', /388K/)
  // Every part is inside the total, and the total is inside the window.
  assert.match(panel.textContent ?? '', /gemini-4-neon · 1\.05M window/)

  // Switching the visible conversation back to another provider removes it and
  // hands the dock back to the native meter.
  await view.setProjections({
    modelSelection: { next: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, lastUsed: null },
    contextPressure: PRESSURE,
    contextBreakdown: BREAKDOWN,
  })
  assert.equal(view.query('.agy-ctx'), null)
  assert.equal(view.dock.hasAttribute('data-agy-context'), false)
})

test('clamps a provider figure above the window instead of printing millions', async t => {
  const view = await fixture(t, {
    modelSelection: AGY,
    // Live shape: agy reported 2,396,197 tokens against a 1,048,576 window.
    contextPressure: { contextWindow: 1_048_576, pressureTokens: 2_396_197 },
    contextBreakdown: { systemTokens: 12_371, toolsTokens: 0, messageTokens: 7_052 },
  })
  await view.render()
  const trigger = view.get('.agy-ctx-trigger')
  assert.match(trigger.textContent ?? '', /100%/)
  await act(async () => { trigger.click() })
  const panel = view.get('.agy-ctx-panel')
  assert.match(panel.textContent ?? '', /1\.05M \/ 1\.05M/)
  assert.doesNotMatch(panel.textContent ?? '', /2\.4M/)
})
