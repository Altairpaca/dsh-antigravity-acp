import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AntigravityAdapter } from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, resolveConfig } from '../src/host/config.ts'
import { PROVIDER_ID } from '../src/shared/constants.ts'
import { createFakeContext, FakeAgent } from './helpers/fake-dsh.ts'

describe('DSH 0.3.0-rc.4 session/title admission', () => {
  it('cites distinct earlier human user/message seqs and ignores injected context messages', async () => {
    const ctx = createFakeContext()
    const store = new MemoryBindingStore()
    const adapter = new AntigravityAdapter(resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' }), ctx as any, store)
    const agent = new FakeAgent('sess-title-valid')
    ctx.agents.register(agent)
    try {
      const first = agent.session.append('user/message', {
        role: 'user',
        content: [{ type: 'text', text: 'hello' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      agent.session.append('user/message', {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>injected</system-reminder>' }],
        source: { kind: 'system-reminder' },
      })
      const second = agent.session.append('user/message', {
        role: 'user',
        content: [{ type: 'text', text: 'follow-up' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })

      ;(adapter as unknown as { syncSessionTitle(a: FakeAgent, id: string, t: string): void })
        .syncSessionTitle(agent, agent.id, 'First Title')

      const titles = () => agent.session.events.filter(e => e.type === 'session/title')
      assert.equal(titles().length, 1)
      assert.deepEqual(titles()[0]!.data, {
        title: 'First Title',
        messageSeqs: [first.seq, second.seq],
        source: { kind: 'provider', provider: PROVIDER_ID },
      })
      // Same title again: no duplicate event.
      ;(adapter as unknown as { syncSessionTitle(a: FakeAgent, id: string, t: string): void })
        .syncSessionTitle(agent, agent.id, 'First Title')
      assert.equal(titles().length, 1)
      // A genuinely new title is appended citing the same human messages.
      ;(adapter as unknown as { syncSessionTitle(a: FakeAgent, id: string, t: string): void })
        .syncSessionTitle(agent, agent.id, 'Second Title')
      assert.equal(titles().length, 2)
      assert.deepEqual((titles()[1]!.data as { messageSeqs: number[] }).messageSeqs, [first.seq, second.seq])
    } finally {
      await adapter.dispose()
    }
  })

  it('never appends an invalid provider title when no human message can be cited', async () => {
    const ctx = createFakeContext()
    const store = new MemoryBindingStore()
    const adapter = new AntigravityAdapter(resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' }), ctx as any, store)
    const agent = new FakeAgent('sess-title-empty')
    ctx.agents.register(agent)
    try {
      agent.session.append('user/message', {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>only host context</system-reminder>' }],
        source: { kind: 'system-reminder' },
      })
      ;(adapter as unknown as { syncSessionTitle(a: FakeAgent, id: string, t: string): void })
        .syncSessionTitle(agent, agent.id, 'No Human')
      assert.equal(agent.session.events.filter(e => e.type === 'session/title').length, 0)
    } finally {
      await adapter.dispose()
    }
  })
})
