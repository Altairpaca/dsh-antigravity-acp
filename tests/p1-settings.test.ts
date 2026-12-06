import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import React, { act, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'

const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const require = createRequire(import.meta.url)
const json = (value: unknown, status = 200) => Response.json(value, { status })
const modeState = (fields = {}) => ({
  sessionId: 'draft-1', state: 'draft', canSetMode: true, requestedMode: 'plan', appliedMode: null, ...fields,
})
const catalog = {
  status: 'ready', source: 'acp', checkedAt: 1_000, updatedAt: 900, cliVersion: '1.2.3',
  defaultModel: { id: 'mock-model', name: 'Mock model' }, models: [{ id: 'mock-model', name: 'Mock model' }], errorCode: null,
}
const mountBaseUrl = 'https://harness.test/mounted/'
const toolCatalog = {
  sessionId: 'draft-1', canEdit: true, canWrite: false,
  tools: [{ name: 'memory_search', source: 'memory', description: '', access: 'read', selected: true, enabledByDefault: true, requiresApproval: false }],
  selection: { enabledTools: ['memory_search'], enabledPlugins: ['dsh-memory'], allowWriteTools: false },
}

type Locale = 'en' | 'zh'
type Request = { path: string; url: URL; method: string; body: any }
type Handler = (request: Request) => Response | Promise<Response>

function source<T>(initial: T) {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener) },
    set(next: T) { current = next; listeners.forEach(listener => listener()) },
  }
}

async function fixture(language: Locale, route: Handler, verify: (state: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: mountBaseUrl })
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const state = await setup(dom, language, route)
  try { await verify(state) }
  finally {
    await act(async () => state.root.unmount())
    for (const cleanup of state.cleanups.reverse()) cleanup()
    assert.equal(dom.window.document.querySelector('style[data-plugin-css]'), null)
    assert.equal(state.slots.size, 0, 'registered slots are disposed')
    assert.equal(state.dictionaries.size, 0, 'registered locale namespace is disposed')
    dom.window.close()
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

async function setup(dom: JSDOM, language: Locale, route: Handler) {
  const { document } = dom.window
  const requests: Request[] = []
  const locale = source(language)
  const formView = source({ status: 'ready', value: { binaryPath: 'agy', defaultMode: 'default', sandbox: true, discoveryWorkspace: '/tmp',
    stopGraceMs: 5_000, requestTimeoutMs: 30_000, enableMcpGateway: true, enablePromptAppend: true, subagentRoute: '' }, revision: 7, writable: true })
  const writes: { operations: any; revision: number }[] = []
  const form = { ...formView, async mutate(operations: any, revision: number) { writes.push({ operations, revision }); return false } }
  const formNamespaces = new Set<string>()
  const configForms = {
    get(ns: string) { formNamespaces.add(ns); return form },
    describe: () => ({ ...source({ error: null }), ensure: async () => {} }),
  }
  const sessionRows = source({ byId: { 'draft-1': { id: 'draft-1', blank: true, retainedBy: { mainView: 1 } } } })
  const projection = source({ next: { provider: 'antigravity', model: 'mock-model' } })
  const sessions = { binding: () => ({ session: { projections: { faceOf(key: string) {
    assert.equal(key, 'modelSelection'); return projection
  } } } }) }
  const slots = new Map<string, any>()
  const dictionaries = new Map<string, Record<Locale, Record<string, string>>>()
  const cleanups: Array<() => void> = []
  const sandbox = {
    window: { __ModuleLoader__: { load(entry: any) {
      const client = entry.factory(require)
      client.apply({
        slots: {
          inject(_name: string, register: () => () => void) { const off = register(); cleanups.push(off); return off },
          register(options: any, component: any) {
            const key = options.name === 'settings.section' ? options.name : options.key
            slots.set(key, { options, component }); return () => slots.delete(key)
          },
        },
        locale: {
          register(ns: string, values: Record<Locale, Record<string, string>>) {
            dictionaries.set(ns, values); return () => dictionaries.delete(ns)
          },
          bind(ns: string) { return (key: string) => dictionaries.get(ns)?.[locale.getSnapshot()][key] ?? key },
        },
        get(service: string) { return service === 'configForms' ? configForms : service === 'sessions' ? sessions : undefined },
        effect(register: () => () => void) { cleanups.push(register()) },
      })
    } } },
    document, URL, AbortController,
    async fetch(input: URL, options?: RequestInit) {
      const url = new URL(String(input))
      assert.ok(url.href.startsWith(`${mountBaseUrl}plugins/antigravity/`), 'request stays relative to the Harness mount')
      assert.equal(options?.credentials, 'same-origin')
      const query = { url, path: url.pathname.split('/').at(-1)!, method: options?.method ?? 'GET',
        body: typeof options?.body === 'string' ? JSON.parse(options.body) : undefined }
      requests.push(query)
      return route(query)
    },
  }
  vm.runInNewContext(code, sandbox)
  const entry = slots.get('settings.section')
  assert.equal(entry.options.id, 'antigravity')
  assert.equal(entry.options.label(), 'Antigravity ACP')
  const host = document.getElementById('root')!
  const root = createRoot(host)
  let generation = 0
  function MountedSettings({ generation }: { generation: number }) {
    const lang = useSyncExternalStore(locale.subscribe, locale.getSnapshot)
    const dictionary = dictionaries.get(entry.options.locale)![lang]
    const t = (key: string, values?: any) => (dictionary[key] ?? key).replace(/\{(\w+)\}/g, (token, name) => values?.[name] ?? token)
    const useSessions = (selector: (state: ReturnType<typeof sessionRows.getSnapshot>) => unknown) =>
      selector(useSyncExternalStore(sessionRows.subscribe, sessionRows.getSnapshot))
    return React.createElement(entry.component, { key: generation, ...entry.options.inject(), useSessions, t })
  }
  async function remount() { await act(async () => root.render(React.createElement(MountedSettings, { generation: generation++ }))) }
  await remount()
  function byText<T extends Element = HTMLButtonElement>(selector: string, text: string) {
    const element = [...host.querySelectorAll(selector)].find(el => el.textContent?.trim() === text) as T | undefined
    assert.ok(element, `${selector} ${text} not found`)
    return element
  }
  function panel() { return host.querySelector<HTMLElement>('[role=tabpanel]:not([hidden])')! }
  async function open(text: string) { await act(async () => byText('[role=tab]', text).click()) }
  async function choose(selector: string, value: string) {
    const select = panel().querySelector<HTMLSelectElement>(selector)!
    assert.ok(select)
    await act(async () => {
      select.value = value
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
  }
  return { host, root, cleanups, slots, dictionaries, byText, panel, open, choose, requests, projection, sessionRows, writes, formNamespaces, remount, locale, window: dom.window }
}

const defaults: Handler = req => {
  if (req.path === 'catalog-status') return json(catalog)
  if (req.path === 'mode' && req.method === 'GET') return json(modeState())
  return json({ error: 'unexpected request' }, 404)
}

describe('P1: native Antigravity settings render and writes', () => {
  it('renders Chinese and English from the registered dictionary and supports roving keyboard focus', async () => fixture('zh', defaults, async state => {
    const { host, panel, byText, window, locale, requests, formNamespaces } = state
    assert.deepEqual([...host.querySelectorAll('[role=tab]')].map(tab => tab.textContent), ['连接与模型', '当前会话', '子代理', '高级与诊断'])
    assert.deepEqual([...formNamespaces], ['antigravity'])
    assert.ok(panel().textContent?.includes('上次成功刷新'))
    assert.ok(panel().textContent?.includes('Mock model'))
    assert.equal(requests.length, 1, 'session resources are not loaded in the connection tab')
    const tab = byText('[role=tab]', '连接与模型')
    tab.focus()
    await act(async () => { tab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    const last = byText('[role=tab]', '高级与诊断')
    assert.equal(window.document.activeElement, last)
    assert.equal(last.getAttribute('aria-selected'), 'true')
    assert.equal(tab.tabIndex, -1)
    assert.equal(panel().id, last.getAttribute('aria-controls'))
    assert.equal(panel().querySelector('details')?.open, false)
    await act(async () => locale.set('en'))
    assert.equal(host.querySelector('[role=tablist]')?.getAttribute('aria-label'), 'Antigravity settings')
    assert.equal(last.textContent, 'Advanced & diagnostics')
    assert.equal(panel().querySelector('summary')?.textContent, 'Diagnostics')
  }))

  it('keeps a rejected profile edit unsaved and sends a single revision-fenced field diff', async () => fixture('en', defaults, async state => {
    await state.open('Current session')
    await state.choose('section.agy-settings-box select', 'accept-edits')
    await act(async () => state.byText('button', 'Save profile settings').click())
    assert.deepEqual(JSON.parse(JSON.stringify(state.writes)), [{ operations: [{ op: 'set', path: ['defaultMode'], value: 'accept-edits' }], revision: 7 }])
    assert.match(state.host.querySelector('[role=alert]')?.textContent ?? '', /Could not confirm/)
    assert.doesNotMatch(state.host.textContent ?? '', /Profile settings saved/)
    assert.equal(state.panel().querySelector<HTMLSelectElement>('section.agy-settings-box select')?.value, 'accept-edits')
    assert.equal(state.byText('button', 'Save profile settings').disabled, false)
  }))

  it('rehydrates startup intent on reopening, leaves AGY confirmation separate, and never saves a failed response', async () => {
    let saved = 'plan'
    let permit = false
    await fixture('en', req => {
      if (req.path === 'mode') {
        if (req.method === 'POST') {
          if (!permit) return json({ error: 'denied' }, 403)
          saved = req.body.mode
          return json(modeState({ ok: true, requestedMode: saved }))
        }
        return json(modeState({ requestedMode: saved }))
      }
      return defaults(req)
    }, async state => {
      await state.open('Current session')
      assert.equal(state.panel().querySelector<HTMLSelectElement>('[data-agy-panel] select')?.value, 'plan')
      assert.match(state.panel().textContent ?? '', /Mode confirmed by AGYNot confirmed by AGY/)
      await state.choose('[data-agy-panel] select', 'accept-edits')
      await act(async () => state.byText('button', 'Save startup mode').click())
      assert.match(state.panel().querySelector('[role=alert]')?.textContent ?? '', /Could not confirm/)
      assert.equal(state.panel().querySelector<HTMLSelectElement>('[data-agy-panel] select')?.value, 'accept-edits')
      assert.doesNotMatch(state.panel().textContent ?? '', /Startup intent saved\./)
      permit = true
      await act(async () => state.byText('button', 'Save startup mode').click())
      assert.match(state.panel().textContent ?? '', /Startup intent saved\. AGY has not confirmed/)
      await state.remount()
      await state.open('Current session')
      assert.equal(state.panel().querySelector<HTMLSelectElement>('[data-agy-panel] select')?.value, 'accept-edits')
      assert.match(state.panel().textContent ?? '', /Mode confirmed by AGYNot confirmed by AGY/)
      assert.ok(state.requests.filter(req => req.path === 'mode' && req.method === 'GET').every(req => req.url.searchParams.get('sessionId') === 'draft-1'))
    })
  })

  it('refreshes the catalog via POST and does not expose unredacted error detail', async () => {
    await fixture('en', req => {
      if (req.path === 'catalog-refresh') {
        assert.equal(req.method, 'POST')
        assert.deepEqual(req.body, {})
        return json({ ...catalog, status: 'stale', source: 'snapshot', errorCode: 'DISCOVERY_TIMEOUT' })
      }
      return defaults(req)
    }, async state => {
      await act(async () => state.byText('button', 'Refresh models').click())
      assert.match(state.panel().textContent ?? '', /Last known models.*Last verified snapshot/)
      await state.open('Advanced & diagnostics')
      assert.equal(state.panel().querySelector('details')?.open, false)
      assert.match(state.panel().querySelector('code')?.textContent ?? '', /^DISCOVERY_TIMEOUT$/)
    })
    await fixture('en', () => json({ error: 'raw private path or credential detail' }, 403), async state => {
      assert.equal(state.byText('button', 'Refresh models').disabled, true)
      assert.doesNotMatch(state.panel().textContent ?? '', /raw private path/)
      assert.ok(!state.requests.some(req => req.method === 'POST'))
    })
  })

  it('keeps MCP edits unsaved when the host responds without the requested selection', async () => {
    let accept = false
    await fixture('en', req => {
      if (req.path === 'mcp-tools') return json(toolCatalog)
      if (req.path === 'mcp-selection') {
        assert.equal(req.method, 'POST')
        assert.deepEqual(req.body, { sessionId: 'draft-1', enabledTools: [], allowWriteTools: false })
        return json({ ok: true, selection: accept ? { ...toolCatalog.selection, enabledTools: [] } : toolCatalog.selection })
      }
      return defaults(req)
    }, async state => {
      await state.open('Current session')
      await act(async () => { state.byText('summary', 'MCP tools').parentElement!.setAttribute('open', '') })
      await act(async () => await new Promise(resolve => setTimeout(resolve, 5)))
      const toolControl = state.panel().querySelector<HTMLInputElement>('.agy-settings-tools input[type=checkbox]')!
      assert.equal(toolControl.checked, true)
      await act(async () => toolControl.click())
      await act(async () => state.byText('button', 'Save tool selection').click())
      assert.match(state.panel().querySelector('[role=alert]')?.textContent ?? '', /Could not confirm/)
      assert.equal(toolControl.checked, false, 'unsaved selection remains editable')
      assert.doesNotMatch(state.panel().textContent ?? '', /Tool selection saved/)
      accept = true
      await act(async () => state.byText('button', 'Save tool selection').click())
      assert.match(state.panel().textContent ?? '', /0 selected.*Tool selection saved/)
    })
  })

  it('hides session writes for other providers and running sessions and loads MCP/preview on demand', async () => {
    let running = false
    await fixture('en', req => {
      if (req.path === 'mode' && req.method === 'GET') return json(modeState(running ? { state: 'running', appliedMode: 'default' } : {}))
      if (req.path === 'mcp-tools') return json(toolCatalog)
      if (req.path === 'prompt-preview') return json({ presetId: null, appendText: '', totalChars: 0, sections: [] })
      return defaults(req)
    }, async state => {
      await act(async () => state.projection.set({ next: { provider: 'different', model: 'mock-model' } }))
      await state.open('Current session')
      assert.match(state.panel().textContent ?? '', /not the selected provider/)
      assert.ok(!state.requests.some(req => req.path === 'mode'))
      await act(async () => state.projection.set({ next: { provider: 'antigravity', model: 'mock-model' } }))
      assert.ok(!state.requests.some(req => req.path === 'mcp-tools' || req.path === 'prompt-preview'))
      await act(async () => { state.byText('summary', 'MCP tools').parentElement!.setAttribute('open', '') })
      // Let JSDOM deliver the native toggle dispatched by opening <details>.
      await act(async () => await new Promise(resolve => setTimeout(resolve, 5)))
      assert.ok(state.requests.some(req => req.path === 'mcp-tools'))
      assert.doesNotMatch(state.panel().textContent ?? '', /expose write tools/)
      assert.ok(!state.requests.some(req => req.path === 'prompt-preview'))
      running = true
      await act(async () => state.sessionRows.set({ byId: { 'draft-1': { id: 'draft-1', blank: false, retainedBy: { mainView: 1 } } } }))
      assert.match(state.panel().textContent ?? '', /Mode confirmed by AGYDefault/)
      assert.ok(!state.panel().querySelector('[data-agy-panel] select'))
      assert.ok(!state.requests.some(req => req.method === 'POST'))
    })
  })
})
