import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { test } from 'node:test'
import { resolveConfig } from '../src/host/config.ts'
import { McpGatewayRegistry } from '../src/host/mcp-gateway.ts'
import { registerPluginHttpRoutes } from '../src/host/settings-http.ts'

const ROOT = '/plugins/antigravity'

test('settings routes require an admitted owner, verify real AGY drafts, and preserve profile restrictions', async t => {
  const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()
  const config = resolveConfig({ enableMcpGateway: true, mcpGatewayAllowWrite: false, enablePromptAppend: false })
  const gatewayRegistry = new McpGatewayRegistry()
  let choice = 'antigravity'
  let blank = true
  let requestedMode: string | null = null
  let refreshes = 0
  let notifications = 0
  const ctx = {
    agents: {
      get(id: string) { return id === 'draft' ? { id, session: {}, model: { current: () => ({ provider: choice }) } } : undefined },
      turnBoundaryOf() { return { openTurnStartSeq: null, lastTurn: blank ? 0 : 1 } },
    },
    get(service: string) {
      if (service === 'webServer') return { host: '127.0.0.1', register(route: {path: string; handler: typeof handlers extends Map<string, infer H> ? H : never}) {
        assert.equal(handlers.has(route.path), false)
        handlers.set(route.path, route.handler)
        return () => handlers.delete(route.path)
      } }
      if (service === 'connection') return { admit(req: IncomingMessage) {
        const owner = req.headers.cookie === 'test=owner'
        if (!req.headers.cookie) return { rejection: 401 }
        return { peer: { principal: { kind: owner ? 'owner' : 'guest' } } }
      } }
      if (service === 'tools') return { definitions: () => [{ name: 'memory_search' }, { name: 'memory_save' }] }
    },
  }
  const dispose = registerPluginHttpRoutes({
    ctx: ctx as never, config, gatewayRegistry,
    adapter: {
      catalogStatus: () => ({ status: refreshes ? 'ready' : 'idle' }),
      refreshCatalog: async () => { refreshes++; return { status: 'ready' } },
      getSessionModeStatus: async () => ({ requestedMode, appliedMode: null }),
      getActiveSession: () => undefined,
      setSessionMode: async (_id, mode) => { requestedMode = mode },
      listAcpSessions: async () => [],
      forkAcpSession: async () => ({ sessionId: 'forked' }),
    } as never,
    onCatalogRefreshed: () => { notifications++ },
  })
  const server = createServer((req, res) => {
    const handler = handlers.get(new URL(req.url ?? '/', 'http://dsh.invalid').pathname)
    if (handler) void handler(req, res)
    else { res.writeHead(404); res.end() }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    dispose()
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const call = (path: string, opts: { body?: object; cookie?: string; authorized?: boolean } = {}) => fetch(`http://127.0.0.1:${addr.port}${ROOT}${path}`, {
    method: opts.body !== undefined ? 'POST' : 'GET',
    headers: {
      ...(opts.authorized === false ? {} : { cookie: opts.cookie ?? 'test=owner' }),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })

  assert.equal((await call('/catalog-status', { authorized: false })).status, 401)
  assert.equal((await call('/catalog-refresh', { cookie: 'test=guest', body: {} })).status, 403)
  assert.equal((await call('/catalog-refresh')).status, 405)
  assert.deepEqual(await (await call('/catalog-refresh', { body: {} })).json(), { status: 'ready' })
  assert.equal(refreshes, 1)
  assert.equal(notifications, 1)
  assert.equal((await call('/catalog-status')).headers.get('cache-control'), 'no-store')

  const mode = '/mode?sessionId=draft'
  assert.deepEqual(await (await call(mode)).json(), {
    sessionId: 'draft', state: 'draft', canSetMode: true, requestedMode: null, appliedMode: null,
  })
  assert.equal((await call('/mode', { body: { sessionId: 'foreign', mode: 'plan' } })).status, 404)
  assert.equal((await call('/mode', { body: { sessionId: 'draft', mode: 'ignored' } })).status, 400)
  const draft = { sessionId: 'draft', mode: 'plan' }
  assert.deepEqual(await (await call('/mode', { body: draft })).json(), {
    ok: true, sessionId: 'draft', state: 'draft', canSetMode: true, requestedMode: 'plan', appliedMode: null,
  })
  assert.equal((await (await call(mode)).json()).requestedMode, 'plan')
  blank = false
  assert.equal((await call('/mode', { body: draft })).status, 409)
  blank = true
  choice = 'other'
  assert.equal((await call(mode)).status, 404)
  choice = 'antigravity'

  const settings = { sessionId: 'draft', enabledTools: ['memory_search'], allowWriteTools: false }
  assert.equal((await call('/mcp-selection', { body: { ...settings, allowWriteTools: true } })).status, 403)
  assert.equal((await call('/mcp-selection', { body: { ...settings, enabledTools: ['memory_save'] } })).status, 400)
  assert.deepEqual(await (await call('/mcp-selection', { body: { ...settings, enabledPlugins: ['different-plugin'] } })).json(), {
    ok: true,
    selection: {
      enabledTools: ['memory_search'],
      allowWriteTools: false,
      enabledPlugins: [
        'dsh-memory',
        'dsh-tool-cordis',
        'dsh-plugin-market',
        'dsh-plugin-manager',
        'dsh-tool-skill',
      ],
    },
  })
  const view = await (await call('/mcp-tools?sessionId=draft')).json()
  assert.equal(view.sessionId, 'draft')
  assert.equal(view.canEdit, true)
  assert.equal(view.canWrite, false)
  assert.equal((await call('/prompt-preview?sessionId=foreign')).status, 404)
  assert.deepEqual(await (await call('/prompt-preview?sessionId=draft')).json(), {
    presetId: null, appendText: '', totalChars: 0, sections: [],
  })
  dispose()
  assert.equal(handlers.size, 0)
  assert.equal((await call('/catalog-status')).status, 404)
})

test('a previously saved MCP selection cannot outlive the active profile write and plugin policy', () => {
  const gateway = new McpGatewayRegistry()
  gateway.setSelection('draft', {
    enabledTools: ['memory_save', 'finance_status'],
    enabledPlugins: ['dsh-memory', 'dsh-finance-tools'],
    allowWriteTools: true,
  })
  const snapshot = gateway.listAvailableTools({
    sessionId: 'draft', allowedPlugins: ['dsh-memory'], allowWriteTools: false,
    toolsService: { definitions: () => [{ name: 'memory_save' }, { name: 'finance_status' }] },
  })
  assert.deepEqual(snapshot.selection, { enabledTools: [], enabledPlugins: ['dsh-memory'], allowWriteTools: false })
  assert.equal(snapshot.tools.some(tool => tool.name === 'finance_status'), false)
})
