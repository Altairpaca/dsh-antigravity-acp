import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { AntigravityAdapter } from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, resolveConfig } from '../src/host/config.ts'
import { McpGatewayRegistry, openMcpGateway, type DshToolDefinitionLike } from '../src/host/mcp-gateway.ts'
import { buildPromptAppendPreview } from '../src/host/prompt-append.ts'
import { PLUGIN_ID, PLUGIN_RECORD_TYPES, PROVIDER_ID } from '../src/shared/constants.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

function createSampleTools(executed: Array<{ name: string; args: Record<string, unknown> }>) {
  const mk = (name: string, description: string): DshToolDefinitionLike => ({
    name,
    description,
    parameters: { type: 'object', properties: {} },
    async execute(args) {
      executed.push({ name, args })
      return { ok: true, tool: name, args }
    },
  })

  const defs: DshToolDefinitionLike[] = [
    // @restregular/dsh-memory read-only
    mk('memory_search', 'Search memory entries'),
    mk('memory_get', 'Get memory entries by ID'),
    mk('memory_list', 'List memory entries'),
    mk('memory_scopes', 'List or manage memory scopes'),
    // @restregular/dsh-memory write (must default OFF)
    mk('memory_save', 'Save a memory entry'),
    mk('memory_forget', 'Forget a memory entry'),
    mk('memory_move', 'Move a memory entry'),
    // Optional domain read-only + write (dsh-finance-tools)
    mk('finance_status', 'Read portfolio status'),
    mk('finance_net_worth', 'Read net worth summary'),
    mk('finance_panel_update', 'Mutate finance panel'),
    // Hard-excluded DSH built-in & context tools
    mk('bash', 'Run bash command'),
    mk('read_file', 'Read workspace file'),
    mk('str_replace_editor', 'Edit file'),
    mk('todo_write', 'Write todo list'),
    mk('enter_plan_mode', 'Enter DSH plan mode'),
    mk('subagent', 'DSH subagent tool'),
    mk('render_ui', 'GenUI tool'),
    mk('context_snapshot', 'dsh-context snapshot'),
  ]

  return {
    getAll: () => defs,
    get: (name: string) => defs.find(d => d.name === name),
  }
}

describe('P4: Pre-session prompt append passthrough, read-only-by-default MCP gateway, and client wiring', () => {
  it('extracts persona/instructions + dsh-genui fence into _meta.antigravity.systemPrompt.append while filtering DSH tools and dsh-context', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const store = new MemoryBindingStore()
    const agent = new FakeAgent('sess-p4-prompt')
    ctx.agents.register(agent)

    ctx.setService('agentPresets', {
      presetForSession: () => 'research-pro',
    })
    ctx.setService('systemPrompt', {
      assemble: async () => ({
        sections: [
          { name: 'dsh-context:prompt-prefix', text: 'EXCLUDED_CONTEXT_PREFIX' },
          { name: 'harness:identity', text: 'EXCLUDED_HARNESS_IDENTITY' },
          { name: 'deployment:persona-prefix', text: 'Speak concisely in Chinese.' },
          { name: 'tool:bash', text: 'EXCLUDED_BASH_TOOL_DOC' },
          { name: 'tool:fs', text: 'EXCLUDED_FS_TOOL_DOC' },
          { name: 'memory:policy', text: 'Use memory_search to recall facts.\nCall memory_save to persist.' },
          { name: 'genui:fence', text: 'Use ```dsh-ui``` fences for rich cards.' },
          { name: 'genui:native', text: 'EXCLUDED_GENUI_NATIVE' },
          { name: 'dsh-context:prompt-suffix', text: 'EXCLUDED_CONTEXT_SUFFIX' },
        ],
      }),
    })

    const preview = await buildPromptAppendPreview({
      ctx,
      agent,
      includeMemoryGuidance: true,
      allowMemoryWrite: false,
    })

    assert.equal(preview.presetId, 'research-pro')
    assert.ok(preview.appendText.includes('Speak concisely in Chinese.'))
    assert.ok(preview.appendText.includes('```dsh-ui```'))
    assert.ok(preview.appendText.includes('Use memory_search to recall facts.'))
    assert.ok(!preview.appendText.includes('memory_save'), 'Write memory guidance must be stripped when read-only')
    assert.ok(!preview.appendText.includes('EXCLUDED_CONTEXT_PREFIX'))
    assert.ok(!preview.appendText.includes('EXCLUDED_CONTEXT_SUFFIX'))
    assert.ok(!preview.appendText.includes('EXCLUDED_BASH_TOOL_DOC'))
    assert.ok(!preview.appendText.includes('EXCLUDED_FS_TOOL_DOC'))
    assert.ok(!preview.appendText.includes('EXCLUDED_HARNESS_IDENTITY'))
    assert.ok(!preview.appendText.includes('EXCLUDED_GENUI_NATIVE'))

    // End-to-end delivery through AntigravityAdapter -> _meta.antigravity.systemPrompt.append
    const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy', enablePromptAppend: true })
    const adapter = new AntigravityAdapter(config, ctx as any, store, {
      hooks: {
        buildSystemPromptAppend: async () => preview.appendText,
      },
    })

    try {
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [{ id: 'pa-1', role: 'user', content: '[ECHO_APPEND]' }] as any,
      })) {
        chunks.push(chunk)
      }
      const echoed = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.ok(echoed.startsWith('APPEND:'))
      assert.ok(echoed.includes('Speak concisely in Chinese.'))
      assert.ok(echoed.includes('```dsh-ui```'))
    } finally {
      await adapter.dispose()
    }
  })

  it('enforces read-only-by-default MCP gateway, excludes built-ins/dsh-context, and gates write ops behind explicit opt-in + DSH approval', async () => {
    const executed: Array<{ name: string; args: Record<string, unknown> }> = []
    const toolsService = createSampleTools(executed)
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime, approvalOutcome: 'rejected' })
    ctx.setService('tools', toolsService)

    const registry = new McpGatewayRegistry()
    const agent = new FakeAgent('sess-p4-gw')
    ctx.agents.register(agent)

    // 1) Default catalog: read-only memory enabled, writes OFF, built-ins & dsh-context excluded
    const defaultCatalog = registry.listAvailableTools({
      toolsService,
      allowedPlugins: ['dsh-memory'],
      allowWriteTools: false,
      sessionId: agent.id,
    })

    const names = defaultCatalog.tools.map(t => t.name)
    assert.ok(!names.includes('bash'))
    assert.ok(!names.includes('read_file'))
    assert.ok(!names.includes('str_replace_editor'))
    assert.ok(!names.includes('todo_write'))
    assert.ok(!names.includes('enter_plan_mode'))
    assert.ok(!names.includes('subagent'))
    assert.ok(!names.includes('render_ui'))
    assert.ok(!names.includes('context_snapshot'))

    assert.deepEqual(
      [...defaultCatalog.selection.enabledTools].sort(),
      ['memory_get', 'memory_list', 'memory_scopes', 'memory_search'],
    )
    assert.equal(defaultCatalog.selection.allowWriteTools, false)

    // 2) Open read-only gateway and test via real agy acp mock [MCP_CALL]
    const readOnlyGw = await openMcpGateway({
      ctx,
      agent,
      registry,
      allowedPlugins: ['dsh-memory', 'dsh-finance-tools'],
      allowWriteTools: false,
    })
    assert.ok(readOnlyGw)

    const store = new MemoryBindingStore()
    const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
    const adapter = new AntigravityAdapter(config, ctx as any, store, {
      hooks: {
        createBridges: async () => [readOnlyGw],
      },
    })

    try {
      // Read tool memory_search succeeds
      const searchReq = JSON.stringify({
        serverName: 'dsh-gateway',
        method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: 'ACP' } },
      })
      const chunks1 = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [{ id: 'gw-1', role: 'user', content: `[MCP_CALL] ${searchReq}` }] as any,
      })) {
        chunks1.push(chunk)
      }
      const rpc1 = JSON.parse(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''))
      assert.equal(rpc1.result.isError, undefined)
      assert.equal(JSON.parse(rpc1.result.content[0].text).tool, 'memory_search')

      // Read-only memory_scopes(action: 'edit') MUST be blocked!
      const scopesEditReq = JSON.stringify({
        serverName: 'dsh-gateway',
        method: 'tools/call',
        params: { name: 'memory_scopes', arguments: { action: 'edit' } },
      })
      const chunks2 = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [
          { id: 'gw-1', role: 'user', content: `[MCP_CALL] ${searchReq}` },
          { id: 'gw-2', role: 'user', content: `[MCP_CALL] ${scopesEditReq}` },
        ] as any,
      })) {
        chunks2.push(chunk)
      }
      const rpc2 = JSON.parse(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''))
      assert.equal(rpc2.result.isError, true)
      assert.equal(JSON.parse(rpc2.result.content[0].text).code, 'ACP_MCP_WRITE_FORBIDDEN')

      // Direct call to memory_save while write ops are OFF MUST be blocked!
      const saveBlockedReq = JSON.stringify({
        serverName: 'dsh-gateway',
        method: 'tools/call',
        params: { name: 'memory_save', arguments: { content: 'secret' } },
      })
      const chunks3 = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [
          { id: 'gw-1', role: 'user', content: `[MCP_CALL] ${searchReq}` },
          { id: 'gw-2', role: 'user', content: `[MCP_CALL] ${scopesEditReq}` },
          { id: 'gw-3', role: 'user', content: `[MCP_CALL] ${saveBlockedReq}` },
        ] as any,
      })) {
        chunks3.push(chunk)
      }
      const rpc3 = JSON.parse(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''))
      assert.equal(rpc3.result.isError, true)
      assert.equal(JSON.parse(rpc3.result.content[0].text).code, 'ACP_MCP_WRITE_FORBIDDEN')
      assert.equal(executed.some(e => e.name === 'memory_save'), false)
    } finally {
      await adapter.dispose()
      await readOnlyGw.close()
    }

    // 3) Explicitly enable write ops: approval rejected -> blocked; approval allowed-once -> executed!
    registry.setSelection(agent.id, {
      enabledTools: ['memory_search', 'memory_save', 'finance_status'],
      allowWriteTools: true,
      enabledPlugins: ['dsh-memory', 'dsh-finance-tools'],
    })

    // First with rejected approval
    const rejectedGw = await openMcpGateway({
      ctx,
      agent,
      registry,
      allowedPlugins: ['dsh-memory', 'dsh-finance-tools'],
      allowWriteTools: true,
    })
    assert.ok(rejectedGw)
    try {
      const resp = await fetch(rejectedGw.mcpServer.url!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: rejectedGw.mcpServer.headers![0]!.value,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'memory_save', arguments: { content: 'should be denied' } },
        }),
      }).then(r => r.json() as Promise<any>)
      assert.equal(resp.result.isError, true)
      assert.equal(JSON.parse(resp.result.content[0].text).code, 'ACP_MCP_WRITE_FORBIDDEN')
      assert.equal(ctx.approval.requests.length, 1)
      assert.equal(executed.some(e => e.name === 'memory_save'), false)
    } finally {
      await rejectedGw.close()
    }

    // Now with allowed-once approval
    const approvedCtx = createFakeContext({ runtime, approvalOutcome: 'allowed-once' })
    approvedCtx.setService('tools', toolsService)
    const approvedGw = await openMcpGateway({
      ctx: approvedCtx,
      agent,
      registry,
      allowedPlugins: ['dsh-memory', 'dsh-finance-tools'],
      allowWriteTools: true,
    })
    assert.ok(approvedGw)
    try {
      const resp = await fetch(approvedGw.mcpServer.url!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: approvedGw.mcpServer.headers![0]!.value,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'memory_save', arguments: { content: 'approved note' } },
        }),
      }).then(r => r.json() as Promise<any>)
      assert.equal(resp.result.isError, undefined)
      assert.equal(approvedCtx.approval.requests.length, 1)
      assert.equal(executed.some(e => e.name === 'memory_save'), true)
    } finally {
      await approvedGw.close()
    }
  })

  it('loads the client bundle and registers disposable timeline reducers, chat slots, activity and settings', () => {
    const clientBundlePath = fileURLToPath(new URL('../lib/client.js', import.meta.url))
    const code = readFileSync(clientBundlePath, 'utf8')
    const nodeRequire = createRequire(import.meta.url)

    let loadedId = ''
    let clientExports: any
    const sandbox: Record<string, unknown> = {
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: (req: (id: string) => unknown) => unknown }) {
            loadedId = entry.id
            clientExports = entry.factory(modId => nodeRequire(modId))
          },
        },
      },
      console,
      setTimeout,
      clearTimeout,
    }
    vm.runInNewContext(code, sandbox)

    assert.equal(loadedId, PLUGIN_ID)
    assert.equal(typeof clientExports?.apply, 'function')

    const registeredSlots: Array<Record<string, unknown>> = []
    const registeredEvents: Array<Record<string, unknown>> = []
    const nodeDisposers: Array<() => void> = []
    const registeredLocales: string[] = []
    const registerSlot = (opts: Record<string, unknown>) => {
      registeredSlots.push(opts)
      return () => { registeredSlots.splice(registeredSlots.indexOf(opts), 1) }
    }
    const scopedSlots = {
      inject: (_name: string, attach: () => () => void) => nodeDisposers.push(attach()),
      register: registerSlot,
    }

    clientExports.apply({
      locale: {
        register: (ns: string) => {
          registeredLocales.push(ns)
          return () => {}
        },
      },
      slots: scopedSlots,
      get uiConversation() { throw new Error('cannot get property "uiConversation" without inject') },
      inject: (deps: string[], perform: (context: unknown) => void) => {
        // The plugin installs one optional-scope hook per service it reads
        // (`sessions` for the freshness triggers, `uiConversation` for the
        // timeline nodes). Both are legitimate; what matters is that the
        // timeline registration happens inside the uiConversation scope.
        assert.deepEqual(Array.from(deps), deps[0] === 'sessions' ? ['sessions'] : ['uiConversation'])
        perform({
          slots: scopedSlots,
          sessions: {},
          effect: (attach: () => () => void) => nodeDisposers.push(attach()),
          uiConversation: {
            events: { register: (def: Record<string, unknown>) => {
              registeredEvents.push(def)
              return () => { registeredEvents.splice(registeredEvents.indexOf(def), 1) }
            } },
          },
        })
      },
    })

    assert.deepEqual(registeredLocales, ['antigravity.ui'])
    assert.deepEqual(
      registeredEvents.map(e => e.kind),
      ['antigravity/tool-call', 'antigravity/subagent', 'antigravity/command', 'antigravity/question'],
    )

    const chatSlotKeys = registeredSlots
      .filter(s => s.name === 'conversation.chat.node')
      .map(s => s.key)
    assert.deepEqual(chatSlotKeys, [
      'antigravity/tool-call',
      'antigravity/subagent',
      'antigravity/command',
      'antigravity/question',
      'antigravity/failed-reasoning',
    ])
    assert.ok(!registeredSlots.some(s => s.name === 'conversation.hero.options'), 'session editor is owned by settings, not duplicated in the composer')
    assert.ok(registeredSlots.some(s => s.name === 'settings.section' && s.id === 'antigravity'))
    assert.ok(!registeredSlots.some(s => s.name === 'conversation.session.header.utilities' || s.name === 'conversation.view'),
      'the tool timeline belongs only to the main chat')

    const toolReducer = registeredEvents.find(e => e.kind === 'antigravity/tool-call') as any
    const match = toolReducer.match[PLUGIN_RECORD_TYPES.toolCall]({
      type: PLUGIN_RECORD_TYPES.toolCall,
      data: { turn: 2, step: 1, toolCallId: 'tc-1', title: 'Edit file', status: 'in_progress' },
    })
    assert.deepEqual({ ...match }, { id: '2:1:tc-1', role: 'start' })
    for (const dispose of nodeDisposers) dispose()
    assert.equal(registeredEvents.length, 0)
    assert.equal(registeredSlots.length, 0)
  })

  it('loads built lib/index.js host bundle and wires Cordis plugin apply() cleanly', async () => {
    const hostBundleUrl = new URL('../lib/index.js', import.meta.url).href
    const hostMod = await import(hostBundleUrl)
    assert.equal(hostMod.name, 'antigravity')
    assert.ok(hostMod.Config)

    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime, tools: true })
    const registeredAdapters: string[][] = []
    const registeredRoutes: string[] = []
    const cleanups: Array<() => void> = []

    const fullCtx: any = {
      ...ctx,
      llm: {
        registerAdapter(providers: string[]) {
          registeredAdapters.push(providers)
          return { replace: () => {} }
        },
      },
      agentDefaultModel: { saveSelection: () => {} },
      webServer: {
        host: '127.0.0.1',
        register(route: { kind: string; path: string }) {
          registeredRoutes.push(`${route.kind}:${route.path}`)
          return () => {}
        },
      },
      effect(fn: () => () => void) {
        cleanups.push(fn())
        return () => {}
      },
      inject(keys: string[], callback: (scoped: typeof fullCtx) => void) {
        assert.deepEqual(keys, ['webServer', 'connection', 'connection.authentication'])
        callback(fullCtx)
      },
    }
    fullCtx.get = (service: string) => {
      if (service === 'webServer') return fullCtx.webServer
      if (service === 'connection') return { admit: () => ({ rejection: 401 }) }
      return ctx.get(service)
    }

    await hostMod.apply(fullCtx, { binaryPath: 'mock-agy', subagentProviderEnabled: true, subagentModels: ['gemini-3-pro'] })
    assert.deepEqual(registeredAdapters, [['antigravity']])
    assert.equal(ctx.subagents.providers.has('antigravity'), false, 'native DSH spawn owns subagent lifecycle')
    assert.equal(ctx.get('tools').get('subagent_antigravity'), undefined, 'legacy config cannot expose a second delegation tool')
    assert.ok(registeredRoutes.includes('exact:/plugins/antigravity/prompt-preview'))
    assert.ok(registeredRoutes.includes('exact:/plugins/antigravity/mcp-tools'))
    assert.ok(registeredRoutes.includes('exact:/plugins/antigravity/mcp-selection'))

    for (const cleanup of cleanups) cleanup()
  })
})
