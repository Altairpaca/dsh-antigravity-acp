import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildSessionHeader, checkSessionLog, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { pluginRecordOf, Session } from '@deepseek-ai/dsh-session-store'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, snapshotConfig } from '../src/host/config.ts'
import { EventMapper } from '../src/host/event-mapper.ts'
import { NativeAcpSession } from '../src/host/native-session.ts'
import { installSteerRouter } from '../src/host/steer-router.ts'
import { PLUGIN_RECORD_TYPES } from '../src/shared/constants.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

describe('P1: Native timeline cards, real Session v4 plugin records, lossless mid-turn steer, and soft cancel', () => {
  it('writes ignorable plugin:antigravity/* records and todo/write on real DSH Session v4 while keeping reasoning pure', async () => {
    const runtime = createMockSubprocessRuntime()
    // DSH 0.3.0: a Session is constructed over Session data; a writable
    // ArraySessionData gives the test a real log without persistence.
    const sessionId = 'sess-p1-v4' as SessionId
    const sessionLog = checkSessionLog(sessionId, buildSessionHeader(sessionId), [], 0, 'create')
    const realSession = new Session(new ArraySessionData(sessionLog, {} as never), { mode: 'create' })
    // A reopened ACP process can begin at DSH's later turn/step, not its own 1:1.
    realSession.append('turn/start', { turn: 12 })
    realSession.append('step/start', { turn: 12, step: 3 })
    const config = snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })

    const titles: string[] = []
    const usages: Array<{ used: number; size: number; tier?: string }> = []
    const commandsSeen: number[] = []

    const acpSession = await NativeAcpSession.start({
      runtime,
      config,
      agent: { id: 'sess-p1-v4', session: realSession },
      cwd: process.cwd(),
      onSessionInfoUpdate: info => { if (info.title) titles.push(info.title) },
      onUsageUpdate: u => usages.push(u),
      onAvailableCommandsUpdate: cmds => commandsSeen.push(cmds.length),
    })

    try {
      // Non-prompt updates received immediately after session/new must NOT be dropped
      await new Promise(r => setTimeout(r, 30))
      assert.ok(commandsSeen.some(n => n === 13), 'Expected 13 available commands outside prompt')
      assert.equal(acpSession.availableCommands.length, 13)

      const chunks = []
      for await (const chunk of acpSession.prompt('[RICH] run timeline check')) {
        if (chunk.type === 'block-end' && chunk.index === 1) {
          assert.ok(!realSession.snapshotEvents().some(e => e.type === PLUGIN_RECORD_TYPES.toolCall),
            'RPC burst waits to publish the tool until preceding text has been delivered')
        }
        if (chunk.type === 'text-delta' && chunk.index === 2) {
          assert.ok(realSession.snapshotEvents().some(e => e.type === PLUGIN_RECORD_TYPES.toolCall),
            'tool already occupies the timeline before following text')
        }
        chunks.push(chunk)
      }

      // 1) Pure reasoning: ONLY agent_thought_chunk appears in reasoning-delta (no tool/plan text!)
      const reasoningText = chunks
        .filter(c => c.type === 'reasoning-delta')
        .map(c => c.text)
        .join('')
      assert.equal(reasoningText, 'Pure model reasoning only.')
      assert.ok(!reasoningText.includes('Edit src/app.ts'))
      assert.ok(!reasoningText.includes('Update app.ts'))

      // 2) Multi-segment text -> tool -> text preserves exact order without swallowing characters
      const textBlocks = chunks
        .filter(c => c.type === 'block-end' && c.block.type === 'text')
        .map(c => (c.type === 'block-end' && c.block.type === 'text' ? c.block.text : ''))
      assert.deepEqual(textBlocks, ['Checking file first. ', 'Done updating file.'])

      // 3) Real DSH Session v4 log contains valid ignorable plugin:antigravity/* records + todo/write
      const events = realSession.snapshotEvents()
      const pluginRecords = events.map(e => pluginRecordOf(e)).filter((r): r is NonNullable<typeof r> => Boolean(r))
      const toolRecords = pluginRecords.filter(r => r.type === PLUGIN_RECORD_TYPES.toolCall)
      const planRecords = pluginRecords.filter(r => r.type === PLUGIN_RECORD_TYPES.plan)
      assert.ok(toolRecords.length >= 2, 'Expected tool_call start + completed plugin records')
      const finalTool = toolRecords.at(-1)!.data as Record<string, unknown>
      assert.equal(finalTool.status, 'completed')
      assert.equal(finalTool.turn, 12)
      assert.equal(finalTool.step, 3)
      assert.equal(finalTool.beforeBlock, 2)
      assert.equal((finalTool.diff as Record<string, unknown>)?.newText, 'const x = 2')

      // Planning has ONE surface (the native todo list): no private plan record.
      assert.equal(planRecords.length, 0)
      const todoEvents = events.filter(e => e.type === 'todo/write')
      assert.equal(todoEvents.length, 1)
      assert.equal((todoEvents[0]!.data as { todos: unknown[] }).todos.length, 2)

      // 4) Real usage_update + tier + session_info_update propagated
      assert.ok(titles.includes('Rich Timeline Session'))
      assert.ok(usages.some(u => u.size === 1_048_576 && u.tier === 'ultra'))
    } finally {
      await acpSession.close()
    }
  })

  it('performs lossless mid-turn steer: bypass-consumes inbox, appends user/message, merges Prompt A + Prompt B in one stream', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const store = new MemoryBindingStore()
    const agent = new FakeAgent('sess-steer')
    ctx.agents.register(agent)

    const config = snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
    const acpSession = await NativeAcpSession.start({
      runtime,
      config,
      agent,
      cwd: process.cwd(),
    })

    await store.put(agent.id, {
      agySessionId: acpSession.sessionId,
      cwd: process.cwd(),
      forwardedMessageIds: ['id:msg-initial'],
    })

    const forwardedKeys: string[] = []
    const disposeRouter = installSteerRouter({
      ctx,
      getActiveSession: id => (id === agent.id ? acpSession : undefined),
      recordForwardedMessage: (_id, key) => forwardedKeys.push(key),
      store,
    })

    try {
      const collected: Array<{ type: string; text?: string; usage?: unknown; reason?: unknown }> = []
      const streamPromise = (async () => {
        for await (const chunk of acpSession.prompt('[SLOW] start long refactor')) {
          collected.push(chunk as any)
        }
      })()

      // Wait until Prompt A has streamed Part 1 and is in flight
      await new Promise(r => setTimeout(r, 60))
      assert.equal(acpSession.isPromptActive, true)

      // Send human mid-turn steer into inbox
      agent.steer({
        id: 'msg-steer-1',
        role: 'user',
        content: [{ type: 'text', text: 'Actually keep API v1 intact' }],
      })

      await streamPromise

      // 1) Inbox was bypass-consumed so DSH loop does NOT open a duplicate step
      assert.equal(agent.inbox.nextStep.length, 0)

      // 2) Steer user/message was appended to DSH session with surfaceOp: 'append'
      const appendedUsers = agent.session.events.filter(e => e.type === 'user/message')
      assert.equal(appendedUsers.length, 1)
      assert.equal(appendedUsers[0]!.surfaceOp, 'append')

      // 3) Forwarded watermark was updated synchronously & persisted
      assert.deepEqual(forwardedKeys, ['id:msg-steer-1'])
      const updatedBinding = await store.get(agent.id)
      assert.ok(updatedBinding?.forwardedMessageIds.includes('id:msg-steer-1'))

      // 4) Single merged stream contains BOTH Part 1 from Prompt A AND Prompt B's steered reply + final usage
      const allText = collected
        .filter(c => c.type === 'text-delta')
        .map(c => c.text)
        .join('')
      assert.ok(allText.includes('Part 1 before steer.'), `Expected Prompt A text in "${allText}"`)
      assert.ok(allText.includes('Actually keep API v1 intact'), `Expected Prompt B text in "${allText}"`)
      assert.ok(collected.some(c => c.type === 'usage'), 'Expected final usage chunk from Prompt B')
      const finish = collected.at(-1)
      assert.equal(finish?.type, 'finish')
      assert.deepEqual(finish?.reason, { kind: 'stop' })
    } finally {
      disposeRouter()
      await acpSession.close()
    }
  })

  it('performs soft session/cancel without killing the subprocess and resumes seamlessly on the same session', async () => {
    const runtime = createMockSubprocessRuntime()
    const agent = new FakeAgent('sess-soft-cancel')
    const config = snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })

    const acpSession = await NativeAcpSession.start({
      runtime,
      config,
      agent,
      cwd: process.cwd(),
    })

    try {
      assert.equal(runtime.spawnCount, 1)
      const ac = new AbortController()
      const cancelChunks = []
      const run = (async () => {
        for await (const chunk of acpSession.prompt('[CANCELABLE] wait forever', ac.signal)) {
          cancelChunks.push(chunk)
        }
      })()

      await new Promise(r => setTimeout(r, 40))
      ac.abort()
      await run

      const finish = cancelChunks.at(-1)
      assert.equal(finish?.type, 'finish')
      assert.equal((finish as any).reason?.kind, 'aborted')
      const toolRecords = agent.session.events.filter(e => e.type === PLUGIN_RECORD_TYPES.toolCall)
      assert.equal((toolRecords.at(-1)?.data as { status: string }).status, 'cancelled')

      // Process MUST still be alive (NOT closed!)
      assert.ok(acpSession.process, 'Expected AcpProcess to stay alive after soft cancel')
      assert.equal(acpSession.disconnected, undefined)

      // Immediate follow-up on the SAME session succeeds without respawning
      const followUpChunks = []
      for await (const chunk of acpSession.prompt('Continue right away')) {
        followUpChunks.push(chunk)
      }
      assert.equal(runtime.spawnCount, 1)
      const followUpText = followUpChunks
        .filter(c => c.type === 'text-delta')
        .map(c => c.text)
        .join('')
      assert.ok(followUpText.includes('Continue right away'))
    } finally {
      await acpSession.close()
    }
  })

  it('retains already observed tool receipts when the DSH stream consumer stops at an abort', async () => {
    const agent = new FakeAgent('sess-aborted-consumer')
    const acp = await NativeAcpSession.start({
      runtime: createMockSubprocessRuntime(), config: snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' }),
      agent, cwd: process.cwd(),
    })
    const controller = new AbortController()
    try {
      for await (const chunk of acp.prompt('[RICH] abort after commentary', controller.signal)) {
        if (chunk.type === 'block-end' && chunk.index === 1) {
          controller.abort()
          break // the real DSH consumer closes the stream instead of pulling finish
        }
      }
      const receipts = agent.session.events.filter(e => e.type === PLUGIN_RECORD_TYPES.toolCall)
      assert.ok(receipts.length > 0)
      assert.equal((receipts[0]!.data as { toolCallId: string }).toolCallId, 'tc_edit_1')
      assert.ok(['completed', 'cancelled'].includes((receipts.at(-1)!.data as { status: string }).status))
    } finally {
      await acp.close()
    }
  })

  it('handles silent /compact without ACP_EMPTY_RESPONSE and records plugin:antigravity/command', async () => {
    const runtime = createMockSubprocessRuntime()
    const agent = new FakeAgent('sess-compact')
    const config = snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })

    const acpSession = await NativeAcpSession.start({
      runtime,
      config,
      agent,
      cwd: process.cwd(),
    })

    try {
      const chunks = []
      for await (const chunk of acpSession.prompt('/compact')) {
        chunks.push(chunk)
      }
      const finish = chunks.at(-1)
      assert.equal(finish?.type, 'finish')
      assert.deepEqual((finish as any).reason, { kind: 'stop' })

      const text = chunks
        .filter(c => c.type === 'text-delta')
        .map(c => c.text)
        .join('')
      assert.ok(text.includes('/compact completed'), `Expected synthetic compact receipt, got "${text}"`)

      const cmdEvents = agent.session.events.filter(e => e.type === PLUGIN_RECORD_TYPES.command)
      assert.ok(cmdEvents.some(e => (e.data as Record<string, unknown>).silent === true && (e.data as Record<string, unknown>).status === 'completed'))
    } finally {
      await acpSession.close()
    }
  })

  it('EventMapper separates interleaved reasoning, text, tool, text cleanly across block indices', () => {
    const mapper = new EventMapper()
    const out = [
      ...mapper.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'step 1 thought' } }),
      ...mapper.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'alpha' } }),
      ...mapper.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', kind: 'read', status: 'in_progress' }),
      ...mapper.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'beta' } }),
      ...mapper.end(),
    ]
    const ends = out.filter(c => c.type === 'block-end')
    assert.equal(ends.length, 3)
    assert.deepEqual(
      ends.map(e => (e.type === 'block-end' ? { index: e.index, block: e.block } : null)),
      [
        { index: 0, block: { type: 'reasoning', text: 'step 1 thought' } },
        { index: 1, block: { type: 'text', text: 'alpha' } },
        { index: 2, block: { type: 'text', text: 'beta' } },
      ],
    )
  })
})
