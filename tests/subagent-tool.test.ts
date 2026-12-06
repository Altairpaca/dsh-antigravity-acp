import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DEFAULT_CONFIG, snapshotConfig } from '../src/host/config.ts'
import { registerAntigravitySubagentTool, type SubagentStarterLike } from '../src/host/subagent/tool.ts'
import { PROVIDER_ID } from '../src/shared/constants.ts'
import { createFakeContext, FakeAgent, type FakeToolsRegistry } from './helpers/fake-dsh.ts'

const TOOL = 'subagent_antigravity'

function setup(options: { models?: string[]; oneShotProvider?: string } = {}) {
  const ctx = createFakeContext({ tools: true })
  const agent = new FakeAgent('tool-parent')
  ctx.agents.register(agent)
  const config = snapshotConfig({ ...DEFAULT_CONFIG, subagentModels: options.models ?? ['gemini-3-pro'] })
  const tools = ctx.get('tools') as unknown as FakeToolsRegistry
  const dispose = registerAntigravitySubagentTool({
    tools: tools as never,
    subagents: ctx.subagents as unknown as SubagentStarterLike,
    config,
    ...(options.oneShotProvider ? { oneShotProvider: options.oneShotProvider } : {}),
  })
  const definition = tools.get(TOOL)
  const execute = (
    args: Record<string, unknown>,
    execAgent: FakeAgent | null = agent,
    signal = new AbortController().signal,
  ): Promise<any> => definition.execute(args, { agent: execAgent, signal } as never)
  return { ctx, agent, config, tools, dispose, definition, execute }
}

describe('subagent_antigravity: registration', () => {
  it('registers one model-facing tool with the documented schema and disposes cleanly', () => {
    const { definition, tools, dispose } = setup()
    assert.equal(definition.name, TOOL)
    assert.match(definition.description, /Antigravity/)
    assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['cwd', 'label', 'model', 'prompt'])
    assert.deepEqual(definition.parameters.required, ['prompt'])
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(definition.output.schema.required, ['status', 'output', 'model'])
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.output.render, 'function')

    dispose()
    assert.equal(tools.get(TOOL), undefined)
  })

  it('renders output text and falls back to the status when the child said nothing', () => {
    const { definition } = setup()
    assert.deepEqual(
      definition.output.render({}, { status: 'completed', output: 'answer text', model: 'gemini-3-pro' }),
      [{ type: 'text', text: 'answer text' }],
    )
    assert.equal(
      definition.output.render({}, { status: 'error', output: '', model: 'gemini-3-pro' })[0].text,
      'Antigravity subagent finished with status error.',
    )
  })
})

describe('subagent_antigravity: model whitelist', () => {
  it('rejects a model that is not enabled and names the enabled ones', async () => {
    const { ctx, execute } = setup({ models: ['gemini-3-pro', 'gemini-3-flash'] })
    await assert.rejects(execute({ prompt: 'task', model: 'gemini-9-pro' }), /model "gemini-9-pro" is not enabled/)
    await assert.rejects(execute({ prompt: 'task', model: 'gemini-9-pro' }), /gemini-3-pro, gemini-3-flash/)
    assert.equal(ctx.subagents.activations.length, 0)
  })

  it('refuses to start when no model is enabled', async () => {
    for (const models of [[], ['  ', '']]) {
      const { ctx, execute } = setup({ models })
      await assert.rejects(execute({ prompt: 'task' }), /no Antigravity subagent models are enabled/)
      assert.equal(ctx.subagents.activations.length, 0)
    }
  })

  it('defaults to the first enabled model and trims/deduplicates the list', async () => {
    const { ctx, execute } = setup({ models: [' gemini-3-pro ', 'gemini-3-pro', 'gemini-3-flash'] })
    await execute({ prompt: 'task' })
    assert.deepEqual(ctx.subagents.activations[0].agentOptions, { provider: PROVIDER_ID, model: 'gemini-3-pro' })

    await execute({ prompt: 'task', model: 'gemini-3-flash' })
    assert.deepEqual(ctx.subagents.activations[1].agentOptions, { provider: PROVIDER_ID, model: 'gemini-3-flash' })

    // A whitespace-only model behaves like an omitted one.
    await execute({ prompt: 'task', model: '   ' })
    assert.deepEqual(ctx.subagents.activations[2].agentOptions, { provider: PROVIDER_ID, model: 'gemini-3-pro' })
  })

  it('reads the enabled list per call instead of caching it at registration time', async () => {
    const { config, ctx, execute } = setup({ models: ['gemini-3-pro'] })
    config.subagentModels.push('gemini-3-flash')
    await execute({ prompt: 'task', model: 'gemini-3-flash' })
    assert.deepEqual(ctx.subagents.activations[0].agentOptions, { provider: PROVIDER_ID, model: 'gemini-3-flash' })
  })
})

describe('subagent_antigravity: activation spec', () => {
  it('starts a flat host-agent activation with label, caller-independent defaults and the exec signal', async () => {
    const { ctx, agent, execute } = setup({ models: ['gemini-3-pro', 'gemini-3-flash'] })
    const signal = new AbortController().signal
    const result = await execute({ prompt: '  summarize the repo  ' }, agent, signal)

    assert.equal(ctx.subagents.activations.length, 1)
    const activation = ctx.subagents.activations[0]
    assert.equal(activation.provider, `${PROVIDER_ID}-oneshot`)
    assert.equal(activation.parent, agent)
    assert.deepEqual(activation.prompt, [{ type: 'text', text: 'summarize the repo' }])
    assert.equal(activation.label, PROVIDER_ID)
    assert.equal(activation.delivery, 'parent')
    assert.equal(activation.signal, signal)
    assert.equal(activation.cwd, undefined)
    assert.equal('maxDepth' in activation, false)
    // Host agent options stay flat (no nested `modelSelection`).
    assert.deepEqual(activation.agentOptions, { provider: PROVIDER_ID, model: 'gemini-3-pro' })
    assert.equal('modelSelection' in activation.agentOptions, false)

    assert.deepEqual(result, {
      status: 'completed',
      output: `Subagent result for default: ${JSON.stringify([{ type: 'text', text: 'summarize the repo' }])}`,
      model: 'gemini-3-pro',
    })
  })

  it('passes the explicit model, cwd and a trimmed/capped label', async () => {
    const { ctx, execute } = setup({ models: ['gemini-3-pro'], oneShotProvider: PROVIDER_ID })
    await execute({ prompt: 'task', model: 'gemini-3-pro', cwd: '/tmp/child-worktree', label: `  ${'x'.repeat(80)}  ` })
    const activation = ctx.subagents.activations[0]
    assert.equal(activation.provider, PROVIDER_ID)
    assert.equal(activation.cwd, '/tmp/child-worktree')
    assert.equal(activation.label, 'x'.repeat(64))
    assert.deepEqual(activation.agentOptions, { provider: PROVIDER_ID, model: 'gemini-3-pro' })
  })

  it('renders the child final text, filtering non-text blocks', async () => {
    const { ctx, execute } = setup()
    ctx.subagents.resultOverride = {
      output: [
        { type: 'reasoning', text: 'internal' },
        { type: 'text', text: ' final ' },
        { type: 'text', text: 'answer ' },
      ],
      stopReason: 'completed',
    }
    const result = await execute({ prompt: 'task' })
    assert.deepEqual(result, { status: 'completed', output: 'final answer', model: 'gemini-3-pro' })
  })

  it('maps a non-completed stop reason and disposes the activation', async () => {
    const { ctx, execute } = setup()
    ctx.subagents.resultOverride = { output: [], stopReason: 'error', diagnostic: 'backend crashed' }
    const result = await execute({ prompt: 'task' })
    assert.deepEqual(result, { status: 'error', output: '', model: 'gemini-3-pro' })
    assert.equal(ctx.subagents.disposeCount, 1)
  })

  it('disposes the activation and propagates a backend rejection', async () => {
    const { ctx, execute } = setup()
    let disposed = 0
    ctx.subagents.startActivation = async (spec: any) => {
      ctx.subagents.activations.push(spec)
      return {
        childId: 'sub_run_reject',
        name: 'agent-1',
        result: Promise.reject(new Error('backend crashed')),
        dispose: async () => {
          disposed += 1
        },
      }
    }
    await assert.rejects(execute({ prompt: 'task' }), /backend crashed/)
    assert.equal(disposed, 1)
  })
})

describe('subagent_antigravity: rejected inputs', () => {
  it('rejects an empty prompt', async () => {
    const { ctx, execute } = setup()
    for (const prompt of ['', '   ', undefined]) {
      await assert.rejects(execute(prompt === undefined ? {} : { prompt }), /prompt must be a non-empty string/)
    }
    assert.equal(ctx.subagents.activations.length, 0)
  })

  it('rejects when the caller has no agent', async () => {
    const { execute } = setup()
    await assert.rejects(execute({ prompt: 'task' }, null), /no calling agent is available/)
  })
})
