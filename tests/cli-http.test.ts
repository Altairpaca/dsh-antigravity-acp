import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { test } from 'node:test'
import { resolveConfig } from '../src/host/config.ts'
import { CliOperationError } from '../src/host/cli-errors.ts'
import { McpGatewayRegistry } from '../src/host/mcp-gateway.ts'
import { registerPluginHttpRoutes } from '../src/host/settings-http.ts'

const ROOT = '/plugins/antigravity'

const IDLE_INSTALL = {
  active: false, stage: 'idle', startedAt: null, finishedAt: null,
  fromVersion: null, toVersion: null, receivedBytes: 0, totalBytes: null,
  errorCode: null, targetPath: null,
}
const IDLE_LOGIN = {
  phase: 'idle', url: null, startedAt: null, finishedAt: null, account: null, errorCode: null, message: null,
}
const STATUS = {
  binary: { configured: 'agy', path: '/home/u/.local/bin/agy', available: true, version: '1.5.29', errorCode: null },
  release: { latestVersion: '1.5.30', updateAvailable: true, checkedAt: 1, errorCode: null },
  platform: { id: 'linux_amd64', installable: true, targetPath: '/home/u/.local/bin/agy' },
  auth: { available: true, signedIn: true, account: 'user@example.com', method: 'Google OAuth', checkedAt: 1, errorCode: null },
  install: IDLE_INSTALL,
  login: IDLE_LOGIN,
}

test('CLI lifecycle routes are owner-only and map expected failures to JSON error codes', async t => {
  const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()
  const calls: string[] = []
  const cli = {
    async status(options: { fresh?: boolean }) {
      calls.push(`status:${options.fresh === true}`)
      return STATUS
    },
    async startInstall() {
      calls.push('install')
      return { install: { ...IDLE_INSTALL, active: true, stage: 'checking' } }
    },
    async startLogin() {
      calls.push('login-start')
      return { login: { ...IDLE_LOGIN, phase: 'starting' }, auth: STATUS.auth }
    },
    async submitLoginCode(code: string) {
      calls.push(`login-code:${code}`)
      if (code === 'stale') throw new CliOperationError(409, 'LOGIN_NOT_WAITING_CODE')
      if (code === 'boom') throw new Error('unexpected')
      return { login: { ...IDLE_LOGIN, phase: 'submitting' }, auth: STATUS.auth }
    },
    async cancelLogin() {
      calls.push('login-cancel')
      return { login: { ...IDLE_LOGIN, phase: 'cancelled' }, auth: STATUS.auth }
    },
  }
  const ctx = {
    agents: { get: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }) },
    get(service: string) {
      if (service === 'webServer') {
        return {
          host: '127.0.0.1',
          register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
            assert.equal(handlers.has(route.path), false)
            handlers.set(route.path, route.handler)
            return () => handlers.delete(route.path)
          },
        }
      }
      if (service === 'connection') {
        return {
          admit(req: IncomingMessage) {
            if (!req.headers.cookie) return { rejection: 401 }
            return { peer: { principal: { kind: req.headers.cookie === 'test=owner' ? 'owner' : 'guest' } } }
          },
        }
      }
      return undefined
    },
  }
  const dispose = registerPluginHttpRoutes({
    ctx: ctx as never,
    config: resolveConfig({}),
    gatewayRegistry: new McpGatewayRegistry(),
    adapter: {} as never,
    cli: cli as never,
    onCatalogRefreshed: () => undefined,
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
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const call = (path: string, options: { body?: object; cookie?: string; contentType?: boolean } = {}) => fetch(
    `http://127.0.0.1:${address.port}${ROOT}${path}`,
    {
      method: options.body !== undefined ? 'POST' : 'GET',
      headers: {
        ...(options.cookie === '' ? {} : { cookie: options.cookie ?? 'test=owner' }),
        ...(options.body !== undefined && options.contentType !== false ? { 'content-type': 'application/json' } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    },
  )

  assert.equal((await call('/cli-status', { cookie: '' })).status, 401)
  const status = await call('/cli-status')
  assert.equal(status.status, 200)
  assert.equal(status.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await status.json(), STATUS)

  await call('/cli-status?fresh=1')
  assert.ok(calls.includes('status:true'))

  assert.equal((await call('/cli-install', { body: {} })).status, 200)
  assert.ok(calls.includes('install'))
  assert.equal((await call('/cli-install', { body: {}, contentType: false })).status, 415)

  assert.equal((await call('/cli-login-start', { body: {} })).status, 200)
  const missing = await call('/cli-login-code', { body: {} })
  assert.equal(missing.status, 400)
  assert.deepEqual(await missing.json(), { error: 'LOGIN_CODE_INVALID' })

  const stale = await call('/cli-login-code', { body: { code: 'stale' } })
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { error: 'LOGIN_NOT_WAITING_CODE' })

  const unexpected = await call('/cli-login-code', { body: { code: 'boom' } })
  assert.equal(unexpected.status, 500)
  assert.deepEqual(await unexpected.json(), { error: 'AGY_SETTINGS_REQUEST_FAILED' })

  assert.equal((await call('/cli-login-cancel', { body: {} })).status, 200)
  assert.ok(calls.includes('login-cancel'))
})
