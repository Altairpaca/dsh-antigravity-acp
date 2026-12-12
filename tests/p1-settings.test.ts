import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import React, { act, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { CONFIG_FIELDS } from '../src/shared/config-meta.ts'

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
const profileValue: Record<string, unknown> = {
  binaryPath: 'agy', discoveryWorkspace: '/tmp', requestTimeoutMs: 30_000, stopGraceMs: 5_000,
  sandbox: true, autoApproveTools: false, permissionFollowDsh: true, permissionOverrideApproval: 'dsh',
  defaultMode: 'default', additionalDirectories: [], enableMcpGateway: true, enablePromptAppend: true,
  mcpGatewayAllowWrite: false, mcpGatewayAllowedPlugins: ['dsh-memory'],
  subagentProviderEnabled: true, subagentDefaultMode: 'one-shot',
  subagentModels: ['mock-model', 'saved-model'], teamMcpMode: 'off',
  bridgeAllowedRoutes: ['deepseek/deepseek-chat', 'legacy/model@high'], subagentRoute: '',
  subagentRoleRoutes: {}, forwardAgentMessages: false, allowNonLocalhost: false, generateTitle: false, showToolUpdates: true, showSidebarQuota: false, showSidebarQuotaScope: 'antigravity',
  contextWindow: 200_000, maxPromptBytes: 100_000, sessionIdleTtlMs: 900_000, maxCachedSessions: 6,
}
const permissionState = (fields: Record<string, unknown> = {}) => ({
  sessionId: 'draft-1',
  dsh: { available: true, preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' },
  effective: {
    source: 'dsh', sandbox: false, autoApproveTools: false, approval: 'allow', mode: 'default',
    reasons: ['dsh:danger-full-access', 'approval:never→allow'],
  },
  live: null, override: null, stale: false, running: true, ...fields,
})
const modelsCatalog = {
  agy: [{ id: 'mock-model', name: 'Mock model' }, { id: 'new-model', name: 'New model' }],
  dsh: [{
    provider: 'deepseek', name: 'DeepSeek',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }],
  }],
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
  const formView = source({ status: 'ready', value: { ...profileValue }, revision: 7, writable: true })
  const writes: { operations: any; revision: number }[] = []
  const control = { acceptWrites: true }
  const form = {
    ...formView,
    async mutate(operations: any, revision: number) {
      writes.push({ operations: JSON.parse(JSON.stringify(operations)), revision })
      if (!control.acceptWrites) return false
      const current = formView.getSnapshot()
      const value = { ...(current.value as Record<string, unknown>) }
      for (const operation of operations) value[operation.path[0]] = operation.value
      formView.set({ ...current, value, revision: (current.revision ?? 0) + 1 })
      return true
    },
  }
  const formNamespaces = new Set<string>()
  const configForms = {
    get(ns: string) { formNamespaces.add(ns); return form },
    describe: () => ({ ...source({ error: null }), ensure: async () => {} }),
  }
  const sessionRows = source({ byId: { 'draft-1': { id: 'draft-1', blank: true, retainedBy: { mainView: 1 } } } })
  const projection = source({ pending: { provider: 'antigravity', model: 'mock-model' }, lastUsed: null })
  const sessionProvider = source<string>('antigravity')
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
      if (query.path === 'session') {
        return json({ sessionId: 'draft-1', provider: sessionProvider.getSnapshot(), model: 'mock-model', blank: true, active: false })
      }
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
  async function settle(ms = 10) { await act(async () => await new Promise(resolve => setTimeout(resolve, ms))) }
  async function choose(selector: string, value: string) {
    const select = panel().querySelector<HTMLSelectElement>(selector)
    assert.ok(select, `select ${selector} not found`)
    await act(async () => {
      select.value = value
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
  }
  async function click(selector: string) {
    const element = panel().querySelector<HTMLElement>(selector)
    assert.ok(element, `${selector} not found`)
    await act(async () => element.click())
  }
  return {
    host, root, cleanups, slots, dictionaries, byText, panel, open, choose, click, settle, requests,
    projection, sessionRows, sessionProvider, writes, formNamespaces, remount, locale, control, window: dom.window,
  }
}

const usageQuota = {
  status: 'ready',
  checkedAt: 1_000,
  updatedAt: 1_000,
  errorCode: null,
  description: 'Quota summary',
  groups: [
    {
      name: 'Gemini Models',
      description: 'Models within this group: Gemini 4 Hydrogen',
      buckets: [
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.96, resetTime: '2026-12-07T15:05:05Z' },
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.49, resetTime: '2026-12-13T01:29:13Z' },
      ],
    },
    {
      name: 'Claude and GPT models',
      buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0, resetTime: '2026-12-12T03:04:08Z' },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: null, disabled: true },
      ],
    },
  ],
}
const cliStatus = {
  binary: { configured: 'agy', path: '/usr/local/bin/agy', available: true, version: '1.5.29', errorCode: null },
  release: { latestVersion: '1.5.29', updateAvailable: false, checkedAt: 1, errorCode: null },
  platform: { id: 'linux_amd64', installable: true, targetPath: '/home/u/.local/bin/agy' },
  auth: { available: true, signedIn: true, account: 'user@example.com', method: 'Google OAuth', checkedAt: 1, errorCode: null },
  install: {
    active: false, stage: 'idle', startedAt: null, finishedAt: null, fromVersion: null, toVersion: null,
    receivedBytes: 0, totalBytes: null, errorCode: null, targetPath: null,
  },
  login: { phase: 'idle', url: null, startedAt: null, finishedAt: null, account: null, errorCode: null, message: null },
}
const defaults: Handler = req => {
  if (req.path === 'catalog-status') return json(catalog)
  if (req.path === 'cli-status') return json(cliStatus)
  if (req.path === 'usage-status') return json(usageQuota)
  if (req.path === 'usage-refresh' && req.method === 'POST') return json(usageQuota)
  if (req.path === 'mode' && req.method === 'GET') return json(modeState())
  if (req.path === 'permission' && req.method === 'GET') return json(permissionState())
  if (req.path === 'permission' && req.method === 'POST') {
    const override = req.body.override
    return json(permissionState({ override, effective: {
      ...permissionState().effective, ...(override?.mode ? { mode: override.mode } : {}),
    } }))
  }
  if (req.path === 'models' && req.method === 'GET') return json(modelsCatalog)
  if (req.path === 'mcp-tools') return json(toolCatalog)
  if (req.path === 'prompt-preview') return json({ presetId: null, appendText: '', totalChars: 0, sections: [] })
  return json({ error: 'unexpected request' }, 404)
}

describe('P1: native Antigravity settings render and writes', () => {
  it('renders five tabs, three effect badges, every config field with an editable control and a badge', async () => fixture('zh', defaults, async state => {
    const { host, panel, byText, window, locale, requests, formNamespaces } = state
    assert.deepEqual([...host.querySelectorAll('[role=tab]')].map(tab => tab.textContent),
      ['连接与模型', '默认行为', '当前会话', '子代理', '高级与诊断'])
    assert.deepEqual([...formNamespaces], ['antigravity'])
    assert.deepEqual(requests.map(req => req.path).sort(), ['catalog-status', 'cli-status', 'session', 'usage-status'],
      'the connection tab loads the catalog, CLI lifecycle status, quota status, and the Host-authoritative session state')
    const effects = new Set([...host.querySelectorAll('[data-effect]')].map(el => el.getAttribute('data-effect')))
    assert.deepEqual([...effects].sort(), ['catalog', 'next-conversation', 'next-turn'])
    assert.match(host.textContent ?? '', /下个 AGY 对话生效/)
    assert.match(host.textContent ?? '', /下轮对话生效/)
    assert.match(host.textContent ?? '', /下次刷新目录生效/)

    const seen = new Set<string>()
    for (const tab of ['连接与模型', '默认行为', '当前会话', '子代理', '高级与诊断']) {
      if (tab !== '连接与模型') await state.open(tab)
      if (tab === '当前会话' || tab === '默认行为' || tab === '子代理') await state.settle()
      for (const field of [...panel().querySelectorAll('[data-field]')]) {
        const key = field.getAttribute('data-field')!
        seen.add(key)
        assert.ok(field.querySelector('[data-effect]'), `${key} shows an effect badge`)
        assert.ok(field.querySelector('input, select, textarea, button'), `${key} is editable, not read-only text`)
      }
    }
    assert.deepEqual([...seen].sort(), CONFIG_FIELDS.filter(field => !field.legacy).map(field => field.key).sort())
    assert.ok(panel().textContent?.includes('Mock model') === false, 'the advanced tab is the active one')

    const tab = byText('[role=tab]', '连接与模型')
    tab.focus()
    await act(async () => { tab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    const last = byText('[role=tab]', '高级与诊断')
    assert.equal(window.document.activeElement, last)
    assert.equal(last.getAttribute('aria-selected'), 'true')
    assert.equal(tab.tabIndex, -1)
    assert.equal(panel().id, last.getAttribute('aria-controls'))
    assert.equal(panel().querySelector('details[data-agy-diagnostics]')?.open, false)
    await act(async () => locale.set('en'))
    assert.equal(host.querySelector('[role=tablist]')?.getAttribute('aria-label'), 'Antigravity settings')
    assert.equal(last.textContent, 'Advanced & diagnostics')
    assert.equal(panel().querySelector('summary')?.textContent, 'Diagnostics')
  }))

  it('keeps global settings editable and savable without an Antigravity conversation', async () => fixture('en', defaults, async state => {
    await act(async () => state.sessionProvider.set('different'))
    await state.remount()
    await state.open('Default behavior')
    await state.settle()
    assert.ok(!state.requests.some(req => req.path === 'permission'), 'no permission request for a non-AGY conversation')
    assert.match(state.panel().textContent ?? '', /does not use Antigravity/)
    assert.match(state.panel().textContent ?? '', /danger-full-access → AGY sandbox off/)
    assert.match(state.panel().textContent ?? '', /Follow the current DSH conversation permission/)

    const toggle = state.panel().querySelector<HTMLInputElement>('[data-field="enableMcpGateway"] input[type=checkbox]')!
    assert.equal(toggle.disabled, false, 'a non-AGY conversation never gates global fields')
    await act(async () => toggle.click())
    await act(async () => state.byText('button', 'Save profile settings').click())
    assert.deepEqual(state.writes.at(-1), {
      operations: [{ op: 'set', path: ['enableMcpGateway'], value: false }], revision: 7,
    })
    assert.match(state.host.textContent ?? '', /Profile settings saved/)
    assert.equal(state.panel().querySelector<HTMLInputElement>('[data-field="enableMcpGateway"] input')?.checked, false)
  }))

  it('keeps a rejected profile write unsaved and leaves the draft editable', async () => fixture('en', defaults, async state => {
    await state.open('Default behavior')
    await state.settle()
    await state.choose('[data-field="defaultMode"] select', 'accept-edits')
    assert.deepEqual(state.writes, [])
    state.control.acceptWrites = false
    await act(async () => state.byText('button', 'Save profile settings').click())
    assert.deepEqual(state.writes.at(-1), {
      operations: [{ op: 'set', path: ['defaultMode'], value: 'accept-edits' }], revision: 7,
    })
    assert.match(state.host.querySelector('[role=alert]')?.textContent ?? '', /Could not confirm/)
    assert.doesNotMatch(state.host.textContent ?? '', /Profile settings saved/)
    assert.equal(state.panel().querySelector<HTMLSelectElement>('[data-field="defaultMode"] select')?.value, 'accept-edits')
    assert.equal(state.byText('button', 'Save profile settings').disabled, false)
  }))

  it('renders the permission card with the DSH mapping, the resolved plan and an override POST', async () => fixture('en', defaults, async state => {
    await state.open('Current session')
    await state.settle()
    const card = state.panel().querySelector<HTMLElement>('[data-agy-permission]')
    assert.ok(card, 'permission card rendered for the AGY conversation')
    assert.match(card.textContent ?? '', /danger-full-access/)
    assert.match(card.textContent ?? '', /Preset/)
    assert.match(card.textContent ?? '', /Sandbox policy/)
    assert.match(card.textContent ?? '', /How the DSH permission maps to AGY/)
    assert.match(card.textContent ?? '', /Following DSH/)
    assert.ok(card.querySelector('[data-agy-permission-plan]'))
    assert.match(card.textContent ?? '', /Approval policy/)
    assert.match(card.textContent ?? '', /Allow without asking/)

    await state.choose('[data-agy-override="mode"]', 'plan')
    const saveOverride = state.byText('button', 'Save override')
    assert.equal(saveOverride.disabled, false)
    await act(async () => saveOverride.click())
    const posted = state.requests.filter(req => req.path === 'permission' && req.method === 'POST').at(-1)!
    assert.deepEqual(posted.body, { sessionId: 'draft-1', override: { mode: 'plan' } })
    assert.match(state.panel().textContent ?? '', /Permission override saved/)
    assert.equal(state.panel().querySelector<HTMLSelectElement>('[data-agy-override="mode"]')?.value, 'plan')

    await act(async () => state.byText('button', 'Clear override').click())
    const cleared = state.requests.filter(req => req.path === 'permission' && req.method === 'POST').at(-1)!
    assert.deepEqual(cleared.body, { sessionId: 'draft-1', override: null })
    assert.match(state.panel().textContent ?? '', /Permission override cleared/)
  }))

  it('warns about live-process drift and keeps running mode changes next-turn only', async () => {
    await fixture('en', req => {
      if (req.path === 'permission' && req.method === 'GET') {
        return json(permissionState({ live: { sandbox: false, autoApproveTools: true }, stale: true }))
      }
      if (req.path === 'mode' && req.method === 'GET') return json(modeState({ state: 'running', appliedMode: 'default' }))
      return defaults(req)
    }, async state => {
      await act(async () => state.sessionRows.set({ byId: { 'draft-1': { id: 'draft-1', blank: false, retainedBy: { mainView: 1 } } } }))
      await state.open('Current session')
      await state.settle()
      assert.match(state.panel().textContent ?? '', /Mode confirmed by AGY/)
      assert.ok(!state.panel().querySelector('[data-agy-panel] select'), 'no startup-mode editor on a running conversation')
      const drift = state.panel().querySelector('[data-agy-permission-drift]')
      assert.ok(drift, 'drift warning rendered')
      assert.equal(drift.getAttribute('role'), 'alert')
      assert.match(state.panel().textContent ?? '', /no longer matches the resolved plan/)
      assert.ok(state.panel().querySelector('[data-agy-override="mode"]'), 'running conversations can change mode from the next turn')
      assert.ok(!state.requests.some(req => req.method === 'POST'))
    })
  })

  it('uses native subagent routing, hides legacy settings and can save Team MCP and reverse bridge choices', async () => fixture('en', defaults, async state => {
    await state.open('Subagents')
    await state.settle()
    assert.match(state.panel().textContent ?? '', /DSH’s native subagent tool/)
    assert.ok(!state.panel().querySelector('[data-field="subagentModels"], [data-field="subagentProviderEnabled"], [data-field="subagentDefaultMode"]'))
    const team = state.panel().querySelector<HTMLSelectElement>('[data-field="teamMcpMode"] select')!
    assert.equal(team.value, 'off')
    assert.deepEqual([...team.options].map(option => option.value), ['off', 'read-only', 'collaborate'])

    const routeList = state.panel().querySelector<HTMLElement>('[data-agy-route-list]')!
    assert.ok(routeList)
    assert.equal(routeList.querySelectorAll('select').length, 0, 'routes are checkboxes, not free text')
    assert.match(routeList.textContent ?? '', /DeepSeek/)
    assert.match(routeList.textContent ?? '', /Saved routes not in the current directory/)
    assert.ok(routeList.querySelector('[data-route="legacy/model@high"]'), 'a saved route outside the catalog stays visible')

    const advanced = state.panel().querySelector('details.agy-settings-advanced')
    assert.ok(advanced, 'legacy route settings stay in one advanced disclosure')
    assert.ok(advanced.querySelector('[data-field="subagentRoute"]'))
    assert.ok(advanced.querySelector('[data-field="subagentRoleRoutes"]'))

    await state.choose('[data-field="teamMcpMode"] select', 'collaborate')
    await act(async () => routeList.querySelector<HTMLInputElement>('[data-route="deepseek/deepseek-reasoner"] input')!.click())
    await act(async () => state.byText('button', 'Save profile settings').click())
    assert.deepEqual(state.writes.at(-1), {
      operations: [
        { op: 'set', path: ['teamMcpMode'], value: 'collaborate' },
        { op: 'set', path: ['bridgeAllowedRoutes'], value: ['deepseek/deepseek-chat', 'legacy/model@high', 'deepseek/deepseek-reasoner'] },
      ],
      revision: 7,
    })
  }))

  it('keeps draft startup mode and MCP tool receipts working on the current-session tab', async () => {
    let saved = 'plan'
    let permit = false
    let acceptSelection = false
    await fixture('en', req => {
      if (req.path === 'mode') {
        if (req.method === 'POST') {
          if (!permit) return json({ error: 'denied' }, 403)
          saved = req.body.mode
          return json(modeState({ ok: true, requestedMode: saved }))
        }
        return json(modeState({ requestedMode: saved }))
      }
      if (req.path === 'mcp-tools') return json(toolCatalog)
      if (req.path === 'mcp-selection') {
        return json({ ok: true, selection: acceptSelection ? { ...toolCatalog.selection, enabledTools: [] } : toolCatalog.selection })
      }
      return defaults(req)
    }, async state => {
      await state.open('Current session')
      await state.settle()
      assert.equal(state.panel().querySelector<HTMLSelectElement>('[data-agy-panel] select')?.value, 'plan')
      await state.choose('[data-agy-panel] select', 'accept-edits')
      await act(async () => state.byText('button', 'Save startup mode').click())
      assert.match(state.panel().querySelector('[role=alert]')?.textContent ?? '', /Could not confirm/)
      permit = true
      await act(async () => state.byText('button', 'Save startup mode').click())
      assert.match(state.panel().textContent ?? '', /Startup intent saved\. AGY has not confirmed/)

      await act(async () => { state.byText('summary', 'MCP tools').parentElement!.setAttribute('open', '') })
      await state.settle()
      const tool = state.panel().querySelector<HTMLInputElement>('.agy-settings-tools input[type=checkbox]')!
      assert.equal(tool.checked, true)
      await act(async () => tool.click())
      await act(async () => state.byText('button', 'Save tool selection').click())
      assert.match(state.panel().querySelector('[role=alert]')?.textContent ?? '', /Could not confirm/)
      acceptSelection = true
      await act(async () => state.byText('button', 'Save tool selection').click())
      assert.match(state.panel().textContent ?? '', /0 selected.*Tool selection saved/)
    })
  })

  it('refreshes the catalog via POST and keeps the redacted diagnostics behind the advanced tab', async () => {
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
      const details = state.panel().querySelector('details[data-agy-diagnostics]')
      assert.equal(details?.open, false)
      await act(async () => details!.setAttribute('open', ''))
      assert.match(state.panel().querySelector('code')?.textContent ?? '', /^DISCOVERY_TIMEOUT$/)
      for (const key of ['requestTimeoutMs', 'stopGraceMs', 'contextWindow', 'maxPromptBytes', 'sessionIdleTtlMs', 'maxCachedSessions']) {
        assert.ok(state.panel().querySelector(`[data-field="${key}"] input[type=number]`), `${key} is a number input`)
      }
      for (const key of ['allowNonLocalhost', 'generateTitle', 'showToolUpdates', 'showSidebarQuota']) {
        assert.ok(state.panel().querySelector(`[data-field="${key}"] input[type=checkbox]`), `${key} is a checkbox`)
      }
    })
    await fixture('en', () => json({ error: 'raw private path or credential detail' }, 403), async state => {
      assert.equal(state.byText('button', 'Refresh models').disabled, true)
      assert.doesNotMatch(state.panel().textContent ?? '', /raw private path/)
      assert.ok(!state.requests.some(req => req.method === 'POST'))
    })
  })
  it('requires an explicit confirmation before saving manual auto-approve', async () => fixture('en', defaults, async state => {
    await state.open('Default behavior')
    await state.settle()
    const follow = state.panel().querySelector<HTMLInputElement>('[data-field="permissionFollowDsh"] input[type=checkbox]')!
    await act(async () => follow.click())
    const autoApprove = state.panel().querySelector<HTMLInputElement>('[data-field="autoApproveTools"] input[type=checkbox]')!
    assert.equal(autoApprove.disabled, false, 'manual mode exposes the override')
    await act(async () => autoApprove.click())
    const save = () => state.byText<HTMLButtonElement>('button', 'Save profile settings')
    assert.equal(save().disabled, true, 'saving auto-approve requires confirmation')
    const bar = state.host.querySelector<HTMLElement>('[data-agy-save-bar]')
    assert.ok(bar)
    assert.match(bar.textContent ?? '', /--dangerously-skip-permissions/)
    const confirm = bar.querySelector<HTMLInputElement>('input[type=checkbox]')!
    await act(async () => confirm.click())
    assert.equal(save().disabled, false)
    await act(async () => save().click())
    assert.deepEqual(state.writes.at(-1), {
      operations: [
        { op: 'set', path: ['permissionFollowDsh'], value: false },
        { op: 'set', path: ['autoApproveTools'], value: true },
      ],
      revision: 7,
    })
    assert.match(state.host.textContent ?? '', /Profile settings saved/)
  }))

})
