import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { describe, it } from 'node:test'
import { DEFAULT_CONFIG, snapshotConfig } from '../src/host/config.ts'
import { McpGatewayRegistry } from '../src/host/mcp-gateway.ts'
import { sanitizeSessionOverride } from '../src/host/permission.ts'
import { registerPluginHttpRoutes } from '../src/host/settings-http.ts'
import type { PermissionStatus, SessionPermissionOverride } from '../src/shared/types.ts'

const ROOT = '/plugins/antigravity'
const AGY_SESSION = 'agy-perm-session'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

interface Harness {
  call(path: string, opts?: { body?: unknown; rawBody?: string; contentType?: string | null; cookie?: string | null }): Promise<Response>
  overrides: Map<string, SessionPermissionOverride>
  services: Map<string, unknown>
  handlers: Map<string, Handler>
  dispose(): Promise<void>
}

const PERMISSION_DSH = { available: true, preset: 'workspace-write', sandbox: 'workspace-write', approval: 'ask' } as const

async function createHarness(t: { after(fn: () => void | Promise<void>): void }): Promise<Harness> {
  const handlers = new Map<string, Handler>()
  const services = new Map<string, unknown>()
  const overrides = new Map<string, SessionPermissionOverride>()

  const adapter = {
    catalogStatus: () => ({
      status: 'ready',
      models: [
        { id: 'gemini-3-pro', name: 'Gemini 3 Pro' },
        { id: 'gemini-3-flash', name: 'Gemini 3 Flash' },
      ],
    }),
    getPermissionStatus(sessionId: string): PermissionStatus {
      const override = overrides.get(sessionId) ?? null
      return {
        sessionId,
        dsh: { ...PERMISSION_DSH },
        effective: {
          source: override ? 'manual' : 'dsh',
          sandbox: true,
          autoApproveTools: false,
          approval: override?.approval ?? 'dsh',
          mode: 'default',
          reasons: ['dsh:workspace-write', ...(override ? ['session-override'] : [])],
        },
        live: null,
        override,
        stale: false,
        running: false,
      }
    },
    // Mirrors AntigravityAdapter#setSessionPermissionOverride: validate first,
    // then store/replace/clear. An invalid value must not touch the stored override.
    setSessionPermissionOverride(sessionId: string, value: unknown) {
      const override = sanitizeSessionOverride(value)
      if (override) overrides.set(sessionId, override)
      else overrides.delete(sessionId)
      return override
    },
  }

  const webServer = {
    register(route: { path: string; handler: Handler }) {
      assert.equal(handlers.has(route.path), false, `duplicate route ${route.path}`)
      handlers.set(route.path, route.handler)
      return () => handlers.delete(route.path)
    },
  }
  const connection = {
    admit(req: IncomingMessage) {
      const cookie = req.headers.cookie
      if (!cookie) return { rejection: 401 as const }
      return { peer: { principal: { kind: cookie === 'test=owner' ? 'owner' : 'guest' } } }
    },
  }
  const agents = {
    get(id: string) {
      return id === AGY_SESSION
        ? { id, session: { id }, model: { current: () => ({ provider: 'antigravity' }) } }
        : undefined
    },
    turnBoundaryOf() {
      return { openTurnStartSeq: null, lastTurn: 0 }
    },
  }

  const ctx = {
    agents,
    get(name: string) {
      if (name === 'webServer') return webServer
      if (name === 'connection') return connection
      return services.get(name)
    },
  }

  const dispose = registerPluginHttpRoutes({
    ctx: ctx as never,
    config: snapshotConfig({ ...DEFAULT_CONFIG }),
    gatewayRegistry: new McpGatewayRegistry(),
    adapter: adapter as never,
    onCatalogRefreshed: () => {},
  })

  const server = createServer((req, res) => {
    const handler = handlers.get(new URL(req.url ?? '/', 'http://dsh.invalid').pathname)
    if (handler) void handler(req, res)
    else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    dispose()
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')

  const call: Harness['call'] = async (path, opts = {}) => {
    const hasBody = opts.body !== undefined || opts.rawBody !== undefined
    const headers: Record<string, string> = {}
    if (opts.cookie !== null) headers.cookie = opts.cookie ?? 'test=owner'
    if (hasBody) {
      const contentType = opts.contentType === undefined ? 'application/json' : opts.contentType
      if (contentType !== null) headers['content-type'] = contentType
    }
    return fetch(`http://127.0.0.1:${address.port}${ROOT}${path}`, {
      method: hasBody ? 'POST' : 'GET',
      headers,
      body: hasBody ? (opts.rawBody ?? JSON.stringify(opts.body)) : undefined,
    })
  }

  return {
    call,
    overrides,
    services,
    handlers,
    async dispose() {
      dispose()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

async function json(response: Response): Promise<any> {
  return await response.json()
}

describe('host settings HTTP: GET/POST /permission', () => {
  it('rejects unauthenticated and non-owner callers', async t => {
    const harness = await createHarness(t)
    assert.equal((await harness.call(`/permission?sessionId=${AGY_SESSION}`, { cookie: null })).status, 401)
    assert.deepEqual(await json(await harness.call(`/permission?sessionId=${AGY_SESSION}`, { cookie: 'test=guest' })), {
      error: 'OWNER_REQUIRED',
    })
    assert.deepEqual(await json(await harness.call('/permission', { body: { sessionId: AGY_SESSION, override: null }, cookie: null })), {
      error: 'AUTH_REQUIRED',
    })
    assert.equal((await harness.call(`/permission?sessionId=${AGY_SESSION}`)).status, 200)
  })

  it('reports the DSH snapshot, the resolved plan and the stored override', async t => {
    const harness = await createHarness(t)
    const response = await harness.call(`/permission?sessionId=${AGY_SESSION}`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await json(response), {
      sessionId: AGY_SESSION,
      dsh: { ...PERMISSION_DSH },
      effective: {
        source: 'dsh',
        sandbox: true,
        autoApproveTools: false,
        approval: 'dsh',
        mode: 'default',
        reasons: ['dsh:workspace-write'],
      },
      live: null,
      override: null,
      stale: false,
      running: false,
    })
  })

  it('validates the session id and the AGY session ownership of a POST', async t => {
    const harness = await createHarness(t)
    assert.deepEqual(await json(await harness.call('/permission?sessionId=')), { error: 'INVALID_SESSION_ID' })
    assert.equal((await harness.call(`/permission?sessionId=${encodeURIComponent(' padded ')}`)).status, 400)
    assert.deepEqual(await json(await harness.call('/permission', { body: { sessionId: 'not-an-agy-session', override: null } })), {
      error: 'AGY_SESSION_UNAVAILABLE',
    })
    assert.equal((await harness.call('/permission', { body: { sessionId: 'not-an-agy-session', override: null } })).status, 404)
  })

  it('stores, replaces, reads back and clears an override', async t => {
    const harness = await createHarness(t)
    const first = await json(await harness.call('/permission', {
      body: { sessionId: AGY_SESSION, override: { sandbox: false, approval: 'allow', mode: 'plan' } },
    }))
    assert.deepEqual(first.override, { sandbox: false, approval: 'allow', mode: 'plan' })
    assert.equal(first.effective.source, 'manual')
    assert.equal(first.effective.approval, 'allow')
    assert.ok(first.effective.reasons.includes('session-override'))
    assert.deepEqual(harness.overrides.get(AGY_SESSION), { sandbox: false, approval: 'allow', mode: 'plan' })

    assert.deepEqual(
      (await json(await harness.call('/permission', { body: { sessionId: AGY_SESSION, override: { approval: 'deny' } } }))).override,
      { approval: 'deny' },
      'a new POST replaces the whole override (leaves are not merged)',
    )
    assert.deepEqual((await json(await harness.call(`/permission?sessionId=${AGY_SESSION}`))).override, { approval: 'deny' })

    const cleared = await json(await harness.call('/permission', { body: { sessionId: AGY_SESSION, override: null } }))
    assert.equal(cleared.override, null)
    assert.equal(cleared.effective.source, 'dsh')
    assert.equal(harness.overrides.has(AGY_SESSION), false)
    // An omitted override is the same as null (clears), never an implicit empty object.
    await harness.call('/permission', { body: { sessionId: AGY_SESSION, override: { sandbox: true } } })
    assert.deepEqual(
      (await json(await harness.call('/permission', { body: { sessionId: AGY_SESSION } }))).override,
      null,
    )
  })

  it('rejects an invalid override with 400 and keeps the previous override', async t => {
    const harness = await createHarness(t)
    await harness.call('/permission', { body: { sessionId: AGY_SESSION, override: { approval: 'deny' } } })
    for (const override of [
      { approval: 'always' },
      { sandbox: 'yes' },
      { mode: 'yolo' },
      { autoApproveTools: 1 },
      'allow',
      [1, 2],
    ]) {
      const response = await harness.call('/permission', { body: { sessionId: AGY_SESSION, override } })
      assert.equal(response.status, 400, `override ${JSON.stringify(override)} must be rejected`)
      assert.deepEqual(await json(response), { error: 'INVALID_PERMISSION_OVERRIDE' })
      assert.deepEqual(harness.overrides.get(AGY_SESSION), { approval: 'deny' }, 'a rejected override must not be applied')
    }
  })

  it('requires JSON bodies for a POST override', async t => {
    const harness = await createHarness(t)
    const noType = await harness.call('/permission', { rawBody: JSON.stringify({ sessionId: AGY_SESSION }), contentType: null })
    assert.equal(noType.status, 415)
    assert.deepEqual(await json(noType), { error: 'JSON_REQUIRED' })
    const malformed = await harness.call('/permission', { rawBody: '{not json', contentType: 'application/json' })
    assert.equal(malformed.status, 400)
    assert.deepEqual(await json(malformed), { error: 'INVALID_JSON' })
    await harness.dispose()
  })
})

describe('host settings HTTP: GET /models', () => {
  it('merges the AGY catalog with DSH providers, excluding Antigravity and failing providers', async t => {
    const harness = await createHarness(t)
    harness.services.set('llm', {
      listProviders: () => [
        { id: 'antigravity', name: 'Antigravity ACP' },
        { id: 'deepseek', name: 'DeepSeek' },
        { id: 'flaky', name: 'Flaky Provider' },
        { id: 'empty', name: 'Empty Provider' },
        { id: 'unnamed', name: '' },
      ],
      async listModels(provider: string) {
        if (provider === 'antigravity') return [{ id: 'must-not-leak', name: 'Must Not Leak' }]
        if (provider === 'flaky') throw new Error('provider directory is down')
        if (provider === 'empty') return []
        if (provider === 'deepseek') return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner' }]
        return [{ id: 'other-model' }]
      },
    })

    const response = await harness.call('/models')
    assert.equal(response.status, 200)
    assert.deepEqual(await json(response), {
      agy: [
        { id: 'gemini-3-pro', name: 'Gemini 3 Pro' },
        { id: 'gemini-3-flash', name: 'Gemini 3 Flash' },
      ],
      dsh: [
        {
          provider: 'deepseek',
          name: 'DeepSeek',
          models: [
            { id: 'deepseek-chat', name: 'DeepSeek Chat' },
            { id: 'deepseek-reasoner', name: 'deepseek-reasoner' },
          ],
        },
        {
          provider: 'unnamed',
          name: 'unnamed',
          models: [{ id: 'other-model', name: 'other-model' }],
        },
      ],
      stale: false,
      updatedAt: null,
    })
  })

  it('still serves the AGY catalog without an llm service and is GET-only', async t => {
    const harness = await createHarness(t)
    const withoutLlm = await json(await harness.call('/models'))
    assert.equal(withoutLlm.dsh.length, 0)
    assert.equal(withoutLlm.agy.length, 2)

    // A provider directory that throws as a whole is a server fault, not an empty list.
    harness.services.set('llm', {
      listProviders: () => {
        throw new Error('directory unavailable')
      },
    })
    assert.equal((await harness.call('/models')).status, 500)

    const wrongMethod = await harness.call('/models', { body: {} })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.get('allow'), 'GET')
    assert.deepEqual(await json(wrongMethod), { error: 'METHOD_NOT_ALLOWED' })
  })

  it('unmounts every route on dispose', async t => {
    const harness = await createHarness(t)
    assert.ok(harness.handlers.size > 0)
    await harness.dispose()
    assert.equal(harness.handlers.size, 0)
    assert.equal(harness.handlers.has(`${ROOT}/models`), false)
  })
})
