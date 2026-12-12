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
      // DSH 0.3.0: providers declare `continuable` and the manager creates the
      // child (no prepareContinuable()/seed contract any more).
      assert.equal((secondary as { continuable?: true }).continuable, true)
      assert.equal(secondary.inheritsParentContext, false)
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

      // Drive agy turns one message at a time; each `[MCP_CALL]` prompt makes the
      // mock ACP child call the loopback bridge and stream the JSON result back.
      const messages: Array<{ id: string; role: 'user'; content: string }> = []
      const callBridge = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
        messages.push({
          id: `p3-m${messages.length + 1}`,
          role: 'user',
          content: `[MCP_CALL] ${JSON.stringify({
            serverName: 'dsh-subagents',
            method: 'tools/call',
            params: { name, arguments: args },
          })}`,
        })
        const chunks: any[] = []
        for await (const chunk of adapter.stream({
          provider: PROVIDER_ID,
          model: 'gemini-3-pro',
          sessionId: agent.id as any,
          messages: messages as any,
        })) {
          chunks.push(chunk)
        }
        const raw = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
        const rpc = JSON.parse(raw) as { result: { content: Array<{ text: string }> } }
        return JSON.parse(rpc.result.content[0]!.text) as Record<string, any>
      }

      // 2) Call start_subagent(role: "researcher") from inside agy acp via MCP
      const toolJson = await callBridge('start_subagent', {
        role: 'researcher',
        task: 'Analyze ACP protocol',
        waitMs: 2000,
      })

      assert.equal(toolJson.ok, true)
      assert.equal(toolJson.role, 'researcher')
      assert.equal(toolJson.route, 'openai/gpt-5@medium')
      assert.equal(toolJson.status, 'completed')
      assert.ok(toolJson.output.includes('Analyze ACP protocol'))

      // The AGY -> DSH bridge must request a caller-delivered spawn activation
      // with a flat host-agent route (dsh-subagent 0.2.2-rc.5 contract), never a
      // nested `modelSelection`.
      assert.equal(ctx.subagents.activations.length, 1)
      const activation = ctx.subagents.activations[0]
      assert.equal(activation.provider, 'spawn')
      assert.equal(activation.label, 'agy:researcher')
      assert.equal(activation.delivery, 'caller')
      assert.equal(activation.maxDepth, 1)
      assert.ok(activation.signal instanceof AbortSignal)
      assert.equal(activation.parent, agent)
      assert.deepEqual(activation.agentOptions, { provider: 'openai', model: 'gpt-5', reasoningEffort: 'medium' })
      assert.equal('modelSelection' in activation.agentOptions, false)
      assert.deepEqual(activation.prompt, [{ type: 'text', text: 'Analyze ACP protocol' }])
      // runId is the real activation identity (`SubagentActivation.childId`), never "undefined".
      assert.equal(toolJson.runId, 'sub_run_1')

      // Verify parent session persisted plugin:antigravity/subagent records
      const subCards = agent.session.events.filter(e => e.type === PLUGIN_RECORD_TYPES.subagent)
      assert.ok(subCards.length >= 2)
      assert.equal((subCards.at(-1)!.data as Record<string, unknown>).route, 'openai/gpt-5@medium')

      // 3) A second delegation is tracked under its own childId and must not
      //    overwrite the first one.
      const secondJson = await callBridge('start_subagent', {
        role: 'reviewer',
        task: 'Review the plan',
        waitMs: 2000,
      })
      assert.equal(secondJson.ok, true)
      assert.equal(secondJson.runId, 'sub_run_2')
      assert.notEqual(secondJson.runId, toolJson.runId)
      assert.equal(secondJson.role, 'reviewer')
      assert.equal(secondJson.route, 'anthropic/claude-sonnet-4@high')
      assert.equal(ctx.subagents.activations.length, 2)
      assert.deepEqual(ctx.subagents.activations[1].agentOptions, {
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        reasoningEffort: 'high',
      })
      assert.equal(ctx.subagents.activations[1].label, 'agy:reviewer')

      const allStatus = await callBridge('subagent_status', {})
      assert.equal(allStatus.ok, true)
      assert.deepEqual(allStatus.runs.map((run: { runId: string }) => run.runId), ['sub_run_1', 'sub_run_2'])
      assert.deepEqual(allStatus.runs.map((run: { role: string }) => run.role), ['researcher', 'reviewer'])
      assert.deepEqual(allStatus.runs.map((run: { status: string }) => run.status), ['completed', 'completed'])

      const oneStatus = await callBridge('subagent_status', { runId: secondJson.runId })
      assert.equal(oneStatus.role, 'reviewer')

      // 4) Follow-up via send_subagent_message addresses the first child only.
      const sendJson = await callBridge('send_subagent_message', {
        runId: toolJson.runId,
        message: 'Double check edge cases',
      })
      assert.equal(sendJson.ok, true)
      assert.equal(sendJson.runId, toolJson.runId)
      assert.equal(sendJson.role, 'researcher')
    } finally {
      await adapter.dispose()
      await bridge.close()
    }
  })
})
