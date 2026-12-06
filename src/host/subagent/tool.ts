import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { PROVIDER_ID } from '../../shared/constants.ts'
import type { AntigravityConfig } from '../config.ts'
import { snapshotConfig } from '../config.ts'

/** The exact `ctx.subagents.startActivation` face this tool uses. */
export interface SubagentStarterLike {
  startActivation(spec: {
    provider: string
    parent?: Agent
    prompt: ContentBlock[]
    label: string
    delivery: 'parent' | 'caller'
    signal: AbortSignal
    cwd?: string
    agentOptions?: { provider: string; model: string; reasoningEffort?: string }
  }): Promise<{
    childId?: string
    name?: string
    result: Promise<{ output?: readonly ContentBlock[]; stopReason?: string; diagnostic?: string }>
    dispose?: () => Promise<void>
  }>
}

export interface ToolRegistryLike {
  register(definition: ToolDefinition): () => void
}

const TOOL_NAME = 'subagent_antigravity'

function allowedModels(config: AntigravityConfig): string[] {
  return [...new Set(config.subagentModels.map(model => model.trim()).filter(Boolean))]
}

function outputText(blocks: readonly ContentBlock[] | undefined): string {
  return (blocks ?? []).filter((block): block is ContentBlock & { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim()
}

/**
 * Model-facing one-shot delegation to an official `agy acp` child.
 *
 * The tool is registered only when the profile enables the Antigravity
 * subagent provider and exposes at least one model in `subagentModels`; the
 * checkbox list in Settings is therefore the single source of truth for which
 * models the model may choose. `subagentModels` is read per call, so a saved
 * change applies to the next delegation without reloading the plugin.
 */
export function registerAntigravitySubagentTool(params: {
  tools: ToolRegistryLike
  subagents: SubagentStarterLike
  config: AntigravityConfig
  /** Provider name registered as the one-shot backend. */
  oneShotProvider?: string
}): () => void {
  const definition: ToolDefinition = {
    name: TOOL_NAME,
    description:
      'Delegate one self-contained task to an official Antigravity (agy) subagent running its own ACP session. '
      + 'The child gets no inherited chat history and returns its final answer. '
      + 'Use model to pick one of the models enabled in Settings → Antigravity ACP → Subagents; '
      + 'omit it to use the first enabled model.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Complete, self-contained task for the Antigravity subagent.' },
        model: { type: 'string', description: 'Optional exact model id from the enabled subagent model list.' },
        label: { type: 'string', description: 'Short display label for the child run (default: antigravity).' },
        cwd: { type: 'string', description: 'Optional absolute child working directory; defaults to the caller directory.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          output: { type: 'string' },
          model: { type: 'string' },
        },
        required: ['status', 'output', 'model'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const record = value as Record<string, unknown>
        const text = typeof record.output === 'string' ? record.output : ''
        return [{ type: 'text', text: text || `Antigravity subagent finished with status ${String(record.status)}.` }]
      },
    },
    async execute(args, exec: ToolRunContext): Promise<unknown> {
      const input = (args ?? {}) as Record<string, unknown>
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
      if (!prompt) throw new Error('subagent_antigravity: prompt must be a non-empty string.')
      const parent = exec.agent as Agent | undefined
      if (!parent) throw new Error('subagent_antigravity: no calling agent is available.')

      const models = allowedModels(snapshotConfig(params.config))
      if (models.length === 0) {
        throw new Error('subagent_antigravity: no Antigravity subagent models are enabled. Enable models in Settings → Antigravity ACP → Subagents.')
      }
      const requested = typeof input.model === 'string' ? input.model.trim() : ''
      if (requested && !models.includes(requested)) {
        throw new Error(`subagent_antigravity: model "${requested}" is not enabled. Enabled models: ${models.join(', ')}.`)
      }
      const model = requested || models[0]!
      const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined
      const activation = await params.subagents.startActivation({
        provider: params.oneShotProvider ?? `${PROVIDER_ID}-oneshot`,
        parent,
        prompt: [{ type: 'text', text: prompt }],
        label: typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 64) : PROVIDER_ID,
        delivery: 'parent',
        signal: exec.signal,
        ...(cwd ? { cwd } : {}),
        agentOptions: { provider: PROVIDER_ID, model },
      })
      let result: Awaited<typeof activation.result>
      try {
        result = await activation.result
      } finally {
        await activation.dispose?.().catch(() => {})
      }
      const status = result.stopReason ?? 'completed'
      return {
        status,
        output: outputText(result.output),
        model,
      }
    },
  }

  return params.tools.register(definition)
}
