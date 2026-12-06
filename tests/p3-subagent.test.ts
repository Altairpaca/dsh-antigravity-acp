import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AntigravityAdapter } from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, parseSubagentRoleRoutes, resolveConfig, snapshotConfig } from '../src/host/config.ts'
import { openSubagentMcpBridge } from '../src/host/subagent/mcp-bridge.ts'
import {
  AntigravityContinuableSubagentProvider,
  AntigravityOneShotSubagentProvider,
  registerAntigravitySubagentProviders,
} from '../src/host/subagent/provider.ts'
import { PLUGIN_RECORD_TYPES, PROVIDER_ID } from '../src/shared/constants.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

describe('P3: Bidirectional subagent architecture (DSH -> Antigravity & Antigravity -> DSH)', () => {
  it('registers both one-shot and continuable Antigravity subagent providers and executes both modes', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const parentAgent = new FakeAgent('parent-sess-p3')
    ctx.agents.register(parentAgent)

    const config = snapshotConfig({
      ...DEFAULT_CONFIG,
      binaryPath: 'mock-agy',
      subagentDefaultMode: 'one-shot',
    })

    const dispose = registerAntigravitySubagentProviders({
      subagents: ctx.subagents,
      config,
      runtime,
      defaultModel: 'gemini-3-pro',
      getParentSession: id => ctx.agents.get(id)?.session,
    })

    try {
      const primary = ctx.subagents.providers.get(PROVIDER_ID)
      const secondary = ctx.subagents.providers.get(`${PROVIDER_ID}-continuable`)
      assert.ok(primary instanceof AntigravityOneShotSubagentProvider)
      assert.ok(secondary instanceof AntigravityContinuableSubagentProvider)

      // 1) Execute one-shot subagent run
      const ac = new AbortController()
      const run = await primary.start({
        cwd: process.cwd(),
        prompt: [{ type: 'text', text: 'Summarize architecture' }],
        signal: ac.signal,
        parent: parentAgent,
      } as any)

      assert.ok(String(run.id).startsWith('agy-sub-'))
      const result = await run.result
      assert.equal(result.stopReason, 'completed')
      assert.ok(
        result.output.some(b => b.type === 'text' && b.text.includes('Summarize architecture')),
        'Expected one-shot subagent text output',
      )

      // Parent session received running + completed plugin:antigravity/subagent records
      const subRecords = parentAgent.session.events.filter(e => e.type === PLUGIN_RECORD_TYPES.subagent)
      assert.equal(subRecords.length, 2)
      assert.equal((subRecords[0]!.data as Record<string, unknown>).status, 'running')
      assert.equal((subRecords[1]!.data as Record<string, unknown>).status, 'completed')

      // 2) Verify continuable provider contract for DSH SubagentManager tree UI
      assert.deepEqual(secondary.agentRouteDefaults, { provider: PROVIDER_ID, model: 'gemini-3-pro' })
      assert.equal(secondary.capabilities.agentOptions, true)
      const contSpec = await secondary.prepareContinuable({} as any)
      assert.deepEqual(contSpec.seed, [])
    } finally {
      dispose()
    }
  })

  it('routes Antigravity -> DSH multi-role subagents over loopback MCP returning pure structured JSON', async () => {
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const store = new MemoryBindingStore()
    const agent = new FakeAgent('sess-p3-bridge')
    ctx.agents.register(agent)

    const config = resolveConfig({
      ...DEFAULT_CONFIG,
      binaryPath: 'mock-agy',
      subagentRoute: 'deepseek/deepseek-chat',
      subagentRoleRoutes: {
        researcher: 'openai/gpt-5@medium',
        reviewer: 'anthropic/claude-sonnet-4@high',
      },
    })

    const routes = parseSubagentRoleRoutes(config)
    const bridge = await openSubagentMcpBridge({ ctx, agent, routes })

    const adapter = new AntigravityAdapter(config, ctx as any, store, {
      hooks: {
        createBridges: async () => [bridge],
      },
    })

    try {
      // 1) Unauthorized HTTP request to MCP bridge MUST fail with 401
      const unauthRes = await fetch(bridge.mcpServer.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      assert.equal(unauthRes.status, 401)

      // 2) Call start_subagent(role: "researcher") from inside agy acp via MCP
      const callPayload = JSON.stringify({
        serverName: 'dsh-subagents',
        method: 'tools/call',
        params: {
          name: 'start_subagent',
          arguments: { role: 'researcher', task: 'Analyze ACP protocol', waitMs: 2000 },
        },
      })
      const chunks1 = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [{ id: 'p3-m1', role: 'user', content: `[MCP_CALL] ${callPayload}` }] as any,
      })) {
        chunks1.push(chunk)
      }

      const rawRpc = chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      const rpcResp = JSON.parse(rawRpc) as { result: { content: Array<{ text: string }> } }
      const toolJson = JSON.parse(rpcResp.result.content[0]!.text) as {
        ok: boolean
        runId: string
        role: string
        route: string
        status: string
        output: string
      }

      assert.equal(toolJson.ok, true)
      assert.equal(toolJson.role, 'researcher')
      assert.equal(toolJson.route, 'openai/gpt-5@medium')
      assert.equal(toolJson.status, 'completed')
      assert.ok(toolJson.output.includes('Analyze ACP protocol'))

      // Verify exact DSH activation spec had zero implicit prompt wrapper and exact role modelSelection
      assert.equal(ctx.subagents.activations.length, 1)
      assert.deepEqual(ctx.subagents.activations[0].agentOptions.modelSelection, {
        provider: 'openai',
        model: 'gpt-5',
        reasoningEffort: 'medium',
      })
      assert.deepEqual(ctx.subagents.activations[0].prompt, [{ type: 'text', text: 'Analyze ACP protocol' }])

      // Verify parent session persisted plugin:antigravity/subagent records
      const subCards = agent.session.events.filter(e => e.type === PLUGIN_RECORD_TYPES.subagent)
      assert.ok(subCards.length >= 2)
      assert.equal((subCards.at(-1)!.data as Record<string, unknown>).route, 'openai/gpt-5@medium')

      // 3) Follow-up via send_subagent_message
      const sendPayload = JSON.stringify({
        serverName: 'dsh-subagents',
        method: 'tools/call',
        params: {
          name: 'send_subagent_message',
          arguments: { runId: toolJson.runId, message: 'Double check edge cases' },
        },
      })
      const chunks2 = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [
          { id: 'p3-m1', role: 'user', content: `[MCP_CALL] ${callPayload}` },
          { id: 'p3-m2', role: 'user', content: `[MCP_CALL] ${sendPayload}` },
        ] as any,
      })) {
        chunks2.push(chunk)
      }
      const rpcResp2 = JSON.parse(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''))
      const sendJson = JSON.parse(rpcResp2.result.content[0].text)
      assert.equal(sendJson.ok, true)
      assert.equal(sendJson.runId, toolJson.runId)
    } finally {
      await adapter.dispose()
      await bridge.close()
    }
  })
})
