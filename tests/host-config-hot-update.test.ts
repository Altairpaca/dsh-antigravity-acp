import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { AntigravityAdapter } from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, resolveConfig } from '../src/host/config.ts'
import { PROVIDER_ID } from '../src/shared/constants.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

async function drainTurn(
  adapter: AntigravityAdapter,
  sessionId: string,
  messages: Array<{ id: string; role: 'user'; content: string }>,
): Promise<void> {
  for await (const _chunk of adapter.stream({
    provider: PROVIDER_ID,
    model: 'gemini-3-pro',
    sessionId: sessionId as never,
    messages: messages as never,
  })) {
    // drain the stream; the mock ACP child answers every prompt
  }
}

function adapterSourceBody(): string {
  const source = readFileSync(new URL('../src/host/adapter.ts', import.meta.url), 'utf8')
  const start = source.indexOf('  syncConfig():')
  const end = source.indexOf('  private assertGeneration', start)
  assert.ok(start > 0 && end > start, 'syncConfig body must be locatable in adapter.ts')
  return source.slice(start, end)
}

describe('P1: saving Antigravity settings never interrupts a live conversation', () => {
  it('keeps a launched process in the session map across next-conversation config changes', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const store = new MemoryBindingStore()
    // Only sessionIdleTtlMs is pinned at construction; every other value is read
    // through the volatile config object, exactly like a profile save does.
    const source: Record<string, unknown> = { ...DEFAULT_CONFIG, binaryPath: 'mock-agy', sessionIdleTtlMs: 0 }
    const config = resolveConfig(source)
    const adapter = new AntigravityAdapter(config, ctx as never, store, { sessionIdleTtlMs: 0, maxCachedSessions: 6 })
    const agent = new FakeAgent('sess-hot-update')
    ctx.agents.register(agent)

    try {
      const messages = [{ id: 'h1', role: 'user' as const, content: 'first turn' }]
      await drainTurn(adapter, agent.id, messages)
      const live = adapter.getActiveSession(agent.id)
      assert.ok(live, 'the first turn must publish a live ACP session')
      assert.ok(live.process)
      // A turn also triggers the catalogue/quota activity probe, which spawns
      // its own short-lived child. The property under test is the CONVERSATION
      // child, so identity is asserted instead of a total spawn count.
      const conversationProcess = live.process
      const spawnsAfterFirstTurn = runtime.spawnCount
      const bindingBefore = await store.get(agent.id)
      assert.ok(bindingBefore?.agySessionId)
      assert.equal(live.config.binaryPath, 'mock-agy')
      assert.equal(live.config.sandbox, true)

      // Simulate saving Settings: one field from each "restart" class.
      source.binaryPath = '/opt/antigravity/bin/agy-2'
      source.sandbox = false
      source.enableMcpGateway = false
      source.subagentRoute = 'deepseek/deepseek-chat'
      const sync = adapter.syncConfig()
      assert.equal(sync.changed, true)

      // The live conversation is untouched: same object, same process, still routable.
      assert.equal(adapter.getActiveSession(agent.id), live)
      assert.equal(live.disconnected, undefined)
      assert.ok(live.process)
      assert.equal(live.config.binaryPath, '/opt/antigravity/bin/agy-2')
      assert.equal(live.config.sandbox, false)

      // The bound AGY session id survives, and the next turn reuses the same child process.
      assert.equal((await store.get(agent.id))?.agySessionId, bindingBefore.agySessionId)
      messages.push({ id: 'h2', role: 'user', content: 'second turn' })
      await drainTurn(adapter, agent.id, messages)
      assert.equal(adapter.getActiveSession(agent.id), live)
      assert.equal(live.process, conversationProcess, 'a settings save must not spawn a replacement ACP process')
      assert.ok(runtime.spawnCount >= spawnsAfterFirstTurn, 'the conversation was not restarted')
    } finally {
      await adapter.dispose()
    }
  })

  it('does not call the session retirement paths from syncConfig', () => {
    const body = adapterSourceBody()
    assert.doesNotMatch(body, /retireAllSessions/)
    assert.doesNotMatch(body, /retireSessions/)
    assert.doesNotMatch(body, /\.close\(/)
    // Hot updates are propagated by copying the next snapshot onto live sessions.
    assert.match(body, /session\.config = next/)
  })
})

describe('P1: next-turn fields reach already-running conversations', () => {
  it('copies showToolUpdates and other per-turn values onto the live session config', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const store = new MemoryBindingStore()
    const source: Record<string, unknown> = { ...DEFAULT_CONFIG, binaryPath: 'mock-agy', sessionIdleTtlMs: 0 }
    const config = resolveConfig(source)
    const adapter = new AntigravityAdapter(config, ctx as never, store, { sessionIdleTtlMs: 0, maxCachedSessions: 6 })
    const agent = new FakeAgent('sess-hot-turn')
    ctx.agents.register(agent)

    try {
      const messages = [{ id: 'n1', role: 'user' as const, content: 'hello' }]
      await drainTurn(adapter, agent.id, messages)
      const live = adapter.getActiveSession(agent.id)
      assert.ok(live)
      // Same reasoning as above: activity probes spawn their own children, so
      // the conversation process is tracked by identity.
      const conversationProcess = live.process
      assert.equal(live.config.showToolUpdates, true)
      assert.equal(live.config.maxPromptBytes, DEFAULT_CONFIG.maxPromptBytes)

      source.showToolUpdates = false
      source.maxPromptBytes = 123_456
      const sync = adapter.syncConfig()
      assert.equal(sync.changed, true)

      assert.equal(adapter.getActiveSession(agent.id), live, 'the process must not be replaced for a next-turn field')
      assert.equal(live.config.showToolUpdates, false)
      assert.equal(live.config.maxPromptBytes, 123_456)
      assert.equal(live.process, conversationProcess)

      // The following turn still runs on the same live session and only then reads the new value.
      messages.push({ id: 'n2', role: 'user', content: 'next turn' })
      await drainTurn(adapter, agent.id, messages)
      assert.equal(adapter.getActiveSession(agent.id), live)
      assert.equal(live.process, conversationProcess, 'a next-turn field must not replace the ACP child')
    } finally {
      await adapter.dispose()
    }
  })


  it('applies a permission override mode on the next turn of a live conversation', async () => {
    const runtime = createMockSubprocessRuntime()
    let preset = 'danger-full-access'
    const ctx = createFakeContext({
      runtime,
      permissionPresets: {
        current: () => preset,
        resolve: () => preset === 'read-only'
          ? { sandbox: 'read-only', approval: 'ask' }
          : { sandbox: 'danger-full-access', approval: 'never' },
      },
    })
    const store = new MemoryBindingStore()
    const source: Record<string, unknown> = { ...DEFAULT_CONFIG, binaryPath: 'mock-agy', sessionIdleTtlMs: 0 }
    const config = resolveConfig(source)
    const adapter = new AntigravityAdapter(config, ctx as never, store, { sessionIdleTtlMs: 0, maxCachedSessions: 6 })
    const agent = new FakeAgent('sess-live-mode')
    ctx.agents.register(agent)

    try {
      const messages = [{ id: 'm1', role: 'user' as const, content: 'first' }]
      await drainTurn(adapter, agent.id, messages)
      const live = adapter.getActiveSession(agent.id)
      assert.ok(live)
      assert.equal(live.confirmedMode, 'default')

      // A saved per-conversation override takes effect on the NEXT turn, not now.
      adapter.setSessionPermissionOverride(agent.id, { mode: 'plan' })
      assert.equal(live.confirmedMode, 'default', 'an idle live session is not switched by saving alone')
      assert.equal(adapter.getPermissionStatus(agent.id).override?.mode, 'plan')
      messages.push({ id: 'm2', role: 'user', content: 'second' })
      await drainTurn(adapter, agent.id, messages)
      assert.equal(adapter.getActiveSession(agent.id), live)
      assert.equal(live.confirmedMode, 'plan')

      // Switching the DSH preset to read-only also resolves to plan for the next turn.
      adapter.setSessionPermissionOverride(agent.id, null)
      preset = 'read-only'
      messages.push({ id: 'm3', role: 'user', content: 'third' })
      await drainTurn(adapter, agent.id, messages)
      assert.equal(live.confirmedMode, 'plan')
      assert.equal(adapter.getPermissionStatus(agent.id).effective.mode, 'plan')
    } finally {
      await adapter.dispose()
    }
  })

  it('reports no change for an idempotent sync and leaves the live session alone', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const store = new MemoryBindingStore()
    const source: Record<string, unknown> = { ...DEFAULT_CONFIG, binaryPath: 'mock-agy', sessionIdleTtlMs: 0 }
    const config = resolveConfig(source)
    const adapter = new AntigravityAdapter(config, ctx as never, store, { sessionIdleTtlMs: 0, maxCachedSessions: 6 })
    const agent = new FakeAgent('sess-hot-idempotent')
    ctx.agents.register(agent)

    try {
      await drainTurn(adapter, agent.id, [{ id: 'i1', role: 'user', content: 'hello' }])
      const live = adapter.getActiveSession(agent.id)
      assert.ok(live)
      assert.deepEqual(adapter.syncConfig(), { changed: false, replaceModels: false })
      assert.equal(adapter.getActiveSession(agent.id), live)
    } finally {
      await adapter.dispose()
    }
  })
})
