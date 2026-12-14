import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { describe, it } from 'node:test'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, snapshotConfig } from '../src/host/config.ts'
import { analyzePendingMessages, type AcpPromptBlock } from '../src/host/model-utils.ts'
import { NativeAcpSession } from '../src/host/native-session.ts'
import { installSteerRouter } from '../src/host/steer-router.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

function teamMessage(id: string, withImage = false) {
  return {
    id,
    role: 'user',
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent-session' },
    content: [
      { type: 'text', text: 'Agent lead sent a message: ' },
      { type: 'text', text: `Please verify ${id}.` },
      // DSH 0.3.0 image blocks carry one durable attachment reference.
      ...(withImage
        ? [{
            type: 'image',
            attachment: { attachmentId: 'attachment', mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
          }]
        : []),
    ],
  }
}

/**
 * DSH's own settlement notice: a different source kind from `agent-message`,
 * and the only message a parent gets when a child finishes by itself.
 */
function settledMessage(id: string) {
  return {
    id,
    role: 'user',
    source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent reviewer finished.',
      stopReason: 'completed', senderSessionId: 'child-session' },
    content: [
      { type: 'text', text: 'Background subagent reviewer finished and will do no further work unless you send it more.' },
      { type: 'text', text: 'Its closing message:' },
      { type: 'text', text: 'The diff is clean.' },
    ],
  }
}

async function fixture() {
  const ctx = createFakeContext()
  const agent = new FakeAgent('team-child')
  ctx.agents.register(agent)
  const store = new MemoryBindingStore()
  await store.put(agent.id, { agySessionId: 'agy-team-child', cwd: process.cwd(), forwardedMessageIds: [] })
  const sent: Array<{ input: string | readonly AcpPromptBlock[]; turn: object | undefined }> = []
  const forwarded: string[] = []
  let acceptsSteer = true
  const session = {
    promptCapabilities: { image: true, audio: false, embeddedContext: false },
    steerTurnToken: {} as object | undefined,
    steer(input: string | readonly AcpPromptBlock[], turn?: object) {
      if (!acceptsSteer) return false
      sent.push({ input, turn })
      return true
    },
  }
  const dispose = installSteerRouter({
    ctx,
    getActiveSession: () => session,
    recordForwardedMessage: (_id, key) => { forwarded.push(key) },
    forwardAgentMessages: true,
    store,
  })
  return { ctx, agent, session, sent, forwarded, store, dispose, decline: () => { acceptsSteer = false } }
}

function claimAtNormalBoundary(agent: FakeAgent, forwarded: readonly string[], queued: typeof agent.inbox.nextStep) {
  // rc.5 claims pending input at its next step and surfaces the original
  // message; the normal adapter analyzes exactly those committed identities.
  const original = queued.shift()
  assert.ok(original, 'expected an original pending message, not a synthesized retry')
  agent.session.append('user/message', original, { surfaceOp: 'append' })
  return analyzePendingMessages([original], new Set(forwarded), { forwardAgentMessages: true }).pendingHuman
}

function delayImageRead(ctx: ReturnType<typeof createFakeContext>) {
  const reading = Promise.withResolvers<void>()
  const result = Promise.withResolvers<{ data: Uint8Array }>()
  ctx.setService('attachments', { readImage: () => {
    reading.resolve()
    return result.promise
  } })
  return { reading: reading.promise, finish: () => result.resolve({ data: new Uint8Array([1]) }) }
}

describe('steer handoff from the native DSH team inbox', () => {
  it('sends busy next-step messages once, preserves sender and writes both watermarks', async t => {
    const f = await fixture()
    t.after(f.dispose)
    const turn = f.session.steerTurnToken
    const first = teamMessage('first')
    const second = teamMessage('second')
    f.agent.steer(first)
    f.agent.steer(second)
    await setImmediate()

    assert.deepEqual(f.sent.map(call => call.turn), [turn, turn])
    assert.match(JSON.stringify(f.sent[0]!.input), /Agent lead sent a message:/)
    assert.deepEqual(f.agent.inbox.nextStep, [])
    assert.deepEqual(f.agent.session.events.map(event => [event.type, event.data, event.surfaceOp]), [
      ['user/message', first, 'append'],
      ['user/message', second, 'append'],
    ])
    assert.deepEqual(f.forwarded, ['id:first', 'id:second'])
    assert.deepEqual((await f.store.get(f.agent.id))?.forwardedMessageIds, f.forwarded)
    assert.deepEqual(analyzePendingMessages([first, second], new Set(f.forwarded), { forwardAgentMessages: true }).pendingHuman, [])
  })

  it('leaves idle steers and busy explicitly queued follow-ups to the DSH driver', async t => {
    const f = await fixture()
    t.after(f.dispose)
    f.session.steerTurnToken = undefined
    const idle = teamMessage('idle')
    f.agent.steer(idle)
    f.session.steerTurnToken = {}
    const followup = teamMessage('queued-next-turn')
    f.agent.inbox.append('next-turn', followup)
    await setImmediate()
    assert.deepEqual(f.sent, [])
    assert.deepEqual(f.forwarded, [])
    assert.deepEqual(f.agent.session.events, [])
    assert.equal(claimAtNormalBoundary(f.agent, f.forwarded, f.agent.inbox.nextStep)[0]?.message, idle)
    assert.equal(claimAtNormalBoundary(f.agent, f.forwarded, f.agent.inbox.nextTurn)[0]?.message, followup)
  })

  for (const nextTurn of [false, true]) {
    it(`leaves the original steer queued when the old turn ends${nextTurn ? ' and the same session enters another ACP turn' : ''}`, async t => {
      const f = await fixture()
      t.after(f.dispose)
      const attachment = delayImageRead(f.ctx)
      const message = teamMessage('slow-preparation', true)
      f.agent.steer(message)
      await attachment.reading
      assert.deepEqual(f.agent.inbox.nextStep, [message])
      f.session.steerTurnToken = nextTurn ? {} : undefined
      attachment.finish()
      await setImmediate()
      assert.deepEqual(f.sent, [])
      assert.deepEqual(f.forwarded, [])
      assert.deepEqual(f.agent.session.events, [])
      assert.deepEqual((await f.store.get(f.agent.id))?.forwardedMessageIds, [])
      assert.equal(claimAtNormalBoundary(f.agent, f.forwarded, f.agent.inbox.nextStep)[0]?.message, message)
    })
  }

  it('does not send a message after DSH has already claimed it or the router has unloaded', async () => {
    for (const claimed of [false, true]) {
      const f = await fixture()
      const attachment = delayImageRead(f.ctx)
      const message = teamMessage('slow', true)
      f.agent.steer(message)
      await attachment.reading
      if (claimed) claimAtNormalBoundary(f.agent, f.forwarded, f.agent.inbox.nextStep)
      else f.dispose()
      attachment.finish()
      await setImmediate()
      assert.deepEqual(f.sent, [])
      assert.deepEqual(f.forwarded, [])
      assert.deepEqual(f.agent.inbox.nextStep, claimed ? [] : [message])
      if (claimed) f.dispose()
    }
  })

  it('preserves input after attachment preparation fails or ACP explicitly refuses before dispatch', async t => {
    const f = await fixture()
    t.after(f.dispose)
    // There is no attachments service: block preparation rejects before dispatch.
    const attachment = teamMessage('missing-attachment', true)
    f.agent.steer(attachment)
    await setImmediate()
    assert.deepEqual(f.sent, [])
    assert.equal(claimAtNormalBoundary(f.agent, f.forwarded, f.agent.inbox.nextStep)[0]?.message, attachment)

    f.decline()
    const declined = teamMessage('explicitly-unsent')
    f.agent.steer(declined)
    await setImmediate()
    assert.deepEqual(f.sent, [])
    assert.deepEqual(f.forwarded, [])
    assert.deepEqual((await f.store.get(f.agent.id))?.forwardedMessageIds, [])
    assert.equal(claimAtNormalBoundary(f.agent, f.forwarded, f.agent.inbox.nextStep)[0]?.message, declined)
  })

  it('leaves late input queued while the real ACP stream is yielding its final usage', async t => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const agent = new FakeAgent('final-usage')
    ctx.agents.register(agent)
    const session = await NativeAcpSession.start({
      runtime,
      config: snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' }),
      agent,
      cwd: process.cwd(),
    })
    t.after(() => session.close())
    const forwarded: string[] = []
    t.after(installSteerRouter({
      ctx,
      getActiveSession: () => session,
      recordForwardedMessage: (_id, key) => { forwarded.push(key) },
      forwardAgentMessages: true,
      store: new MemoryBindingStore(),
    }))

    const old = session.prompt('finish with usage')
    let part = await old.next()
    // Context-window usage notifications can also stream before the response;
    // the settled turn's final sample is the usage chunk that arrives once the
    // ACP RPC has resolved (steerTurnToken is cleared at settlement).
    while (!part.done && !(part.value.type === 'usage' && session.steerTurnToken === undefined)) part = await old.next()
    assert.equal(part.value?.type, 'usage')
    assert.equal(session.steerTurnToken, undefined, 'settled ACP RPC is no longer steerable even before the stream ends')
    const message = teamMessage('during-final-usage')
    agent.steer(message)
    await setImmediate()
    assert.deepEqual(agent.inbox.nextStep, [message])
    assert.deepEqual(forwarded, [])
    assert.deepEqual(agent.session.events.filter(event => event.type === 'user/message'), [])
    while (!(await old.next()).done) { /* drain the settled stream */ }
  })

  it('does not replay a dispatched steer after an ambiguous ACP failure', async t => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const agent = new FakeAgent('ambiguous-acp')
    ctx.agents.register(agent)
    const store = new MemoryBindingStore()
    const session = await NativeAcpSession.start({
      runtime,
      config: snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' }),
      agent,
      cwd: process.cwd(),
    })
    t.after(() => session.close())
    await store.put(agent.id, { agySessionId: session.sessionId, cwd: process.cwd(), forwardedMessageIds: [] })
    const initial = Promise.withResolvers<{ stopReason: string }>()
    const rpcCalls: unknown[] = []
    session.process!.prompt = async (_sessionId, input) => {
      rpcCalls.push(input)
      if (rpcCalls.length === 1) return initial.promise
      throw new Error('connection failed after request may have been sent')
    }
    const forwarded: string[] = []
    const dispose = installSteerRouter({
      ctx,
      getActiveSession: () => session,
      recordForwardedMessage: (_id, key) => { forwarded.push(key) },
      forwardAgentMessages: true,
      store,
    })
    t.after(dispose)
    const stream = (async () => {
      for await (const _ of session.prompt('old prompt')) { /* drain the old turn */ }
    })()
    const failedTurn = assert.rejects(stream, /connection failed after request may have been sent/)
    assert.equal(rpcCalls.length, 1)
    const message = teamMessage('accepted-by-transport')
    agent.steer(message)
    await setImmediate()
    initial.resolve({ stopReason: 'end_turn' })
    await failedTurn

    assert.equal(rpcCalls.length, 2, 'one normal prompt plus one attempted steer, no retries')
    assert.deepEqual(agent.inbox.nextStep, [])
    assert.deepEqual(agent.session.events.filter(event => event.type === 'user/message').map(event => event.data), [message])
    assert.deepEqual(forwarded, ['id:accepted-by-transport'])
    assert.deepEqual((await store.get(agent.id))?.forwardedMessageIds, forwarded)
  })

  it('forwards a settled-teammate notice as an AGY-visible prompt when enabled', async t => {
    const f = await fixture()
    t.after(f.dispose)
    const notice = settledMessage('settled-1')
    f.agent.steer(notice)
    await setImmediate()

    assert.equal(f.sent.length, 1, 'the completion notice must reach the running ACP turn')
    const text = JSON.stringify(f.sent[0]!.input)
    assert.match(text, /\[DSH subagent finished\]/)
    assert.match(text, /The diff is clean\./)
    assert.deepEqual(f.forwarded, ['id:settled-1'])
    assert.deepEqual(f.agent.inbox.nextStep, [])
  })

  it('keeps settled notices out of AGY when agent-message forwarding is off', async t => {
    const f = await fixture()
    t.after(f.dispose)
    f.dispose()
    const forwarded: string[] = []
    const dispose = installSteerRouter({
      ctx: f.ctx,
      getActiveSession: () => f.session,
      recordForwardedMessage: (_id, key) => { forwarded.push(key) },
      forwardAgentMessages: false,
      store: f.store,
    })
    t.after(dispose)
    const notice = settledMessage('settled-2')
    f.agent.steer(notice)
    await setImmediate()
    assert.deepEqual(f.sent, [], 'the switch still governs teammate traffic')
    assert.deepEqual(forwarded, [])
    assert.deepEqual(f.agent.inbox.nextStep, [notice])
  })
})
