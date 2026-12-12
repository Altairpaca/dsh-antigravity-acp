import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import type { SubprocessLike, SubprocessRuntimeLike } from '../src/host/acp-process.ts'
import {
  AntigravityAdapter,
  CATALOG_ACTIVITY_MIN_MS,
  USAGE_ACTIVITY_MIN_MS,
  type AdapterOptions,
} from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { snapshotConfig, type AntigravityConfig } from '../src/host/config.ts'
import { PROVIDER_ID } from '../src/shared/constants.ts'
import { createFakeContext, FakeAgent } from './helpers/fake-dsh.ts'

/**
 * Conversation-driven freshness of the model list and the quota snapshot.
 *
 * A probe is an `agy` subprocess, so the contract this file pins is about
 * WHEN nothing happens: no conversation means no spawn, a second prompt inside
 * the floor means no second spawn, and a failed probe must never reach the turn.
 * Every test drives a synthetic ACP peer, so no real agy, account or network is
 * involved.
 */

const INITIALIZE_RESULT = {
  protocolVersion: 1,
  agentInfo: { name: 'mock-agy', version: '1.5.25' },
  agentCapabilities: { promptCapabilities: { image: true } },
}

const USAGE_PAYLOAD = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      description: 'Synthetic quota.',
      groups: [{
        name: 'Gemini Models',
        buckets: [{
          id: 'gemini-5h',
          name: 'Five Hour Limit Remaining',
          window: '5h',
          remaining_fraction: 0.9,
          reset_time: '2026-12-11T10:00:00Z',
        }],
      }],
    },
  },
}

interface AgyMock {
  models: string[]
  defaultModel: string
  /** Only ACP sessions fail; a live conversation session keeps working. */
  failNewSessions: boolean
  acpSpawns: number
  usageSpawns: number
  calls: { method: string; params: Record<string, unknown> }[]
  /** ACP sessions handed out across every spawned peer; ids stay unique so a probe and a conversation never share one. */
  sessionSeq: number
  /** Models applied per ACP session, in order. */
  selections: Map<string, string[]>
  /** Current model per ACP session. */
  current: Map<string, string>
  prompts: Map<string, number>
}

function mockAgy(overrides: Partial<AgyMock> = {}): AgyMock {
  return {
    models: ['gemini-3-pro', 'gemini-3-flash'],
    defaultModel: 'gemini-3-pro',
    failNewSessions: false,
    acpSpawns: 0,
    usageSpawns: 0,
    calls: [],
    sessionSeq: 0,
    selections: new Map(),
    current: new Map(),
    prompts: new Map(),
    ...overrides,
  }
}

function configOptions(mock: AgyMock, current: string) {
  return [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      name: 'Model',
      currentValue: current,
      options: mock.models.map(id => ({ value: id, name: id })),
    },
    {
      id: 'thinking',
      category: 'thought_level',
      type: 'select',
      name: 'Thinking',
      currentValue: 'high',
      options: [{ value: 'high', name: 'High' }, { value: 'low', name: 'Low' }],
    },
  ]
}

/** A synthetic `agy usage --output-format json` child. */
function usageChild(): SubprocessLike {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const completion = Promise.withResolvers<void>()
  setTimeout(() => {
    stdout.write(`${JSON.stringify(USAGE_PAYLOAD)}\n`)
    stdout.end()
    stderr.end()
    completion.resolve()
  }, 1)
  return {
    stdin,
    stdout,
    stderr,
    done: completion.promise,
    terminate() {
      stdout.end()
      completion.resolve()
    },
    async waitForExit() {
      await completion.promise
      return true
    },
  }
}

/** A synthetic `agy acp` peer over the real SDK NDJSON stdio contract. */
function acpChild(mock: AgyMock): SubprocessLike {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const lines = createInterface({ input: stdin })
  const completion = Promise.withResolvers<void>()
  let closed = false
  const finish = () => {
    if (closed) return
    closed = true
    lines.close()
    stdout.end()
    completion.resolve()
  }
  lines.on('close', finish)
  lines.on('line', line => {
    const request = JSON.parse(line) as {
      id: string | number
      method: string
      params?: Record<string, unknown>
    }
    const params = request.params ?? {}
    mock.calls.push({ method: request.method, params })
    const emit = (result: unknown) => {
      if (!closed) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`)
    }
    const fail = (code: number) => {
      if (!closed) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code, message: 'synthetic' } })}\n`)
    }
    switch (request.method) {
      case 'initialize':
        emit(INITIALIZE_RESULT)
        return
      case 'session/new': {
        if (mock.failNewSessions) {
          fail(-32603)
          return
        }
        const sessionId = `mock-session-${++mock.sessionSeq}`
        mock.current.set(sessionId, mock.defaultModel)
        mock.selections.set(sessionId, [])
        emit({ sessionId, configOptions: configOptions(mock, mock.defaultModel) })
        return
      }
      case 'session/set_config_option': {
        const sessionId = String(params.sessionId ?? '')
        const value = String(params.value ?? '')
        if (params.configId === 'model') {
          mock.current.set(sessionId, value)
          mock.selections.set(sessionId, [...(mock.selections.get(sessionId) ?? []), value])
        }
        emit({ configOptions: configOptions(mock, mock.current.get(sessionId) ?? mock.defaultModel) })
        return
      }
      case 'session/prompt': {
        const sessionId = String(params.sessionId ?? '')
        mock.prompts.set(sessionId, (mock.prompts.get(sessionId) ?? 0) + 1)
        emit({ stopReason: 'end_turn' })
        return
      }
      case 'session/set_mode':
        emit({})
        return
      case 'session/cancel':
        return
      default:
        fail(-32601)
    }
  })
  return {
    stdin,
    stdout,
    stderr,
    done: completion.promise,
    terminate: finish,
    async waitForExit() {
      await completion.promise
      return true
    },
  }
}

function createRuntime(mock: AgyMock): SubprocessRuntimeLike {
  return {
    async resolveExecutable() {
      return process.execPath
    },
    spawn(spec) {
      if (spec.argv[1] === 'usage') {
        mock.usageSpawns += 1
        return usageChild()
      }
      mock.acpSpawns += 1
      return acpChild(mock)
    },
  }
}

function makeAdapter(
  mock: AgyMock,
  clock: { now: number },
  options: AdapterOptions = {},
  config: Partial<AntigravityConfig> = {},
) {
  const ctx = createFakeContext({ runtime: createRuntime(mock) })
  const adapter = new AntigravityAdapter(
    snapshotConfig({ binaryPath: 'mock-agy', ...config }),
    ctx as never,
    new MemoryBindingStore(),
    { ...options, now: () => clock.now },
  )
  return { adapter, ctx }
}

/** Let every fire-and-forget probe finish before asserting on its counters. */
async function settle(adapter: AntigravityAdapter): Promise<void> {
  let idle = 0
  for (let attempt = 0; attempt < 400 && idle < 3; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 3))
    const busy = adapter.catalogStatus().status === 'refreshing' || adapter.usageStatus().status === 'refreshing'
    idle = busy ? 0 : idle + 1
  }
  assert.ok(idle >= 3, 'activity probes did not settle')
}

function prompt(adapter: AntigravityAdapter, sessionId: string, model: string, messages: unknown[]) {
  return (async () => {
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream({
      provider: PROVIDER_ID,
      model,
      sessionId,
      messages,
    } as never)) chunks.push(chunk)
    return chunks
  })()
}

test('without a conversation nothing probes; conversation activity is throttled', async t => {
  const clock = { now: 1_700_000_000_000 }
  const mock = mockAgy()
  const { adapter } = makeAdapter(mock, clock)
  t.after(() => adapter.dispose())

  // No conversation has touched this adapter: nothing may spawn, not even lazily.
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(mock.acpSpawns, 0)
  assert.equal(mock.usageSpawns, 0)
  assert.equal(adapter.catalogStatus().status, 'idle')
  assert.equal(adapter.usageStatus().status, 'idle')

  adapter.noteConversationActivity()
  await settle(adapter)
  assert.equal(mock.acpSpawns, 1, 'one catalogue probe for the first activity')
  assert.equal(mock.usageSpawns, 1, 'one quota read for the first activity')
  assert.equal(adapter.catalogStatus().status, 'ready')
  assert.equal(adapter.usageStatus().status, 'ready')

  // Inside the floor: a prompt (or an entered conversation) must reuse the snapshot.
  clock.now += CATALOG_ACTIVITY_MIN_MS - 1_000
  adapter.noteConversationActivity()
  await settle(adapter)
  assert.equal(mock.acpSpawns, 1, 'no second catalogue probe inside the window')
  assert.equal(mock.usageSpawns, 1, 'no second quota read inside the window')

  // Past both floors: the next conversation activity refreshes again.
  clock.now += 2_000
  assert.ok(clock.now - (1_700_000_000_000) > USAGE_ACTIVITY_MIN_MS)
  adapter.noteConversationActivity()
  await settle(adapter)
  assert.equal(mock.acpSpawns, 2)
  assert.equal(mock.usageSpawns, 2)
})

test('a turn refreshes both snapshots and a switched selection is never replaced by the new default', async t => {
  const clock = { now: 1_700_000_000_000 }
  const mock = mockAgy()
  const { adapter, ctx } = makeAdapter(mock, clock)
  t.after(() => adapter.dispose())
  const agent = new FakeAgent('sess-freshness')
  ctx.agents.register(agent)

  // Turn 1: establishes the ACP conversation (one spawn) and its activity
  // triggers the catalogue probe (another spawn). The user picked the non-default
  // model, so the switch is observable on the wire.
  const selected = 'gemini-3-flash'
  await prompt(adapter, agent.id, selected, [{ id: 'm1', role: 'user', content: 'synthetic one' }])
  await settle(adapter)
  assert.equal(mock.acpSpawns, 2, 'conversation session + catalogue probe')
  assert.equal(mock.usageSpawns, 1)
  const conversation = [...mock.prompts.keys()][0]
  assert.ok(conversation, 'the synthetic peer saw the prompt')
  assert.deepEqual(mock.selections.get(conversation), [selected], 'the selected model was applied')

  // agy ships a new model and moves its own default while the user keeps the
  // model they had selected.
  clock.now += CATALOG_ACTIVITY_MIN_MS + 1_000
  mock.models = ['gemini-3-pro', 'gemini-3-flash', 'gemini-4-neon']
  mock.defaultModel = 'gemini-4-neon'
  await prompt(adapter, agent.id, selected, [
    { id: 'm1', role: 'user', content: 'synthetic one' },
    { id: 'm2', role: 'user', content: 'synthetic two' },
  ])
  await settle(adapter)

  const status = adapter.catalogStatus()
  assert.equal(status.defaultModel?.id, 'gemini-4-neon', 'the refreshed catalogue carries the new agy default')
  assert.ok(status.models.some(model => model.id === 'gemini-4-neon'), 'the new model is advertised')
  assert.equal(mock.prompts.get(conversation), 2, 'the conversation reused its live session')
  assert.equal(mock.current.get(conversation), selected, 'the session still runs the selected model')
  assert.ok(
    !(mock.selections.get(conversation) ?? []).includes('gemini-4-neon'),
    'a catalogue refresh never overrides the current selection with the new default',
  )
})

test('a failing background probe stays out of the turn', async t => {
  const clock = { now: 1_700_000_000_000 }
  const mock = mockAgy()
  const { adapter, ctx } = makeAdapter(mock, clock)
  t.after(() => adapter.dispose())
  const agent = new FakeAgent('sess-probe-failure')
  ctx.agents.register(agent)

  await prompt(adapter, agent.id, 'gemini-3-pro', [{ id: 'm1', role: 'user', content: 'synthetic one' }])
  await settle(adapter)
  const conversation = [...mock.prompts.entries()].find(([, count]) => count === 1)?.[0]
  assert.ok(conversation)

  // From now on every NEW ACP session fails: the live conversation must be
  // unaffected, and the failure only shows up as catalogue status.
  clock.now += CATALOG_ACTIVITY_MIN_MS + 1_000
  mock.failNewSessions = true
  const chunks = await prompt(adapter, agent.id, 'gemini-3-pro', [
    { id: 'm1', role: 'user', content: 'synthetic one' },
    { id: 'm2', role: 'user', content: 'synthetic two' },
  ])
  await settle(adapter)
  assert.ok(chunks.length > 0, 'the turn still produced a stream')
  assert.equal(mock.prompts.get(conversation), 2, 'the turn was dispatched on the live session')
  assert.ok(adapter.catalogStatus().errorCode, 'the failed probe is reported through catalog status')
})

test('a changed model list is announced exactly once per change', async t => {
  const clock = { now: 1_700_000_000_000 }
  const mock = mockAgy()
  const announced: string[] = []
  let hookCalls = 0
  const { adapter, ctx } = makeAdapter(mock, clock, {
    hooks: { onModelsUpdated: () => { hookCalls += 1 } },
  })
  t.after(() => adapter.dispose())
  ;(ctx as unknown as { on(name: string, listener: (...args: unknown[]) => void): void })
    .on('llm/models-updated', (provider: unknown) => announced.push(String(provider)))

  adapter.noteConversationActivity()
  await settle(adapter)
  assert.deepEqual(announced, [PROVIDER_ID], 'the first catalogue reaches DSH consumers')
  assert.equal(hookCalls, 1, 'the host registration is re-committed once')

  // Same catalogue again: an unchanged list must not churn the model picker.
  clock.now += CATALOG_ACTIVITY_MIN_MS + 1_000
  adapter.noteConversationActivity()
  await settle(adapter)
  assert.equal(announced.length, 1)
  assert.equal(hookCalls, 1)

  // A real change is announced again.
  clock.now += CATALOG_ACTIVITY_MIN_MS + 1_000
  mock.models = ['gemini-3-pro', 'gemini-3-flash', 'gemini-4-neon']
  adapter.noteConversationActivity()
  await settle(adapter)
  assert.equal(announced.length, 2)
  assert.equal(hookCalls, 2)
})
