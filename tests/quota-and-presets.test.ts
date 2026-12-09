import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { DEFAULT_CONFIG, resolveConfig } from '../src/host/config.ts'
import {
  McpGatewayRegistry,
  classifyGatewayTool,
  isWriteInvocation,
  openMcpGateway,
  type DshToolDefinitionLike,
} from '../src/host/mcp-gateway.ts'
import { analyzePendingMessages, isHumanMessage } from '../src/host/model-utils.ts'
import { buildPromptAppendPreview, interpolatePromptVariables } from '../src/host/prompt-append.ts'
import { registerPluginHttpRoutes } from '../src/host/settings-http.ts'
import {
  UsageQuotaTracker,
  fetchAgyUsageQuota,
  parseAgyUsageOutput,
} from '../src/host/usage-quota.ts'
import { PLUGIN_ID } from '../src/shared/constants.ts'
import { createFakeContext, FakeAgent } from './helpers/fake-dsh.ts'

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Quota...',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'Resets in 5 days',
              window: 'weekly',
              remaining_fraction: 0.4858,
              reset_time: '2026-12-13T01:29:13Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              description: 'Resets in 4 hours',
              window: '5h',
              remaining_fraction: 0.9623,
              reset_time: '2026-12-07T15:05:05Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0,
              reset_time: '2026-12-12T03:04:08Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              disabled: true,
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
})

function mockSubprocessRuntime(impl: (spec: { argv: string[] }) => {
  stdout: string
  stderr?: string
  exitOk: boolean
  delayMs?: number
}) {
  return {
    async resolveExecutable(bin: string) { return `/usr/bin/${bin}` },
    spawn(spec: { argv: string[] }) {
      const stdout = new EventEmitter() as NodeJS.ReadableStream & EventEmitter
      const stderr = new EventEmitter() as NodeJS.ReadableStream & EventEmitter
      let stdinEnded = false
      let terminated = false
      const res = impl(spec)
      let resolveDone!: () => void
      const done = new Promise<void>(r => { resolveDone = r })
      return {
        stdin: {
          write() { return true },
          end() { stdinEnded = true },
        } as unknown as NodeJS.WritableStream & { end(): void },
        stdout,
        stderr,
        done,
        terminate() {
          terminated = true
          resolveDone()
        },
        async waitForExit(signal?: AbortSignal) {
          assert.equal(stdinEnded, true, 'usage CLI stdin must be closed immediately')
          if (res.delayMs) {
            await new Promise<void>(resolve => {
              const t = setTimeout(resolve, res.delayMs)
              signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
            })
          }
          if (terminated || signal?.aborted) {
            stdout.emit('end')
            stderr.emit('end')
            resolveDone()
            return false
          }
          if (res.stdout) stdout.emit('data', Buffer.from(res.stdout))
          if (res.stderr) stderr.emit('data', Buffer.from(res.stderr))
          stdout.emit('end')
          stderr.emit('end')
          resolveDone()
          return res.exitOk
        },
      }
    },
  }
}

describe('Quota usage sync (host + routes + client card)', () => {
  it('parses agy usage --output-format json output and classifies auth failures', () => {
    const parsed = parseAgyUsageOutput(SAMPLE_AGY_USAGE_JSON)
    assert.equal(parsed.groups.length, 2)
    assert.equal(parsed.groups[0]!.buckets[0]!.remainingFraction, 0.4858)
    assert.equal(parsed.groups[1]!.buckets[1]!.disabled, true)
    assert.equal(parsed.groups[1]!.buckets[1]!.remainingFraction, null)

    const noisy = `Fetching usage...\n${SAMPLE_AGY_USAGE_JSON}\n`
    assert.equal(parseAgyUsageOutput(noisy).groups.length, 2)

    assert.throws(
      () => parseAgyUsageOutput(JSON.stringify({ status: 'ERROR', error: 'Unauthorized: sign in required' })),
      (err: any) => err?.code === 'ACP_AUTH_REQUIRED',
    )
    assert.throws(
      () => parseAgyUsageOutput('not json'),
      (err: any) => err?.code === 'USAGE_INVALID_RESPONSE',
    )
  })

  it('spawns agy usage --output-format json and coalesces/caches in UsageQuotaTracker', async () => {
    const argvSeen: string[][] = []
    const runtime = mockSubprocessRuntime(spec => {
      argvSeen.push(spec.argv)
      return { stdout: SAMPLE_AGY_USAGE_JSON, exitOk: true }
    })

    const data = await fetchAgyUsageQuota({
      runtime,
      binaryPath: 'agy',
      cwd: process.cwd(),
      timeoutMs: 5_000,
    })
    assert.deepEqual(argvSeen, [['/usr/bin/agy', 'usage', '--output-format', 'json']])
    assert.equal(data.groups[0]!.name, 'Gemini Models')

    const tracker = new UsageQuotaTracker()
    assert.equal(tracker.status().status, 'idle')

    let calls = 0
    const [r1, r2] = await Promise.all([
      tracker.refresh(async () => { calls += 1; return data }),
      tracker.refresh(async () => { calls += 1; return data }),
    ])
    assert.equal(calls, 1, 'concurrent refreshes coalesce to one CLI probe')
    assert.equal(r1.status, 'ready')
    assert.equal(r2.groups.length, 2)

    // Auto refresh inside cooldown window reuses cached ready state
    const auto = await tracker.refresh(async () => { calls += 1; return data }, { auto: true })
    assert.equal(calls, 1)
    assert.equal(auto.status, 'ready')

    // Subsequent failing explicit refresh preserves previous groups as stale
    const stale = await tracker.refresh(async () => {
      calls += 1
      throw new Error('401 Unauthorized')
    }, { auto: false })
    assert.equal(calls, 2)
    assert.equal(stale.status, 'stale')
    assert.equal(stale.errorCode, 'ACP_AUTH_REQUIRED')
    assert.equal(stale.groups.length, 2)

    tracker.reset()
    assert.equal(tracker.status().status, 'idle')
    assert.equal(tracker.status().groups.length, 0)
  })

  it('exposes /usage-status and /usage-refresh owner-authenticated routes', async t => {
    const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()
    const config = resolveConfig({ ...DEFAULT_CONFIG })
    const gatewayRegistry = new McpGatewayRegistry()
    let refreshCalls: boolean[] = []
    const sampleStatus = {
      status: 'ready' as const,
      checkedAt: 1000,
      updatedAt: 1000,
      errorCode: null,
      description: 'Quota',
      groups: [],
    }
    const ctx = {
      agents: { get: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }) },
      get(service: string) {
        if (service === 'webServer') return {
          host: '127.0.0.1',
          register(route: { path: string; handler: any }) {
            handlers.set(route.path, route.handler)
            return () => handlers.delete(route.path)
          },
        }
        if (service === 'connection') return {
          admit(req: IncomingMessage) {
            if (!req.headers.cookie) return { rejection: 401 }
            return { peer: { principal: { kind: req.headers.cookie === 'test=owner' ? 'owner' : 'guest' } } }
          },
        }
      },
    }
    const dispose = registerPluginHttpRoutes({
      ctx: ctx as never,
      config,
      gatewayRegistry,
      adapter: {
        catalogStatus: () => ({ status: 'idle', source: null, checkedAt: null, updatedAt: null, models: [], defaultModel: null, errorCode: null }),
        refreshCatalog: async () => ({ status: 'ready', source: 'acp', checkedAt: 1, updatedAt: 1, models: [], defaultModel: null, errorCode: null }),
        usageStatus: () => ({ ...sampleStatus, status: refreshCalls.length ? 'ready' : 'idle' }),
        refreshUsage: async (opts?: { auto?: boolean }) => { refreshCalls.push(Boolean(opts?.auto)); return sampleStatus },
        getSessionModeStatus: async () => ({ requestedMode: null, appliedMode: null }),
        getActiveSession: () => undefined,
        setSessionMode: async () => {},
        listAcpSessions: async () => [],
        forkAcpSession: async () => ({ agySessionId: 'x', cwd: '/' }),
        getPermissionStatus: () => ({} as any),
        setSessionPermissionOverride: () => null,
      },
      onCatalogRefreshed: () => {},
    })
    const server = createServer((req, res) => {
      const h = handlers.get(new URL(req.url ?? '/', 'http://dsh.invalid').pathname)
      if (h) void h(req, res)
      else { res.writeHead(404); res.end() }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { dispose(); server.closeAllConnections(); server.close() })
    const addr = server.address() as { port: number }

    const call = (p: string, body?: object, auth = true) => fetch(`http://127.0.0.1:${addr.port}/plugins/antigravity${p}`, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: {
        ...(auth ? { cookie: 'test=owner' } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })

    assert.equal((await call('/usage-status', undefined, false)).status, 401)
    assert.equal((await call('/usage-status')).status, 200)
    const refreshed = await call('/usage-refresh', { auto: true })
    assert.equal(refreshed.status, 200)
    assert.deepEqual(refreshCalls, [true])
  })

  it('registers plugins.bundle.config and settings.section.icon and renders QuotaCard when embedded', async () => {
    const clientCode = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    const require = createRequire(import.meta.url)
    const dom = new JSDOM('<div id="root"></div>', { url: 'https://harness.test/' })
    const origDoc = globalThis.document
    const origWin = globalThis.window
    const origAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
    Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })

    const slots: Array<{ options: any; component: any }> = []
    let quotaStatusPayload = {
      status: 'idle',
      checkedAt: null,
      updatedAt: null,
      errorCode: null,
      description: null,
      groups: [],
    }
    let refreshCount = 0
    const sandbox: Record<string, unknown> = {
      window: {
        __ModuleLoader__: {
          load(entry: any) {
            const mod = entry.factory(require)
            mod.apply({
              slots: {
                inject(_name: string, fn: () => () => void) { return fn() },
                register(options: any, component: any) {
                  slots.push({ options, component })
                  return () => {}
                },
              },
              locale: {
                register: () => () => {},
                bind: () => (k: string) => k,
              },
              get: () => undefined,
              effect: (fn: () => () => void) => fn(),
            })
          },
        },
      },
      document: dom.window.document,
      URL,
      AbortController,
      async fetch(input: URL, opts?: RequestInit) {
        const path = new URL(String(input)).pathname.split('/').at(-1)
        if (path === 'catalog-status') {
          return Response.json({ status: 'ready', source: 'acp', checkedAt: 1, updatedAt: 1, models: [], defaultModel: null, errorCode: null })
        }
        if (path === 'usage-status') return Response.json(quotaStatusPayload)
        if (path === 'usage-refresh') {
          refreshCount += 1
          const body = typeof opts?.body === 'string' ? JSON.parse(opts.body) : {}
          assert.equal(typeof body.auto, 'boolean')
          quotaStatusPayload = {
            status: 'ready',
            checkedAt: 2000,
            updatedAt: 2000,
            errorCode: null,
            description: 'Weekly and 5h limits',
            groups: parseAgyUsageOutput(SAMPLE_AGY_USAGE_JSON).groups as any,
          }
          return Response.json(quotaStatusPayload)
        }
        return Response.json({}, { status: 404 })
      },
    }

    try {
      vm.runInNewContext(clientCode, sandbox)
      assert.ok(slots.some(s => s.options.name === 'settings.section.icon' && s.options.id === 'antigravity'))
      const bundleSlot = slots.find(s => s.options.name === 'plugins.bundle.config' && s.options.key === PLUGIN_ID)
      assert.ok(bundleSlot, 'registers plugins.bundle.config keyed by @altairpaca/dsh-antigravity')

      const host = dom.window.document.getElementById('root')!
      const root = createRoot(host)
      const dict = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8')).ui
      const t = (k: string, vals?: Record<string, unknown>) =>
        (dict[k] ?? k).replace(/\{(\w+)\}/g, (_m: string, name: string) => String(vals?.[name] ?? ''))

      await act(async () => {
        root.render(React.createElement(bundleSlot.component, { ...bundleSlot.options.inject(), t }))
      })
      await act(async () => { await new Promise(r => setTimeout(r, 30)) })

      // Auto-sync fired on idle and rendered quota bars
      assert.equal(refreshCount, 1)
      const quotaBox = host.querySelector('[data-agy-quota]')
      assert.ok(quotaBox)
      // The title names the product, not a bare "account quota".
      assert.match(quotaBox.textContent ?? '', /Antigravity 账号额度/)
      // Pool names are humanised, and each pool's verdict is its OWN:
      // Gemini healthy, GPT/Claude exhausted — neither bleeds into the other.
      assert.match(quotaBox.textContent ?? '', /Gemini/)
      assert.match(quotaBox.textContent ?? '', /GPT \/ Claude/)
      assert.match(quotaBox.textContent ?? '', /可用/)
      assert.match(quotaBox.textContent ?? '', /本池已耗尽/)
      // Both windows of the healthy pool survive; the disabled one says so.
      assert.match(quotaBox.textContent ?? '', /剩余 96%/)
      assert.match(quotaBox.textContent ?? '', /剩余 49%/)
      assert.match(quotaBox.textContent ?? '', /当前不适用/)
      // The exhausted pool's own weekly cell is the only one marked exhausted.
      const rows = [...quotaBox.querySelectorAll('[role="row"]')].filter(row => row.querySelector('[role="rowheader"]'))
      assert.equal(rows.length, 2, 'one row per quota pool')
      assert.equal(rows[0]!.getAttribute('data-tone'), 'normal')
      assert.equal(rows[1]!.getAttribute('data-tone'), 'danger')

      // Embedded mode hides outer duplicate h2
      assert.equal(host.querySelector('h2'), null)

      // Manual refresh button works
      const refreshBtn = [...quotaBox.querySelectorAll('button')].find(b => b.textContent?.includes('刷新额度'))
      assert.ok(refreshBtn)
      await act(async () => { refreshBtn.click() })
      await act(async () => { await new Promise(r => setTimeout(r, 15)) })
      assert.equal(refreshCount, 2)

      await act(async () => root.unmount())
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWin })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: origDoc })
      if (origAct === undefined) Reflect.deleteProperty(globalThis as any, 'IS_REACT_ACT_ENVIRONMENT')
      else Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: origAct })
      dom.window.close()
    }
  })
})

describe('Preset adaptation (cordis / ptc / standard / minimal)', () => {
  it('discovers agent-scoped preset tools and gates plugin_manager mutations behind write approval', async () => {
    const executed: Array<{ name: string; args: Record<string, unknown> }> = []
    const mk = (name: string): DshToolDefinitionLike => ({
      name,
      description: `${name} tool`,
      parameters: { type: 'object', properties: {} },
      async execute(args) {
        executed.push({ name, args })
        return { ok: true, name, args }
      },
    })

    const globalTools = [mk('memory_search'), mk('bash')]
    const cordisTools = [
      mk('cordis_inspect_list'),
      mk('cordis_inspect_query'),
      mk('plugin_market'),
      mk('plugin_manager'),
      mk('skill'),
      mk('present'),
    ]

    const cordisAgent = new FakeAgent('sess-cordis')
    const minimalAgent = new FakeAgent('sess-minimal')

    const toolsService = {
      definitions: (scope?: unknown) => scope === cordisAgent ? [...globalTools, ...cordisTools] : globalTools,
      get: (name: string, scope?: unknown) =>
        (scope === cordisAgent ? [...globalTools, ...cordisTools] : globalTools).find(d => d.name === name),
    }

    assert.equal(classifyGatewayTool('cordis_inspect_list', DEFAULT_CONFIG.mcpGatewayAllowedPlugins).eligible, true)
    assert.equal(classifyGatewayTool('plugin_manager', DEFAULT_CONFIG.mcpGatewayAllowedPlugins).access, 'write')
    assert.equal(isWriteInvocation('plugin_manager', { action: 'list_plugins' }, 'write'), false)
    assert.equal(isWriteInvocation('plugin_manager', { action: 'install_bundle' }, 'write'), true)

    const registry = new McpGatewayRegistry()
    const minimalList = registry.listAvailableTools({
      toolsService,
      allowedPlugins: DEFAULT_CONFIG.mcpGatewayAllowedPlugins,
      allowWriteTools: false,
      sessionId: minimalAgent.id,
      agent: minimalAgent,
    })
    assert.deepEqual(minimalList.selection.enabledTools, ['memory_search'])

    const cordisList = registry.listAvailableTools({
      toolsService,
      allowedPlugins: DEFAULT_CONFIG.mcpGatewayAllowedPlugins,
      allowWriteTools: true,
      sessionId: cordisAgent.id,
      agent: cordisAgent,
    })
    assert.deepEqual(
      [...cordisList.selection.enabledTools].sort(),
      ['cordis_inspect_list', 'cordis_inspect_query', 'memory_search', 'plugin_market', 'skill'],
    )
    assert.ok(cordisList.tools.some(t => t.name === 'plugin_manager' && t.access === 'write'))
    assert.equal(cordisList.tools.some(t => t.name === 'present'), false)

    // Enable plugin_manager explicitly with approval rejected -> list_plugins succeeds, install_bundle blocked!
    registry.setSelection(cordisAgent.id, {
      enabledTools: ['cordis_inspect_list', 'plugin_manager', 'skill'],
      allowWriteTools: true,
      enabledPlugins: [...DEFAULT_CONFIG.mcpGatewayAllowedPlugins],
    })
    const ctx = createFakeContext({ approvalOutcome: 'rejected' })
    ctx.setService('tools', toolsService)

    const gw = await openMcpGateway({
      ctx,
      agent: cordisAgent,
      registry,
      allowedPlugins: DEFAULT_CONFIG.mcpGatewayAllowedPlugins,
      allowWriteTools: true,
    })
    assert.ok(gw)
    try {
      const rpc = (method: string, params?: Record<string, unknown>) => fetch(gw.mcpServer.url!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: gw.mcpServer.headers![0]!.value,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }).then(r => r.json() as Promise<any>)

      const listed = await rpc('tools/list')
      assert.deepEqual(
        listed.result.tools.map((t: any) => t.name).sort(),
        ['cordis_inspect_list', 'plugin_manager', 'skill'],
      )

      const readRes = await rpc('tools/call', { name: 'plugin_manager', arguments: { action: 'list_plugins' } })
      assert.equal(readRes.result.isError, undefined)
      assert.equal(ctx.approval.requests.length, 0)

      const writeRes = await rpc('tools/call', { name: 'plugin_manager', arguments: { action: 'install_bundle', target: '/tmp/foo' } })
      assert.equal(writeRes.result.isError, true)
      assert.equal(JSON.parse(writeRes.result.content[0].text).code, 'ACP_MCP_WRITE_FORBIDDEN')
      assert.equal(ctx.approval.requests.length, 1)
    } finally {
      await gw.close()
    }
  })

  it('interpolates {{model}} and includes dsh-doc skills catalog for cordis/standard presets', async () => {
    assert.equal(interpolatePromptVariables('Powered by {{model}} ({{missing}})', { model: 'gemini-4-hydrogen' }),
      'Powered by gemini-4-hydrogen ({{missing}})')

    const ctx = createFakeContext()
    const agent = new FakeAgent('sess-cordis-prompt', {
      model: { provider: 'antigravity', model: 'gemini-4-hydrogen' },
    })
    ctx.agents.register(agent)

    ctx.setService('agentPresets', {
      presetForSession: () => 'cordis',
    })
    ctx.setService('systemPrompt', {
      assemble: async (opts: any) => {
        assert.equal(opts.scope, agent)
        return {
          variables: { model: 'gemini-4-hydrogen' },
          sections: [
            { name: 'deployment:persona-prefix', text: 'You are a coding agent powered by the {{model}} model.\nYou help the user customize DeepSeek Harness itself.' },
            { name: 'tool:cordis', text: 'EXCLUDED_TOOL_SECTION' },
          ],
        }
      },
    })
    ctx.setService('skills', {
      snapshot: async () => ({
        complete: true,
        skills: [
          { name: 'dsh-doc', description: 'Find facts about DeepSeek Harness itself.' },
          { name: 'hidden-skill', description: 'Hidden', disableModelInvocation: true },
        ],
      }),
    })

    const preview = await buildPromptAppendPreview({
      ctx,
      agent,
      includeMemoryGuidance: false,
      allowMemoryWrite: false,
      includeSkillCatalog: true,
    })
    assert.equal(preview.presetId, 'cordis')
    assert.ok(preview.appendText.includes('powered by the gemini-4-hydrogen model'))
    assert.ok(!preview.appendText.includes('{{model}}'))
    assert.ok(preview.appendText.includes('customize DeepSeek Harness itself'))
    assert.ok(preview.appendText.includes('`dsh-doc`'))
    assert.ok(!preview.appendText.includes('hidden-skill'))
    assert.ok(!preview.appendText.includes('EXCLUDED_TOOL_SECTION'))
  })

  it('forwards /skill-name skill-invocation messages without breaking turn-1 isHumanMessage count', () => {
    const messages = [
      { id: 'u1', role: 'user', content: '/dsh-doc how do slots work?', source: { kind: 'user' } },
      { id: 's1', role: 'user', content: '<skill_content name="dsh-doc">Docs...</skill_content>', source: { kind: 'skill-invocation' } },
      { id: 'rc1', role: 'user', content: '<runtime_context/>', source: { kind: 'runtime-context' } },
    ]
    assert.equal(messages.filter(isHumanMessage).length, 1)
    const analysis = analyzePendingMessages(messages, new Set())
    assert.equal(analysis.pendingHuman.length, 2)
    assert.equal(analysis.pendingHuman[1]!.key, 'id:s1')
  })
})
