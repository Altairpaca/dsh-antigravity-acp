import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { EffectivePermission } from '../../shared/types.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  assertUsableCwd,
  type ContinuableCreateRequest,
  type ContinuableCreateSpec,
  type ResolvedSubagentStartRequest,
  type SubagentCapabilities,
  type SubagentProvider,
  type SubagentResult,
  type SubagentRun,
  type SubagentStopReason,
} from '@deepseek-ai/dsh-subagent'
import { PLUGIN_RECORD_TYPES, PROVIDER_ID } from '../../shared/constants.ts'
import type { SubprocessRuntimeLike } from '../acp-process.ts'
import { snapshotConfig, type AntigravityConfig } from '../config.ts'
import { emitPluginRecord, type SessionLogTarget } from '../event-mapper.ts'
import { NativeAcpSession } from '../native-session.ts'

export interface AntigravitySubagentProviderOptions {
  readonly name?: string
  readonly mode: 'one-shot' | 'continuable'
  readonly config: AntigravityConfig
  readonly runtime: SubprocessRuntimeLike
  readonly defaultModel?: string
  readonly getParentSession?: (parentId: string) => SessionLogTarget | undefined
  /** Resolve the caller conversation's permission plan for the child ACP session. */
  readonly resolvePermission?: (parent: unknown) => EffectivePermission | undefined
  readonly onError?: (error: Error, stopReason: SubagentStopReason) => void
}

function extractTextBlocks(prompt: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of prompt) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text)
    }
  }
  const joined = parts.join('\n').trim()
  if (!joined) {
    throw new Error('subagent-antigravity: subagent prompt must contain non-empty text.')
  }
  return joined
}

function mapFinishToSubagentStop(kind: string): SubagentStopReason {
  switch (kind) {
    case 'stop':
      return 'completed'
    case 'aborted':
      return 'aborted'
    case 'max-tokens':
      return 'max-tokens'
    case 'error':
      return 'error'
    default:
      return 'completed'
  }
}

/**
 * One-shot external Antigravity subagent provider (`agy acp`).
 * Follows `@deepseek-ai/dsh-subagent-codex` lifecycle guarantees:
 * - Validates cwd via `assertUsableCwd`
 * - Publishes `SubagentRun` ONLY after `initialize` + `session/new` succeed
 * - Streams prompt in an isolated child process with non-interactive safety
 * - Flattens post-publication errors into `SubagentResult` and disposes cleanly
 */
export class AntigravityOneShotSubagentProvider implements SubagentProvider {
  readonly name: string
  // This backend applies an explicit provider/model/effort onto its own ACP
  // session, so it does support start-time agentOptions even though it has no
  // local DSH Agent, preset selection, output schema, or depth cap.
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    agentPreset: false,
    outputSchema: false,
    depthLimit: false,
  }
  readonly inheritsParentContext = false
  private readonly options: AntigravitySubagentProviderOptions

  constructor(options: AntigravitySubagentProviderOptions) {
    this.name = options.name ?? PROVIDER_ID
    this.options = options
  }

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const cwd = assertUsableCwd('subagent-antigravity', 'child cwd', request.cwd)
    if (request.signal.aborted) {
      throw new Error('subagent-antigravity: request was aborted before startup')
    }
    const promptText = extractTextBlocks(request.prompt)
    const config = snapshotConfig(this.options.config)

    // Publish ONLY after official agy acp initialize + session/new succeed
    const permission = this.options.resolvePermission?.(request.parent)
    const childSession = await NativeAcpSession.start({
      runtime: this.options.runtime,
      config,
      cwd,
      ...(permission ? { permission } : {}),
    })

    // Per-delegation model wins over the profile default; an invalid or
    // unavailable route fails the run instead of silently using another model.
    const requested = request.agentOptions as { model?: string; reasoningEffort?: string } | undefined
    const model = requested?.model ?? this.options.defaultModel
    if (model) {
      await childSession.applySelection(model, requested?.reasoningEffort).catch(error => {
        throw new Error(`subagent-antigravity: requested model "${model}" is unavailable: ${error instanceof Error ? error.message : String(error)}`)
      })
    }

    const runId = brandString<SessionId>(`agy-sub-${randomUUID()}`)
    const parentId = (request as unknown as { parent?: { id?: string } }).parent?.id
    const parentSession = parentId ? this.options.getParentSession?.(parentId) : undefined

    emitPluginRecord(parentSession, PLUGIN_RECORD_TYPES.subagent, {
      turn: 1,
      step: 1,
      runId: String(runId),
      provider: this.name,
      mode: 'one-shot',
      status: 'running',
      updatedAt: Date.now(),
    })

    let disposed = false
    const dispose = async (): Promise<void> => {
      if (disposed) return
      disposed = true
      await childSession.close()
    }

    const resultPromise: Promise<SubagentResult> = (async () => {
      const textParts: string[] = []
      let stopReason: SubagentStopReason = 'completed'
      let diagnostic: string | undefined

      try {
        for await (const chunk of childSession.prompt(promptText, request.signal)) {
          if (chunk.type === 'text-delta') {
            textParts.push(chunk.text)
          } else if (chunk.type === 'finish') {
            stopReason = mapFinishToSubagentStop(chunk.reason.kind)
            if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
              diagnostic = chunk.reason.failure.message
            }
          }
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        stopReason = request.signal.aborted ? 'aborted' : 'error'
        diagnostic = err.message
        this.options.onError?.(err, stopReason)
      } finally {
        await dispose()
      }

      const finalText = textParts.join('').trim()
      const output: ContentBlock[] = finalText ? [{ type: 'text', text: finalText }] : []

      emitPluginRecord(parentSession, PLUGIN_RECORD_TYPES.subagent, {
        turn: 1,
        step: 1,
        runId: String(runId),
        provider: this.name,
        mode: 'one-shot',
        status: stopReason === 'completed' ? 'completed' : stopReason === 'aborted' ? 'aborted' : 'failed',
        ...(finalText ? { summary: finalText.slice(0, 1000) } : {}),
        ...(diagnostic ? { error: diagnostic } : {}),
        updatedAt: Date.now(),
      })

      return {
        output,
        stopReason,
        ...(diagnostic ? { diagnostic } : {}),
      }
    })()

    return {
      id: runId as SessionId,
      result: resultPromise,
      dispose,
    }
  }
}

/**
 * Continuable Antigravity subagent provider.
 * Integrates with DSH's `SubagentManager.startLocal` so the child runs as a
 * full DSH `Agent` + `Session` using `AntigravityAdapter`, appearing natively
 * in the DSH subagent tree UI and supporting multi-turn `sendMessage` & resume.
 */
export class AntigravityContinuableSubagentProvider implements SubagentProvider {
  readonly name: string
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    agentPreset: true,
    outputSchema: false,
    depthLimit: true,
  }
  readonly inheritsParentContext = false
  readonly agentRouteDefaults: Readonly<{ provider: string; model: string }>

  constructor(options: AntigravitySubagentProviderOptions) {
    this.name = options.name ?? PROVIDER_ID
    this.agentRouteDefaults = Object.freeze({
      provider: PROVIDER_ID,
      model: options.defaultModel || 'gemini-3-pro',
    })
  }

  async prepareContinuable(_request: ContinuableCreateRequest): Promise<ContinuableCreateSpec> {
    // No inherited parent messages: child gets a clean Antigravity-bound Session
    // with agentRouteDefaults routing straight to `antigravity/<defaultModel>`.
    return { seed: [] }
  }
}

export interface SubagentRegistryLike {
  registerProvider(provider: SubagentProvider): () => void
}

/**
 * Register Antigravity subagent providers on `ctx.subagents`:
 * - Primary `'antigravity'` uses `config.subagentDefaultMode` (`one-shot` or `continuable`)
 * - Companion `'antigravity-continuable'` or `'antigravity-oneshot'` exposes the alternate mode
 *   so callers can explicitly choose either mode at any time.
 */
export function registerAntigravitySubagentProviders(params: {
  subagents: SubagentRegistryLike
  config: AntigravityConfig
  runtime: SubprocessRuntimeLike
  defaultModel?: string
  getParentSession?: (parentId: string) => SessionLogTarget | undefined
  resolvePermission?: (parent: unknown) => EffectivePermission | undefined
  onError?: (error: Error, stopReason: SubagentStopReason) => void
}): () => void {
  const disposers: Array<() => void> = []
  const primaryMode = params.config.subagentDefaultMode
  const secondaryMode = primaryMode === 'one-shot' ? 'continuable' : 'one-shot'
  const secondaryName = secondaryMode === 'continuable' ? `${PROVIDER_ID}-continuable` : `${PROVIDER_ID}-oneshot`

  const buildProvider = (name: string, mode: 'one-shot' | 'continuable'): SubagentProvider => {
    const opts: AntigravitySubagentProviderOptions = {
      name,
      mode,
      config: params.config,
      runtime: params.runtime,
      defaultModel: params.defaultModel,
      getParentSession: params.getParentSession,
      resolvePermission: params.resolvePermission,
      onError: params.onError,
    }
    return mode === 'continuable'
      ? new AntigravityContinuableSubagentProvider(opts)
      : new AntigravityOneShotSubagentProvider(opts)
  }

  disposers.push(params.subagents.registerProvider(buildProvider(PROVIDER_ID, primaryMode)))
  disposers.push(params.subagents.registerProvider(buildProvider(secondaryName, secondaryMode)))

  return () => {
    for (const d of disposers) d()
  }
}
