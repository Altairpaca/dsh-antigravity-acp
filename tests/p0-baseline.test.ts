import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { AcpProcess, acpArguments, buildAntigravitySessionMeta } from '../src/host/acp-process.ts'
import { BindingStore, MemoryBindingStore } from '../src/host/binding-store.ts'
import {
  DEFAULT_CONFIG,
  parseSubagentRoleRoutes,
  parseSubagentRoute,
  resolveConfig,
  snapshotConfig,
} from '../src/host/config.ts'
import { isLocalDeployment, isLoopbackHost } from '../src/host/deployment.ts'
import { MarkdownFileLinkRewriter, rewriteFileUri } from '../src/host/file-links.ts'
import { installModelFamilyGuard } from '../src/host/model-family-guard.ts'
import { analyzePendingMessages, messageStableId } from '../src/host/model-utils.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

describe('P0: Baseline scaffold, config, ID tracking, and mock ACP server', () => {
  it('resolves volatile config and rejects recursive Antigravity subagent routes', () => {
    const backing = { binaryPath: 'agy', sandbox: true }
    const cfg = resolveConfig(backing)
    assert.equal(cfg.binaryPath, 'agy')
    assert.equal(cfg.mcpGatewayAllowWrite, false)
    backing.binaryPath = '/usr/local/bin/agy'
    assert.equal(cfg.binaryPath, '/usr/local/bin/agy')

    const route = parseSubagentRoute('deepseek/deepseek-reasoner@high')
    assert.deepEqual(route, {
      role: 'default',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    })

    assert.throws(() => parseSubagentRoute('antigravity/gemini-3-pro'), /recursively/i)
    assert.throws(() => parseSubagentRoute('antigravity-native/gemini-3-pro'), /recursively/i)
    assert.throws(() => parseSubagentRoute('agy/gemini-3-pro'), /recursively/i)

    const roleMap = parseSubagentRoleRoutes({
      subagentRoute: 'deepseek/deepseek-chat',
      subagentRoleRoutes: {
        researcher: 'openai/gpt-5@medium',
        reviewer: 'anthropic/claude-sonnet-4@high',
      },
    })
    assert.equal(roleMap.get('default')?.provider, 'deepseek')
    assert.equal(roleMap.get('researcher')?.model, 'gpt-5')
    assert.equal(roleMap.get('reviewer')?.reasoningEffort, 'high')
  })

  it('builds official agy acp CLI args without prompt override or tool stripping', () => {
    assert.deepEqual(acpArguments({ sandbox: true, autoApproveTools: false }), ['acp', '--sandbox'])
    assert.deepEqual(acpArguments({ sandbox: false, autoApproveTools: true }), [
      'acp',
      '--dangerously-skip-permissions',
    ])
    const meta = buildAntigravitySessionMeta({
      systemPromptAppend: 'Use GenUI fences.',
      additionalDirectories: ['/tmp/extra'],
    })
    assert.deepEqual(meta, {
      antigravity: {
        systemPrompt: { append: 'Use GenUI fences.' },
        additionalDirectories: ['/tmp/extra'],
      },
    })
  })



  it('keeps the ACP client version in sync with package.json for npm publishing', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    const source = readFileSync(new URL('../src/host/acp-process.ts', import.meta.url), 'utf8')
    const match = source.match(/const PACKAGE_VERSION = '([^']+)'/)
    assert.ok(match, 'PACKAGE_VERSION must be declared')
    assert.equal(match![1], pkg.version, 'update PACKAGE_VERSION when bumping the package version')
  })

  it('opens the DSH storage domain with valueSchema so stored bindings load', async () => {
    const record = {
      agySessionId: 'agy_sess_1',
      cwd: '/repo',
      forwardedMessageIds: ['id:m1'],
      mode: 'plan',
      title: 'Session: loaded',
    }
    let opened: any
    const storageDomain = {
      async open(spec: any) {
        opened = spec
        return {
          table: () => ({
            async get(key: string) { return key === 'sess-1' ? { ...record } : undefined },
            async put() {},
            async delete() {},
          }),
          async close() {},
        }
      },
    }
    const store = await BindingStore.open({ get: (key: string) => (key === 'storageDomain' ? storageDomain : undefined) })
    try {
      assert.equal(opened.name, 'antigravity')
      assert.equal(opened.version, 2)
      assert.equal(typeof opened.tables.bindings.valueSchema.parse, 'function', 'the domain table must expose valueSchema.parse')
      const loaded = await store.get('sess-1')
      assert.deepEqual(loaded, record)
    } finally {
      await store.close()
    }
  })

  it('closes a stale handle and retries when a hot reload left the domain reserved', async () => {
    let closed = 0
    let opens = 0
    const stale = { async close() { closed += 1 } }
    const storageDomain = {
      get(name: string) { return name === 'antigravity' ? stale : undefined },
      async open() {
        opens += 1
        if (opens === 1) throw Object.assign(new Error("domain 'antigravity' is already open"), { code: 'already-open' })
        return {
          table: () => ({ async get() { return undefined }, async put() {}, async delete() {} }),
          async close() {},
        }
      },
    }
    const store = await BindingStore.open({ get: () => storageDomain } as any)
    try {
      assert.equal(closed, 1, 'the stale handle must be closed before retrying')
      assert.equal(opens, 2, 'the retry must re-open the persisted domain')
      assert.ok(store instanceof BindingStore)
    } finally {
      await store.close()
    }
  })

  it('falls back to in-memory bindings when the domain stays reserved', async () => {
    const storageDomain = {
      async open() { throw Object.assign(new Error("domain 'antigravity' is already open"), { code: 'already-open' }) },
    }
    const store = await BindingStore.open({ get: () => storageDomain } as any)
    assert.ok(store instanceof MemoryBindingStore)
    await store.close()
  })

  it('tracks forwarded messages by messageId set instead of fragile forwardedUserCount', async () => {
    const store = new MemoryBindingStore()
    const m1 = { id: 'msg-1', role: 'user', content: 'Hello' }
    const m2 = { id: 'msg-2', role: 'user', content: 'Steer now' }
    const hostNotice = { id: 'ctx-1', role: 'user', content: 'Subagent done', source: { kind: 'subagent-settled' } }

    const k1 = messageStableId(m1, 0)
    const k2 = messageStableId(m2, 1)
    assert.equal(k1, 'id:msg-1')
    assert.equal(k2, 'id:msg-2')

    await store.put('sess-1', {
      agySessionId: 'agy_1',
      cwd: '/repo',
      forwardedMessageIds: [k1],
    })
    const loaded = await store.get('sess-1')
    assert.ok(loaded)
    const forwardedSet = new Set(loaded.forwardedMessageIds)

    // New human message m2 is detected even with host context interleaved
    const analysis1 = analyzePendingMessages([m1, hostNotice, m2], forwardedSet)
    assert.equal(analysis1.pendingHuman.length, 1)
    assert.equal(analysis1.pendingHuman[0]!.key, k2)

    // After marking m2 forwarded, host context alone is recognized as host context (not duplicate human retry!)
    forwardedSet.add(k2)
    const analysis2 = analyzePendingMessages([m1, m2, hostNotice], forwardedSet)
    assert.equal(analysis2.pendingHuman.length, 0)
    assert.equal(analysis2.hasUnforwardedHostContext, true)

    // Without new host context and with all human IDs already forwarded -> duplicate retry detected
    const analysis3 = analyzePendingMessages([m1, m2], forwardedSet)
    assert.equal(analysis3.pendingHuman.length, 0)
    assert.equal(analysis3.hasUnforwardedHostContext, false)
  })

  it('rewrites file:// markdown links safely outside code blocks and inline code', () => {
    assert.equal(rewriteFileUri('file:///home/altair/a.ts#L10-20'), '/home/altair/a.ts#L10-L20')
    const rewriter = new MarkdownFileLinkRewriter()
    const out =
      rewriter.push('See [app](file:///repo/src/app.ts#L1-5) and `file:///repo/keep.ts`\n') +
      rewriter.push('```ts\n// file:///repo/in-fence.ts\n```\n') +
      rewriter.flush()
    assert.ok(out.includes('[app](/repo/src/app.ts#L1-L5)'))
    assert.ok(out.includes('`file:///repo/keep.ts`'))
    assert.ok(out.includes('// file:///repo/in-fence.ts'))
  })

  it('enforces loopback deployment checks and model family guard', async () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true)
    assert.equal(isLoopbackHost('localhost'), true)
    assert.equal(isLoopbackHost('::1'), true)
    assert.equal(isLoopbackHost('0.0.0.0'), false)
    assert.equal(isLocalDeployment(createFakeContext({ webServerHost: '0.0.0.0' })), false)
    assert.equal(isLocalDeployment(createFakeContext({ webServerHost: '127.0.0.1' })), true)

    const ctx = createFakeContext()
    const disposeGuard = installModelFamilyGuard(ctx)
    const agent = new FakeAgent('sess-guard', { provider: 'antigravity', model: 'gemini-3-pro' })
    ctx.agents.register(agent)

    // First selection locks to antigravity
    const listeners = (agent.ctx as any).listeners.get('agent/pre-step') as Set<(...args: any[]) => any>
    const preStep = [...listeners][0]!
    await preStep({ modelSelection: { provider: 'antigravity', model: 'gemini-3-pro' } })

    // Switching to another family fails closed in pre-step
    await assert.rejects(
      () => preStep({ modelSelection: { provider: 'deepseek', model: 'deepseek-chat' } }),
      /locked to the "antigravity" model family/,
    )
    disposeGuard()
  })

  it('verifies full agy 1.5.25 mock ACP server contracts over stdio NDJSON', async () => {
    const runtime = createMockSubprocessRuntime()
    const updates: Record<string, unknown>[] = []
    const elicitations: Record<string, unknown>[] = []

    const proc = await AcpProcess.start({
      runtime,
      config: snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' }),
      cwd: process.cwd(),
      onUpdate: params => updates.push(params),
      onPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }),
      onElicitation: async params => {
        elicitations.push(params as unknown as Record<string, unknown>)
        return { action: 'accept', content: { env: 'staging', confirm: true } }
      },
      onExit: () => {},
    })

    try {
      assert.equal(proc.promptCapabilities.image, true)
      assert.equal(proc.promptCapabilities.embeddedContext, true)
      assert.equal(proc.sessionCapabilities.fork, true)
      assert.equal(proc.sessionCapabilities.list, true)
      assert.equal(proc.sessionCapabilities.load, true)

      const created = await proc.newSession(process.cwd(), [], {
        systemPromptAppend: 'GenUI fence enabled.',
        additionalDirectories: ['/tmp/shared-docs'],
      })
      assert.ok(created.sessionId.startsWith('agy_sess_'))

      // Wait briefly for initial non-prompt updates
      await new Promise(r => setTimeout(r, 25))
      const cmdUpdate = updates.find(
        u => (u.update as Record<string, unknown>)?.sessionUpdate === 'available_commands_update',
      )
      assert.ok(cmdUpdate, 'Expected available_commands_update right after session/new')
      const availableCommands = ((cmdUpdate.update as Record<string, unknown>).availableCommands as unknown[]) ?? []
      assert.equal(availableCommands.length, 13)

      // 1) Verify _meta.antigravity.systemPrompt.append is honoured
      updates.length = 0
      await proc.prompt(created.sessionId, '[ECHO_APPEND]')
      const appendText = updates
        .filter(u => (u.update as Record<string, unknown>)?.sessionUpdate === 'agent_message_chunk')
        .map(u => ((u.update as Record<string, unknown>).content as { text: string }).text)
        .join('')
      assert.equal(appendText, 'APPEND:GenUI fence enabled.')

      // 2) Verify concurrent steer Prompt A + Prompt B semantics
      const promptAPromise = proc.prompt(created.sessionId, '[SLOW] initial task')
      await new Promise(r => setTimeout(r, 30))
      const promptBPromise = proc.prompt(created.sessionId, 'Steer: switch to plan B')
      const [resA, resB] = await Promise.all([promptAPromise, promptBPromise])
      assert.equal(resA.stopReason, 'end_turn')
      assert.equal(resA.usage, undefined)
      assert.equal(resB.stopReason, 'end_turn')
      assert.ok(resB.usage && (resB.usage.totalTokens ?? 0) > 0)

      // 3) Verify soft session/cancel keeps session alive for immediate follow-up
      const cancelable = proc.prompt(created.sessionId, '[CANCELABLE] long running')
      await new Promise(r => setTimeout(r, 30))
      await proc.cancel(created.sessionId)
      const cancelRes = await cancelable
      assert.equal(cancelRes.stopReason, 'cancelled')
      const followUp = await proc.prompt(created.sessionId, 'Continue after cancel')
      assert.equal(followUp.stopReason, 'end_turn')

      // 4) Verify silent /compact returns 0 text chunks cleanly
      updates.length = 0
      const compactRes = await proc.prompt(created.sessionId, '/compact')
      assert.equal(compactRes.stopReason, 'end_turn')
      const compactTextChunks = updates.filter(
        u => (u.update as Record<string, unknown>)?.sessionUpdate === 'agent_message_chunk',
      )
      assert.equal(compactTextChunks.length, 0)
      const compactUsage = updates.find(u => (u.update as Record<string, unknown>)?.sessionUpdate === 'usage_update')
      assert.ok(compactUsage)

      // 5) Verify elicitation/create roundtrip
      updates.length = 0
      await proc.prompt(created.sessionId, '[ELICIT]')
      assert.equal(elicitations.length, 1)
      const elicitEcho = updates
        .filter(u => (u.update as Record<string, unknown>)?.sessionUpdate === 'agent_message_chunk')
        .map(u => ((u.update as Record<string, unknown>).content as { text: string }).text)
        .join('')
      assert.ok(elicitEcho.includes('"action":"accept"'))
      assert.ok(elicitEcho.includes('"env":"staging"'))

      // 6) Verify set_mode, fork, list, load
      await proc.setMode(created.sessionId, 'plan')
      const forked = await proc.forkSession(created.sessionId, process.cwd(), [])
      assert.notEqual(forked.sessionId, created.sessionId)
      const listed = await proc.listSessions(process.cwd())
      assert.ok(listed.sessions.length >= 2)
      const loaded = await proc.loadSession(forked.sessionId, process.cwd(), [])
      assert.equal(loaded.sessionId, forked.sessionId)
    } finally {
      await proc.dispose()
    }
  })
})
