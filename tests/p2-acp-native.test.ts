import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { AntigravityAdapter } from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, resolveConfig } from '../src/host/config.ts'
import { SlashCommandBridge } from '../src/host/slash-commands.ts'
import { PROVIDER_ID } from '../src/shared/constants.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

describe('P2: Full ACP native capabilities (modes, usage/tier, titles, elicitation, slash commands, fork/list/load, embeddedContext, additionalDirectories)', () => {
  it('syncs real usage_update + tier contextWindow, session_info_update titles, and elicitation/create roundtrip', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({
      runtime,
      userQuestionAnswer: { env: 'production', confirm: 'true' },
    })
    const store = new MemoryBindingStore()
    const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
    const adapter = new AntigravityAdapter(config, ctx as any, store)
    const agent = new FakeAgent('sess-p2-main')
    ctx.agents.register(agent)

    try {
      const resolved = await adapter.resolveModel(PROVIDER_ID, 'gemini-3-pro')
      assert.equal(resolved.context?.contextWindow, 1_048_576)
      const humanMessage = agent.session.append('user/message', {
        role: 'user',
        content: [{ type: 'text', text: '[RICH] hello' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })

      // Turn 1: [RICH] triggers session_info_update + usage_update
      const chunks1 = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [{ id: 'm1', role: 'user', content: '[RICH] hello' }] as any,
      })) {
        chunks1.push(chunk)
      }

      assert.equal(adapter.getLatestContextWindow(agent.id), 1_048_576)
      const titleEvents = agent.session.events.filter(e => e.type === 'session/title')
      assert.equal(titleEvents.length, 1)
      assert.equal((titleEvents[0]!.data as { title: string }).title, 'Rich Timeline Session')
      assert.deepEqual(titleEvents[0]!.data, {
        title: 'Rich Timeline Session',
        messageSeqs: [humanMessage.seq],
        source: { kind: 'provider', provider: PROVIDER_ID },
      })

      const binding = await store.get(agent.id)
      assert.equal(binding?.tier, 'ultra')
      assert.equal(binding?.contextWindow, 1_048_576)

      // Turn 2: [ELICIT] triggers elicitation/create -> ctx.userQuestions.ask -> accepted form content
      const chunks2 = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [
          { id: 'm1', role: 'user', content: '[RICH] hello' },
          { id: 'm2', role: 'user', content: '[ELICIT] deploy now' },
        ] as any,
      })) {
        chunks2.push(chunk)
      }

      assert.equal(ctx.userQuestions.requests.length, 1)
      const elicitText = chunks2
        .filter(c => c.type === 'text-delta')
        .map(c => c.text)
        .join('')
      assert.ok(elicitText.includes('"action":"accept"'))
      assert.ok(elicitText.includes('"env":"production"'))
      assert.ok(elicitText.includes('"confirm":true'))
    } finally {
      await adapter.dispose()
    }
  })

  it('maps a real agy ask_question form to its 3 questions + options, and returns const-encoded answers', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({
      runtime,
      userQuestionAnswer: [
        { id: 'q1', selected: ['Python'] },
        { id: 'q2', selected: [], custom: '只写冒烟测试' },
        // q3 is skipped: no item at all, which agy reports as "已跳过".
      ],
    })
    const store = new MemoryBindingStore()
    const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
    const adapter = new AntigravityAdapter(config, ctx as any, store)
    const agent = new FakeAgent('sess-p2-ask-agy')
    ctx.agents.register(agent)

    try {
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [{ id: 'm1', role: 'user', content: '[ELICIT_AGY] ask me' }],
      } as any)) {
        chunks.push(chunk)
      }

      assert.equal(ctx.userQuestions.requests.length, 1)
      const asked = ctx.userQuestions.requests[0]
      assert.deepEqual(asked.questions.map((q: any) => q.id), ['q1', 'q2', 'q3'])
      assert.deepEqual(asked.questions.map((q: any) => q.options?.length ?? 0), [4, 3, 3])
      assert.ok(!asked.questions.some((q: any) => q.question.includes('The agent has 3 questions')))

      const text = chunks
        .filter((c: any) => c.type === 'text-delta')
        .map((c: any) => c.text)
        .join('')
      // Option labels travel back as agy's own `const` values.
      assert.ok(text.includes('"action":"accept"'), text)
      assert.ok(text.includes('"q1":"2"'), text)
      assert.ok(text.includes('"q2_other":"只写冒烟测试"'), text)
      // A skipped question is omitted, not invented.
      assert.ok(!text.includes('"q3"'), text)

      // The round trip is recorded in the timeline: questions + options in,
      // exact ACP content out, so both directions are checkable.
      const records = agent.session.events
        .filter(event => event.type === 'plugin:antigravity/question')
        .map(event => event.data as Record<string, any>)
      assert.equal(records.length, 1)
      const record = records[0]!
      assert.equal(record.declined, false)
      assert.deepEqual(record.questions.map((q: any) => q.id), ['q1', 'q2', 'q3'])
      assert.deepEqual(record.questions.map((q: any) => q.options.length), [4, 3, 3])
      assert.deepEqual(record.questions.map((q: any) => q.answered), [true, true, false])
      assert.deepEqual(record.content, { q1: '2', q2_other: '只写冒烟测试' })
    } finally {
      await adapter.dispose()
    }
  })

  it('declines the form when every question was skipped', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime, userQuestionAnswer: [] })
    const store = new MemoryBindingStore()
    const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
    const adapter = new AntigravityAdapter(config, ctx as any, store)
    const agent = new FakeAgent('sess-p2-ask-skip')
    ctx.agents.register(agent)

    try {
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [{ id: 'm1', role: 'user', content: '[ELICIT_AGY] ask me' }],
      } as any)) {
        chunks.push(chunk)
      }
      const text = chunks
        .filter((c: any) => c.type === 'text-delta')
        .map((c: any) => c.text)
        .join('')
      assert.ok(text.includes('"action":"decline"'), text)
      const records = agent.session.events
        .filter(event => event.type === 'plugin:antigravity/question')
        .map(event => event.data as Record<string, any>)
      assert.equal(records.length, 1)
      assert.equal(records[0]!.declined, true)
      assert.ok(String(records[0]!.reason).includes('skipped'))
      assert.equal(records[0]!.content, undefined)
    } finally {
      await adapter.dispose()
    }
  })

  it('provides collision-safe native slash command passthrough (/agy-compact, /agy-plan, /agy-mode, /grill-me)', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    // Simulate a pre-existing DSH built-in /plan and /compact command
    ctx.commands.register({
      name: 'plan',
      description: 'DSH built-in plan',
      handler: async () => ({ kind: 'success', text: 'dsh-builtin-plan' }),
    })
    ctx.commands.register({
      name: 'compact',
      description: 'DSH built-in compact',
      handler: async () => ({ kind: 'success', text: 'dsh-builtin-compact' }),
    })

    const store = new MemoryBindingStore()
    const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
    let slashBridge!: SlashCommandBridge

    const adapter = new AntigravityAdapter(config, ctx as any, store, {
      hooks: {
        onAvailableCommandsUpdate: cmds => slashBridge.syncAvailableCommands(cmds),
      },
    })
    slashBridge = new SlashCommandBridge({
      commands: ctx.commands,
      getSession: id => adapter.getActiveSession(id),
      setMode: (id, mode) => adapter.setSessionMode(id, mode),
      listAcpSessions: id => adapter.listAcpSessions(ctx.workingDirectory.get({ id })),
      forkAcpSession: id => adapter.forkAcpSession(id),
    })

    const agent = new FakeAgent('sess-p2-cmd')
    ctx.agents.register(agent)

    try {
      // Trigger initial turn so live session starts and emits available_commands_update
      for await (const _ of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [{ id: 'c1', role: 'user', content: 'init session' }] as any,
      })) {
        // drain
      }
      await new Promise(r => setTimeout(r, 25))

      // Built-in /plan and /compact MUST NOT be overwritten
      assert.equal(ctx.commands.find(agent, 'plan').description, 'DSH built-in plan')
      assert.equal(ctx.commands.find(agent, 'compact').description, 'DSH built-in compact')

      // Conflict-free /agy-compact, /agy-plan, /agy-mode AND non-colliding /grill-me MUST be registered
      assert.ok(ctx.commands.find(agent, 'agy-compact'))
      assert.ok(ctx.commands.find(agent, 'agy-plan'))
      assert.ok(ctx.commands.find(agent, 'agy-mode'))
      assert.ok(ctx.commands.find(agent, 'grill-me'))
      assert.ok(ctx.commands.find(agent, 'agy-grill-me'))

      // Execute /agy-compact -> silent command returns clean receipt
      const compactRes = await ctx.commands.find(agent, 'agy-compact').handler({
        agent,
        rawInput: '',
      })
      assert.equal(compactRes.kind, 'success')
      assert.ok(compactRes.text.includes('/compact completed'))

      // Execute /agy-plan -> server expands plan and writes todo/write
      const planRes = await ctx.commands.find(agent, 'agy-plan').handler({
        agent,
        rawInput: 'upgrade auth',
      })
      assert.equal(planRes.kind, 'success')
      assert.ok(planRes.text.includes('Plan prepared for: upgrade auth'))
      assert.ok(agent.session.events.some(e => e.type === 'todo/write'))

      // Execute /agy-mode plan -> invokes session/set_mode
      const modeRes = await ctx.commands.find(agent, 'agy-mode').handler({
        agent,
        rawInput: 'accept-edits',
      })
      assert.equal(modeRes.kind, 'success')
      assert.equal(adapter.getActiveSession(agent.id)?.mode, 'accept-edits')
      assert.equal((await store.get(agent.id))?.mode, 'accept-edits')
    } finally {
      slashBridge.dispose()
      await adapter.dispose()
    }
  })

  it('supports session/fork, session/list, session/load, additionalDirectories, and embeddedContext blocks', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-p2-'))
    const sampleFile = join(tmpDir, 'notes.md')
    writeFileSync(sampleFile, '# Embedded Context File\nHello from disk.', 'utf8')

    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime, cwd: tmpDir })
    const store = new MemoryBindingStore()
    const config = resolveConfig({
      ...DEFAULT_CONFIG,
      binaryPath: 'mock-agy',
      additionalDirectories: ['/tmp/extra-repo'],
    })
    const adapter = new AntigravityAdapter(config, ctx as any, store)
    const agent = new FakeAgent('sess-p2-blocks')
    ctx.agents.register(agent)

    try {
      adapter.setSessionAdditionalDirectories(agent.id, ['/tmp/session-extra'])

      const chunks = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [
          {
            id: 'b1',
            role: 'user',
            content: [
              { type: 'text', text: '[ECHO_BLOCKS] inspect attached file' },
              { type: 'file', path: sampleFile, mimeType: 'text/markdown' },
            ],
          },
        ] as any,
      })) {
        chunks.push(chunk)
      }

      const rawJson = chunks
        .filter(c => c.type === 'text-delta')
        .map(c => c.text)
        .join('')
      const echoed = JSON.parse(rawJson) as {
        blocks: Array<{ type: string; uri?: string; mimeType?: string }>
        additionalDirectories: string[]
      }
      assert.equal(echoed.blocks.some(b => b.type === 'resource' && b.uri?.includes('notes.md')), true)
      assert.deepEqual(echoed.additionalDirectories, ['/tmp/extra-repo', '/tmp/session-extra'])

      // Fork session -> new agySessionId persisted for target DSH session
      const forked = await adapter.forkAcpSession(agent.id, 'sess-p2-forked')
      const originalBinding = await store.get(agent.id)
      const forkedBinding = await store.get('sess-p2-forked')
      assert.ok(forked.agySessionId.startsWith('agy_fork_'))
      assert.notEqual(forked.agySessionId, originalBinding?.agySessionId)
      assert.equal(forkedBinding?.parentAgySessionId, originalBinding?.agySessionId)

      // List sessions -> includes both original and forked session
      const listed = await adapter.listAcpSessions(tmpDir)
      assert.ok(listed.some(s => s.sessionId === originalBinding?.agySessionId))
      assert.ok(listed.some(s => s.sessionId === forked.agySessionId))

      // Load session into another DSH session binding
      const loaded = await adapter.loadAcpSession(forked.agySessionId, 'sess-p2-loaded', tmpDir)
      assert.equal(loaded.agySessionId, forked.agySessionId)
    } finally {
      await adapter.dispose()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('starts a DSH subagent child whose first turn is an agent-message plus host context, and still rejects mid-conversation switches', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const store = new MemoryBindingStore()
    const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
    const adapter = new AntigravityAdapter(config, ctx as any, store)
    const child = new FakeAgent('sess-p2-subagent-child', { provider: PROVIDER_ID, model: 'gemini-3-pro' })
    ctx.agents.register(child)

    try {
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: child.id as any,
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: [{ type: 'text', text: 'Agent lead sent a message: reply with OK' }],
            source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sess-p2-root' },
          },
          {
            id: 'm2',
            role: 'user',
            content: '<system-reminder>runtime context</system-reminder>',
            source: { kind: 'runtime-context', form: 'snapshot' },
          },
          {
            id: 'm3',
            role: 'user',
            content: '<system-reminder>skills</system-reminder>',
            source: { kind: 'skill-catalog', form: 'catalog' },
          },
          {
            id: 'm4',
            role: 'user',
            content: 'memory recall',
            source: { kind: 'memory', form: 'recall' },
          },
          {
            id: 'm5',
            role: 'user',
            content: '<system-reminder>time</system-reminder>',
            source: { kind: 'time-context', form: 'snapshot' },
          },
        ] as any,
      })) {
        chunks.push(chunk)
      }
      assert.ok(chunks.some(c => c.type === 'text-delta' && c.text.length > 0), 'the child turn must reach ACP instead of failing the family-lock guard')
      assert.ok(await store.get(child.id), 'a binding is persisted for the child')
    } finally {
      await adapter.dispose()
    }

    const adapter2 = new AntigravityAdapter(config, ctx as any, new MemoryBindingStore())
    const existing = new FakeAgent('sess-p2-existing', { provider: PROVIDER_ID, model: 'gemini-3-pro' })
    ctx.agents.register(existing)
    try {
      await assert.rejects(async () => {
        for await (const _ of adapter2.stream({
          provider: PROVIDER_ID,
          model: 'gemini-3-pro',
          sessionId: existing.id as any,
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: 'hello' },
            { id: 'u2', role: 'user', content: 'switch to antigravity' },
          ] as any,
        })) {
          // drain
        }
      }, (error: any) => error?.code === 'ACP_MODEL_FAMILY_LOCKED')
    } finally {
      await adapter2.dispose()
    }
  })

})
