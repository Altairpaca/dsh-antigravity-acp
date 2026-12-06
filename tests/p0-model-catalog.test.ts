import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SubprocessRuntimeLike } from '../src/host/acp-process.ts'
import { AntigravityAdapter, type AdapterOptions } from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { snapshotConfig, type AntigravityConfig } from '../src/host/config.ts'
import { AntigravityError } from '../src/host/errors.ts'
import { ModelCatalog, readCatalog } from '../src/host/model-catalog.ts'
import { reasoningMetadata } from '../src/host/model-utils.ts'
import { NativeAcpSession } from '../src/host/native-session.ts'
import { createFakeContext } from './helpers/fake-dsh.ts'

const AGY = 'antigravity'
const defaultId = 'gemini-4-neon'
const exactId = 'route/V2@Preview'
const initialize = {
  protocolVersion: 1,
  agentInfo: { name: 'mock-agy', version: '1.5.25' },
  agentCapabilities: { promptCapabilities: { image: true } },
}

function optionsFor(model = defaultId, effort = 'high') {
  return [
    { id: 'model', type: 'select', category: 'model', currentValue: model, options: [
      { group: 'Fast', options: [{ value: exactId, name: '   ' }, { value: ' ' }, { value: '\u0000invalid' }] },
      { group: 'Pro', options: [{ value: defaultId, name: '\n Gemini 4 Neon ' }, { value: exactId }] },
      { value: 'simple', name: 'Simple' },
    ] },
    ...(model === 'simple' ? [] : [{ id: 'thinking', type: 'select', category: 'thought_level', currentValue: effort,
      options: model === defaultId
        ? [{ group: 'Quality', options: [{ value: 'high', name: '   ' }, { value: 'low', name: ' Low ' }] },
          { value: 'high', name: 'High' }, { value: '' }, { value: ' low' }, { value: 'bad\nvalue' }]
        : [{ value: 'max@preview', name: 'Max' }],
    }]),
  ]
}

type Request = { id: string | number; method: string; params: Record<string, unknown> }
type MockHandler = (request: Request, respond: (result: unknown) => void, fail: (code: number) => void) => void

/** Synthetic ACP over real SDK NDJSON streams; no process invocation, network, config files, or account access. */
function wireRuntime(handler: MockHandler) {
  const calls: Request[] = []
  const runtime: SubprocessRuntimeLike & { starts: number; exits: number; calls: Request[] } = {
    starts: 0,
    exits: 0,
    calls,
    async resolveExecutable() { return process.execPath },
    spawn() {
      runtime.starts++
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const lines = createInterface({ input: stdin })
      const completion = Promise.withResolvers<void>()
      let closed = false
      const finish = () => {
        if (closed) return
        closed = true
        runtime.exits++
        lines.close()
        stdout.end()
        completion.resolve()
      }
      lines.on('close', finish)
      lines.on('line', line => {
        const request: Request = JSON.parse(line)
        calls.push(request)
        const emit = (data: object) => {
          if (!closed) stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...data }) + '\n')
        }
        if (request.method === 'initialize') emit({ result: initialize })
        else handler(request, result => emit({ result }), code => emit({ error: { code, message: 'untrusted /private raw failure' } }))
      })
      return { stdin, stdout, done: completion.promise, terminate: finish, async waitForExit() {
        await completion.promise
        return true
      } }
    },
  }
  return runtime
}

function makeAdapter(runtime: SubprocessRuntimeLike, config: Partial<AntigravityConfig> = {}, options: AdapterOptions = {}) {
  const backing = snapshotConfig({ binaryPath: 'mock-agy', ...config })
  const adapter = new AntigravityAdapter(backing, createFakeContext({ runtime }), new MemoryBindingStore(), options)
  return { adapter, backing }
}

function harnessRuntime(adapter: LlmAdapter): LlmRuntime {
  const llm = new LlmRuntime(new Context())
  llm.registerAdapter([AGY], adapter)
  class OtherAdapter extends LlmAdapter {
    async listModels() { return [{ provider: 'other', id: 'unrelated', name: 'Unrelated' }] }
    async resolveModel(provider: string, id: string) { return { provider, id, name: id } }
    async *stream() { throw new Error('Model discovery and AGY refusals may not call another provider.') }
  }
  llm.registerAdapter(['other'], new OtherAdapter())
  return llm
}

// Prefer the installed Web controller's real buildModelCatalog path. External CI can use
// the same per-provider isolation loop with the real (declared) DSH LlmRuntime validator.
async function browserCatalog(llm: LlmRuntime) {
  const req = createRequire(process.env.DSH_INSTALL_DIR ? `${process.env.DSH_INSTALL_DIR}/package.json` : import.meta.url)
  let entry: string | undefined
  try { entry = req.resolve('@deepseek-ai/dsh-api-session-controller') } catch { /* optional installed DSH Web runtime */ }
  if (entry) {
    const { SessionController } = await import(pathToFileURL(entry).href)
    return SessionController.prototype.modelCatalog.call({ ctx: {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'other', model: 'unrelated' }) },
    } })
  }
  const groups = []
  const failures = []
  for (const provider of llm.listProviders()) {
    try {
      const models = await llm.listModels(provider.id)
      const resolved = await Promise.all(models.map(model => llm.resolveModelInfo(provider.id, model.id)))
      if (resolved.length) groups.push({ id: provider.id, models: resolved })
    } catch (error) {
      failures.push({ id: provider.id, message: String(error) })
    }
  }
  return { groups, failures }
}

const errorCode = (code: string) => (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code

async function stream(adapter: LlmAdapter, model: string, effort?: string, provider = AGY) {
  const options: GenerateOptions = {
    provider, model,
    ...(effort !== undefined ? { reasoningEffort: ReasoningEffortId(effort) } : {}),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic only' }] }],
  }
  for await (const _ of adapter.stream(options)) { /* exhaust */ }
}

function deferred() { return Promise.withResolvers<void>() }

function catalogFixture() {
  return readCatalog({ configOptions: optionsFor(), supportsImage: true, contextWindow: 128_000, version: '1.5.25' })
}

test('sanitize malformed leaf entries; no synthetic default effort', () => {
  const metadata = reasoningMetadata({ id: 'thinking', currentValue: 'missing', options: JSON.parse(JSON.stringify([
    null, { group: 'A', options: [null, 5, { value: 'X/Y@Z', name: {} }, { value: ' X/Y@Z' }, { value: 'bad\n' }] },
    { value: 'X/Y@Z', name: '  ' }, { value: 'low', name: ' Low ', description: 5 },
  ])) })
  assert.deepEqual(metadata, { efforts: [{ id: 'X/Y@Z', name: 'X/Y@Z' }, { id: 'low', name: 'Low' }] })
  assert.equal(reasoningMetadata({ id: 'thinking', currentValue: 'high', options: [{ value: ' ' }] }), undefined)
  const contradictory = readCatalog({ configOptions: optionsFor('not-listed'), supportsImage: false, contextWindow: 5.5, version: '/private/path' })
  assert.equal(contradictory.defaultModel, undefined)
  assert.ok(contradictory.models.every(model => model.reasoning === undefined))
  assert.equal(contradictory.cliVersion, null)
  assert.ok(Number.isSafeInteger(contradictory.contextWindow))
})

test('real DSH model validation and Web aggregation keep AGY and unrelated model groups', async t => {
  let effort = 'high'
  const runtime = wireRuntime(({ method }, respond) => {
    if (method === 'session/new') respond({ sessionId: 'mock', configOptions: optionsFor(defaultId, effort) })
  })
  const { adapter } = makeAdapter(runtime)
  t.after(() => adapter.dispose())
  const llm = harnessRuntime(adapter)
  const catalog = await browserCatalog(llm)
  assert.deepEqual(catalog.failures, [])
  assert.deepEqual(catalog.groups.map(group => group.id), [AGY, 'other'])
  const models = catalog.groups[0].models
  assert.deepEqual(models.map(model => model.id), [exactId, defaultId, 'simple'])
  assert.equal(models[0].name, exactId)
  assert.equal(models[0].reasoning, undefined)
  assert.equal(models[2].reasoning, undefined)
  assert.deepEqual(models[1].reasoning, { efforts: [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }], defaultEffort: 'high' })
  assert.equal(runtime.starts, 1, 'catalog readers share one ACP discovery')
  const status = adapter.catalogStatus()
  assert.deepEqual(status.defaultModel, { id: defaultId, name: 'Gemini 4 Neon' })
  assert.equal(status.cliVersion, '1.5.25')
  assert.equal(status.source, 'acp')
  await assert.rejects(() => adapter.resolveModel(AGY, 'missing'), errorCode('ACP_MODEL_UNAVAILABLE'))
  await assert.rejects(() => llm.resolveCallConfig({ provider: AGY, model: exactId, reasoningEffort: ReasoningEffortId('high') }), /reasoning/i)
  assert.deepEqual(await llm.resolveCallConfig({ provider: AGY, model: exactId }), { provider: AGY, model: exactId })
  assert.equal(runtime.calls.filter(r => r.method === 'session/prompt').length, 0)
  effort = 'not-a-member'
  await adapter.refreshCatalog()
  const refreshed = await browserCatalog(llm)
  assert.deepEqual(refreshed.failures, [])
  assert.deepEqual(refreshed.groups[0].models[1].reasoning, {
    efforts: [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }],
  })
})

test('cold start displays only an explicit ACP current model when no alternatives are advertised', async t => {
  const runtime = wireRuntime(({ method }, respond) => {
    if (method === 'session/new') respond({ sessionId: 'mock', configOptions: [{ id: 'model', category: 'model', currentValue: exactId }] })
    if (method === 'session/prompt') respond({ stopReason: 'end_turn' })
  })
  const { adapter } = makeAdapter(runtime)
  t.after(() => adapter.dispose())
  assert.deepEqual(adapter.catalogStatus().models, [])
  assert.deepEqual((await adapter.refreshCatalog()).defaultModel, { id: exactId, name: exactId })
  await stream(adapter, exactId)
  assert.equal(runtime.calls.filter(r => r.method === 'session/set_config_option').length, 0)
  assert.equal(runtime.calls.filter(r => r.method === 'session/prompt').length, 1)
})

test('a conflicting ACP current ID or lack of any model does not invent a model or apply reasoning to others', async t => {
  let advertised = optionsFor('not-listed')
  const runtime = wireRuntime(({ method }, respond) => {
    if (method === 'session/new') respond({ sessionId: 'mock', configOptions: advertised })
  })
  const { adapter } = makeAdapter(runtime)
  t.after(() => adapter.dispose())
  const status = await adapter.refreshCatalog()
  assert.equal(status.status, 'ready')
  assert.equal(status.defaultModel, null)
  assert.deepEqual(status.models.map(model => model.id), [exactId, defaultId, 'simple'])
  const catalog = await browserCatalog(harnessRuntime(adapter))
  assert.ok(catalog.groups[0].models.every(model => model.reasoning === undefined))
  await assert.rejects(() => stream(adapter, 'not-listed'), errorCode('ACP_MODEL_UNAVAILABLE'))
  assert.equal(runtime.calls.filter(r => r.method === 'session/prompt').length, 0)
  advertised = []
  const empty = await adapter.refreshCatalog()
  assert.equal(empty.status, 'unavailable')
  assert.equal(empty.errorCode, 'ACP_MODEL_UNAVAILABLE')
  assert.deepEqual(empty.models, [])
})

test('force refresh is single-flight, times out, and redacts history without identity proof', async t => {
  let failure: 'timeout' | 'auth' | 'permission' | undefined
  const runtime = wireRuntime(({ method }, respond, fail) => {
    if (method !== 'session/new') return
    if (failure === 'auth') fail(-32000)
    else if (failure === 'permission') fail(403)
    else if (!failure) respond({ sessionId: 'mock', configOptions: optionsFor() })
  })
  const { adapter } = makeAdapter(runtime, { requestTimeoutMs: 80 })
  t.after(() => adapter.dispose())
  assert.equal((await adapter.refreshCatalog()).status, 'ready')
  failure = 'timeout'
  const one = adapter.refreshCatalog()
  const two = adapter.refreshCatalog()
  assert.equal(adapter.catalogStatus().status, 'refreshing')
  assert.deepEqual(adapter.catalogStatus().models, [])
  const status = await one
  assert.deepEqual(await two, status)
  assert.equal(runtime.starts, 2)
  assert.equal(status.errorCode, 'ACP_TIMEOUT')
  assert.equal(status.status, 'unavailable')
  assert.equal(status.source, 'snapshot')
  assert.equal(typeof status.updatedAt, 'number')
  assert.deepEqual(status.models, [])
  assert.equal(status.defaultModel, null)
  const catalog = await browserCatalog(harnessRuntime(adapter))
  assert.deepEqual(catalog.groups.map(group => group.id), ['other'])
  assert.deepEqual(catalog.failures.map(failure => failure.id), [AGY])
  assert.ok(!JSON.stringify(catalog.failures).includes('/private'))
  assert.equal(runtime.starts, 2, 'ordinary reader respects the failure cooldown')
  failure = 'auth'
  const auth = await adapter.refreshCatalog()
  assert.equal(auth.errorCode, 'ACP_AUTH_REQUIRED')
  assert.equal(auth.updatedAt, null, 'auth failure forgets the snapshot')
  failure = undefined
  assert.equal((await adapter.refreshCatalog()).status, 'ready')
  failure = 'permission'
  const denied = await adapter.refreshCatalog()
  assert.equal(denied.errorCode, 'ACP_PERMISSION_DENIED')
  assert.equal(denied.updatedAt, null, 'permission failure forgets the snapshot')
  assert.deepEqual(denied.models, [])
  assert.equal(runtime.starts, 5, 'each forced retry launched a fresh discovery')
  assert.equal(runtime.exits, 5, 'a deadline cancels and closes the stuck ACP process')
})

test('stale fallback is TTL-bounded and only within independently verified identity', async () => {
  let now = 1000
  const catalog = new ModelCatalog(() => now)
  await catalog.discover({ force: false, timeoutMs: 100, probe: async (_, scope) => {
    scope('verified-first')
    return catalogFixture()
  } })
  const temporary = (identity: string) => catalog.discover({ force: true, timeoutMs: 100, probe: async (_, scope) => {
    scope(identity)
    throw new AntigravityError('ACP_TIMEOUT', 'secret raw path')
  } })
  now += 1000
  await temporary('verified-first')
  assert.equal(catalog.status().status, 'stale')
  assert.deepEqual(catalog.status().defaultModel, { id: defaultId, name: 'Gemini 4 Neon' })
  assert.equal(catalog.status().updatedAt, 1000)
  now += 120_000
  assert.equal(catalog.status().status, 'unavailable')
  assert.deepEqual(catalog.status().models, [])
  await catalog.discover({ force: true, timeoutMs: 100, probe: async (_, scope) => {
    scope('verified-first')
    return catalogFixture()
  } })
  await temporary('verified-second')
  assert.equal(catalog.status().source, null)
  assert.throws(() => catalog.current(), errorCode('ACP_TIMEOUT'))
})

test('reset during executable resolution cannot launch a stale probe or overwrite new results', async t => {
  const runtime = wireRuntime(({ method }, respond) => {
    if (method === 'session/new') respond({ sessionId: 'mock', configOptions: optionsFor() })
  })
  const first = deferred()
  const entered = deferred()
  let calls = 0
  runtime.resolveExecutable = async () => {
    if (calls++ === 0) {
      entered.resolve()
      await first.promise
    }
    return process.execPath
  }
  const { adapter, backing } = makeAdapter(runtime)
  t.after(() => adapter.dispose())
  const old = adapter.listModels(AGY)
  const superseded = assert.rejects(old, errorCode('ACP_CONFIG_CHANGED'))
  await entered.promise
  backing.discoveryWorkspace = '/tmp'
  assert.equal((await adapter.refreshCatalog()).status, 'ready')
  first.resolve()
  await superseded
  assert.equal(runtime.starts, 1)
  assert.equal(adapter.catalogStatus().status, 'ready')
})

test('selection uses exact identity, validates post-switch efforts and requires ACP confirmation', async t => {
  let model = defaultId
  let effort = 'high'
  let rejectModelAck = true
  let rejectEffortAck = false
  const sent: { model: string; effort: string }[] = []
  const runtime = wireRuntime(({ method, params }, respond) => {
    if (method === 'session/new') {
      model = defaultId
      effort = 'high'
      respond({ sessionId: 'mock', configOptions: optionsFor(model, effort) })
    } else if (method === 'session/set_config_option') {
      if (params.configId === 'model' && !rejectModelAck) {
        model = String(params.value)
        effort = 'native-default'
      } else if (params.configId === 'thinking' && !rejectEffortAck) {
        effort = String(params.value)
      }
      respond({ configOptions: optionsFor(model, effort) })
    } else if (method === 'session/prompt') {
      sent.push({ model, effort })
      respond({ stopReason: 'end_turn' })
    }
  })
  const { adapter } = makeAdapter(runtime)
  t.after(() => adapter.dispose())
  await assert.rejects(() => stream(adapter, defaultId, undefined, 'other'), errorCode('ACP_MODEL_UNAVAILABLE'))
  await assert.rejects(() => stream(adapter, 'missing'), errorCode('ACP_MODEL_UNAVAILABLE'))
  await assert.rejects(() => stream(adapter, exactId), errorCode('ACP_MODEL_UNAVAILABLE'))
  rejectModelAck = false
  await assert.rejects(() => stream(adapter, exactId, 'high'), errorCode('ACP_EFFORT_UNAVAILABLE'))
  rejectEffortAck = true
  await assert.rejects(() => stream(adapter, exactId, 'max@preview'), errorCode('ACP_EFFORT_UNAVAILABLE'))
  await assert.rejects(() => stream(adapter, 'simple', 'high'), errorCode('ACP_EFFORT_UNAVAILABLE'))
  assert.deepEqual(sent, [])
  rejectEffortAck = false
  await stream(adapter, exactId, 'max@preview')
  await stream(adapter, exactId)
  assert.deepEqual(sent, [{ model: exactId, effort: 'max@preview' }, { model: exactId, effort: 'native-default' }])
  const prepared = await adapter.prepareCall(AGY, defaultId)
  assert.throws(() => prepared.stream({ provider: AGY, model: exactId, messages: [] }), errorCode('ACP_MODEL_UNAVAILABLE'))
  assert.equal(runtime.calls.filter(r => r.method === 'session/prompt').length, 2)
})


test('an active ACP permission failure invalidates even a healthy catalog', async t => {
  let denied = false
  const runtime = wireRuntime(({ method }, respond, fail) => {
    if (method !== 'session/new') return
    if (denied) fail(403)
    else respond({ sessionId: 'mock', configOptions: optionsFor() })
  })
  const { adapter } = makeAdapter(runtime)
  t.after(() => adapter.dispose())
  assert.equal((await adapter.refreshCatalog()).status, 'ready')
  denied = true
  await assert.rejects(() => stream(adapter, defaultId), errorCode('ACP_PERMISSION_DENIED'))
  const status = adapter.catalogStatus()
  assert.equal(status.status, 'unavailable')
  assert.equal(status.errorCode, 'ACP_PERMISSION_DENIED')
  assert.equal(status.updatedAt, null)
  assert.deepEqual(status.models, [])
  assert.equal(runtime.calls.filter(r => r.method === 'session/prompt').length, 0)
})

test('resume without returned ID uses the requested session; unconfirmed modes stay unconfirmed', async t => {
  let denyMode = false
  let wrongSession = false
  const runtime = wireRuntime(({ method }, respond, fail) => {
    if (method === 'session/resume') respond({
      ...(wrongSession ? { sessionId: 'foreign' } : {}),
      configOptions: optionsFor(),
    })
    if (method === 'session/set_mode') {
      if (denyMode) fail(403)
      else respond({})
    }
  })
  const start = () => NativeAcpSession.start({
    runtime, config: snapshotConfig({}), cwd: process.cwd(), sessionId: 'known-session',
  })
  const native = await start()
  t.after(() => native.close())
  assert.equal(native.sessionId, 'known-session')
  assert.equal(native.mode, 'default')
  assert.equal(native.confirmedMode, undefined)
  await native.setMode('plan')
  assert.equal(native.confirmedMode, 'plan')
  denyMode = true
  await assert.rejects(() => native.setMode('accept-edits'), error => typeof error === 'object' && error !== null && 'code' in error && error.code === 403)
  assert.equal(native.confirmedMode, 'plan')
  wrongSession = true
  await assert.rejects(start, errorCode('ACP_SESSION_UNAVAILABLE'))
})
