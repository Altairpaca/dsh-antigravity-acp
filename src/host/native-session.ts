import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  DEFAULT_CONTEXT_WINDOW,
  PLUGIN_RECORD_TYPES,
  SILENT_NATIVE_COMMANDS,
  type AcpMode,
} from '../shared/constants.ts'
import type { AcpAvailableCommand, AcpUsageSnapshot, EffectivePermission } from '../shared/types.ts'
import {
  AcpProcess,
  type AcpElicitationRequest,
  type AcpElicitationResponse,
  type AcpMcpServerSpec,
  type AcpNewSessionOptions,
  type AcpPromptResponse,
  type SubprocessRuntimeLike,
} from './acp-process.ts'
import type { AntigravityConfig } from './config.ts'
import { AntigravityError } from './errors.ts'
import { emitPluginRecord, EventMapper, finishReasonFromStop, type SessionLogTarget } from './event-mapper.ts'
import { currentModelId, findSelectOption, isAcpId, optionValues, type AcpConfigOption, type AcpPromptBlock } from './model-utils.ts'

const CANCELLED_PERMISSION = { outcome: { outcome: 'cancelled' } }
const SOFT_CANCEL_WAIT_MS = 1_500

export interface ApprovalServiceLike {
  request(req: {
    agent: unknown
    toolName: string
    callId?: string
    reason?: string
    signal?: AbortSignal
  }): Promise<string | undefined>
}

export interface UserQuestionsServiceLike {
  ask(req: {
    agent?: unknown
    questions: Array<{
      id: string
      question: string
      detail?: string
      options?: Array<{ label: string; description?: string }>
    }>
    signal?: AbortSignal
  }): Promise<{ answers?: Record<string, string | string[]> } | undefined>
}

export interface SessionBridgeLike {
  readonly mcpServer: AcpMcpServerSpec
  serverFor?(initialize: Readonly<Record<string, unknown>> | undefined): AcpMcpServerSpec
  beginPrompt?(signal?: AbortSignal): () => void
  close(): Promise<void>
}

export interface NativeSessionStartOptions {
  readonly runtime: SubprocessRuntimeLike
  readonly config: AntigravityConfig
  readonly agent?: { readonly id?: string; readonly session?: Session | SessionLogTarget }
  readonly approval?: ApprovalServiceLike
  readonly userQuestions?: UserQuestionsServiceLike
  readonly cwd: string
  readonly sessionId?: string
  readonly bridges?: readonly SessionBridgeLike[]
  readonly sessionOptions?: AcpNewSessionOptions
  readonly env?: Record<string, string>
  readonly signal?: AbortSignal
  /** Discovery observes ACP defaults without mutating the probe session. */
  readonly discoveryOnly?: boolean
  readonly onDisconnect?: (session: NativeAcpSession) => void
  readonly onUsageUpdate?: (usage: AcpUsageSnapshot) => void
  readonly onSessionInfoUpdate?: (info: { title?: string }) => void
  readonly onAvailableCommandsUpdate?: (commands: readonly AcpAvailableCommand[]) => void
  readonly onModeUpdate?: (mode: AcpMode) => void
  /** Resolved permission plan sampled when this conversation starts. */
  readonly permission?: EffectivePermission
  /** Re-read the live plan before each ACP permission request (preset switches apply next turn). */
  readonly resolvePermission?: () => EffectivePermission
}

interface ConfirmedSelection {
  readonly model: string
  readonly effort?: string
}

interface PromptTurnState {
  readonly mapper: EventMapper
  readonly queue: Array<StreamChunk | (() => void)>
  wake: (() => void) | undefined
  inFlightCount: number
  latestPromptSeq: number
  lastStopReason: string
  finalUsage: TokenUsage | undefined
  failure: unknown
  commandName: string | undefined
  readonly signal: AbortSignal | undefined
  readonly selection: ConfirmedSelection | undefined
}

function* drainPromptQueue(turn: PromptTurnState): Generator<StreamChunk> {
  while (turn.queue.length) {
    const item = turn.queue.shift()!
    if (typeof item === 'function') item()
    else yield item
  }
}

/** ACP subprocess counters reset on reopen; use the owning DSH step when available. */
function currentStep(session: Session | SessionLogTarget | undefined): { turn: number; step: number } | undefined {
  if (!(session instanceof Session)) return undefined
  for (let seq = session.seq as number; seq > 0;) {
    const event = session.eventAt(SessionSeq(--seq))
    if (event?.type === 'step/start') return event.data
    if (event?.type === 'step/end' || event?.type === 'turn/start' || event?.type === 'turn/end') return undefined
  }
}

function detectSlashCommand(input: string | readonly AcpPromptBlock[]): { name: string; args: string } | undefined {
  const firstText = typeof input === 'string'
    ? input.trim()
    : input.find(b => b.type === 'text' && b.text)?.text?.trim() ?? ''
  if (!firstText.startsWith('/')) return undefined
  const match = firstText.match(/^\/([a-z][a-z0-9_-]*)(?:\s+(.*))?$/is)
  if (!match) return undefined
  return { name: match[1]!.toLowerCase(), args: (match[2] ?? '').trim() }
}

function extractTierAndWindow(meta: Record<string, unknown> | undefined): { tier?: string; contextWindow?: number } {
  const agy = (meta?.antigravity as Record<string, unknown> | undefined) ?? undefined
  if (!agy) return {}
  const tier = typeof agy.tier === 'string' ? agy.tier : undefined
  const contextWindow = typeof agy.contextWindow === 'number' && agy.contextWindow > 0
    ? agy.contextWindow
    : undefined
  return {
    ...(tier ? { tier } : {}),
    ...(contextWindow ? { contextWindow } : {}),
  }
}

/**
 * Persistent `agy acp` session bound to a DSH Session.
 *
 * Key upgrades over upstream:
 * - Always-on `session/update` handling (never drops updates during session/new or between prompts)
 * - Lossless mid-turn steer: concurrent Prompt B merges into the active `prompt()` stream while
 *   Prompt A's early `{ stopReason: 'end_turn' }` settles quietly without closing the stream
 * - Soft `session/cancel`: sends cancel notification (~15ms return) WITHOUT calling `this.close()`
 * - Native `plugin:antigravity/*` records + `todo/write` sync + `elicitation/create` + `set_mode`
 * - Silent native command support (e.g. `/compact` never triggers `ACP_EMPTY_RESPONSE`)
 */
export class NativeAcpSession {
  readonly runtime: SubprocessRuntimeLike
  config: AntigravityConfig
  readonly agent: NativeSessionStartOptions['agent']
  readonly approval: ApprovalServiceLike | undefined
  readonly userQuestions: UserQuestionsServiceLike | undefined
  readonly sessionId: string
  readonly cwd: string
  readonly bridges: readonly SessionBridgeLike[]
  configOptions: AcpConfigOption[]
  readonly promptCapabilities: { image: boolean; audio: boolean; embeddedContext: boolean }
  readonly sessionCapabilities: { fork: boolean; list: boolean; load: boolean; resume: boolean }
  process: AcpProcess | undefined
  disconnected: Error | undefined
  mode: AcpMode
  /** The fallback `mode` is not evidence that ACP applied it. */
  confirmedMode: AcpMode | undefined
  title: string | undefined
  availableCommands: AcpAvailableCommand[] = []
  usageSnapshot: AcpUsageSnapshot
  tier: string | undefined
  contextWindow: number

  private readonly onUsageUpdate: NativeSessionStartOptions['onUsageUpdate']
  private readonly onSessionInfoUpdate: NativeSessionStartOptions['onSessionInfoUpdate']
  private readonly onAvailableCommandsUpdate: NativeSessionStartOptions['onAvailableCommandsUpdate']
  private readonly onModeUpdate: NativeSessionStartOptions['onModeUpdate']
  /** Launch-time permission plan; exposed for settings status. */
  readonly launchPermission: EffectivePermission | undefined
  private readonly resolvePermission: (() => EffectivePermission) | undefined

  private activeTurn: PromptTurnState | undefined
  private permissionDenied = false
  private turnCounter = 0

  private constructor(params: {
    options: NativeSessionStartOptions
    process: AcpProcess
    sessionId: string
    configOptions: AcpConfigOption[]
    mode?: AcpMode
    tier?: string
    contextWindow: number
  }) {
    this.runtime = params.options.runtime
    this.config = params.options.config
    this.agent = params.options.agent
    this.approval = params.options.approval
    this.userQuestions = params.options.userQuestions
    this.sessionId = params.sessionId
    this.cwd = params.options.cwd
    this.bridges = params.options.bridges ?? []
    this.configOptions = params.configOptions
    this.promptCapabilities = params.process.promptCapabilities
    this.sessionCapabilities = params.process.sessionCapabilities
    this.process = params.process
    this.mode = params.mode ?? params.options.config.defaultMode
    this.confirmedMode = params.mode
    this.tier = params.tier
    this.contextWindow = params.contextWindow
    this.usageSnapshot = { used: 0, size: params.contextWindow, ...(params.tier ? { tier: params.tier } : {}) }
    this.onUsageUpdate = params.options.onUsageUpdate
    this.onSessionInfoUpdate = params.options.onSessionInfoUpdate
    this.onAvailableCommandsUpdate = params.options.onAvailableCommandsUpdate
    this.onModeUpdate = params.options.onModeUpdate
    this.launchPermission = params.options.permission
    this.resolvePermission = params.options.resolvePermission
  }

  get steerTurnToken(): object | undefined {
    const turn = this.activeTurn
    if (!turn || turn.inFlightCount === 0 || turn.failure || turn.signal?.aborted || !this.process || this.disconnected) {
      return undefined
    }
    if (turn.selection) {
      try {
        this.assertSelection(turn.selection.model, turn.selection.effort)
      } catch {
        return undefined
      }
    }
    return turn
  }

  get isPromptActive(): boolean {
    return this.steerTurnToken !== undefined
  }

  static async start(options: NativeSessionStartOptions): Promise<NativeAcpSession> {
    let session: NativeAcpSession | undefined
    const earlyUpdates: Record<string, unknown>[] = []
    let proc: AcpProcess | undefined
    const bridges = options.bridges ?? []

    try {
      proc = await AcpProcess.start({
        runtime: options.runtime,
        config: options.config,
        cwd: options.cwd,
        env: options.env,
        signal: options.signal,
        onUpdate: params => {
          if (session) {
            session.handleUpdate(params)
          } else {
            earlyUpdates.push(params)
          }
        },
        onPermission: params => (session ? session.onPermission(params) : CANCELLED_PERMISSION),
        ...(options.permission ? { permission: options.permission } : {}),
        onElicitation: params => (session ? session.onElicitation(params) : { action: 'decline' }),
        onExit: () => {
          if (session) {
            const stderr = proc?.recentStderr
            session.disconnected = new AntigravityError(
              'ACP_DISCONNECTED',
              stderr ? `Antigravity exited unexpectedly: ${stderr}` : 'Antigravity disconnected unexpectedly.',
            )
            // Wake any active prompt loop immediately so it never hangs on disconnect!
            session.wakeActiveTurn()
            options.onDisconnect?.(session)
          }
          for (const bridge of bridges) {
            void bridge.close().catch(() => {})
          }
        },
      })

      const mcpServers = bridges.map(b => b.serverFor?.(proc?.initializeResult) ?? b.mcpServer)
      const response = options.sessionId
        ? await proc.resumeSession(options.sessionId, options.cwd, mcpServers, options.sessionOptions, options.signal)
        : await proc.newSession(options.cwd, mcpServers, options.sessionOptions, options.signal)
      options.signal?.throwIfAborted()
      const sessionId = options.sessionId ?? response?.sessionId
      if (!response || typeof sessionId !== 'string' || !sessionId.trim()
        || (response.sessionId !== undefined && response.sessionId !== sessionId)) {
        throw new AntigravityError('ACP_SESSION_UNAVAILABLE', 'Antigravity did not confirm the requested ACP Session.')
      }

      const metaInfo = extractTierAndWindow(response._meta)
      const rawMode = response.modes?.currentModeId
      const mode = rawMode === 'accept-edits' || rawMode === 'plan' || rawMode === 'default' ? rawMode : undefined

      session = new NativeAcpSession({
        options,
        process: proc,
        sessionId,
        configOptions: response.configOptions ?? [],
        mode,
        tier: metaInfo.tier,
        contextWindow: metaInfo.contextWindow ?? options.config.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      })

      // Replay older updates before applying any requested startup mode.
      for (const buffered of earlyUpdates) {
        session.handleUpdate(buffered)
      }
      earlyUpdates.length = 0

      const startupMode = options.permission?.mode ?? options.config.defaultMode
      if (!options.discoveryOnly && startupMode !== 'default'
        && startupMode !== session.confirmedMode) {
        await session.setMode(startupMode).catch(() => {})
      }
      options.signal?.throwIfAborted()
      return session
    } catch (error) {
      await Promise.allSettled([proc?.dispose(), ...bridges.map(b => b.close())])
      throw error
    }
  }

  private wakeActiveTurn(): void {
    const wake = this.activeTurn?.wake
    if (wake) {
      this.activeTurn!.wake = undefined
      wake()
    }
  }

  /**
   * Always-on update handler: processes session metadata updates even outside
   * an active `prompt()` call, and routes streaming chunks to `activeTurn` when running.
   */
  handleUpdate(params: Record<string, unknown>): void {
    if (params.sessionId !== this.sessionId) return
    const update = params.update as Record<string, unknown> | undefined
    if (!update) return

    // Always process session-level metadata updates regardless of prompt state
    const kind = String(update.sessionUpdate ?? '')
    if (kind === 'available_commands_update') {
      const rawList = Array.isArray(update.availableCommands) ? update.availableCommands : []
      const commands: AcpAvailableCommand[] = []
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        if (typeof rec.name !== 'string' || !rec.name.trim()) continue
        const input = rec.input as Record<string, unknown> | undefined
        commands.push({
          name: rec.name.trim(),
          ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
          ...(typeof input?.hint === 'string' ? { inputHint: input.hint } : {}),
        })
      }
      this.availableCommands = commands
      this.onAvailableCommandsUpdate?.(commands)
    } else if (kind === 'current_mode_update') {
      const modeId = String(update.currentModeId ?? '')
      if (modeId === 'default' || modeId === 'accept-edits' || modeId === 'plan') {
        this.mode = modeId
        this.confirmedMode = modeId
        this.onModeUpdate?.(modeId)
      }
    } else if (kind === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim() : undefined
      if (title) {
        this.title = title
        this.onSessionInfoUpdate?.({ title })
      }
    } else if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions as AcpConfigOption[]
    } else if (kind === 'usage_update') {
      const used = typeof update.used === 'number' && Number.isFinite(update.used) ? update.used : this.usageSnapshot.used
      const size = typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0
        ? update.size
        : this.contextWindow
      const metaAgy = (update._meta as Record<string, unknown> | undefined)?.antigravity as
        | Record<string, unknown>
        | undefined
      const tier = typeof metaAgy?.tier === 'string' ? metaAgy.tier : this.tier
      this.contextWindow = size
      if (tier) this.tier = tier
      this.usageSnapshot = { used, size, ...(tier ? { tier } : {}) }
      this.onUsageUpdate?.(this.usageSnapshot)
    }

    if (this.activeTurn) {
      const commits: Array<() => void> = []
      const chunks = this.activeTurn.mapper.update(update, commit => commits.push(commit))
      if (chunks.length || commits.length) {
        // The RPC reader may receive thought → tool → text in one tick. Let the
        // stream consumer see preceding text before appending durable tool rows.
        this.activeTurn.queue.push(...chunks, ...commits)
        this.wakeActiveTurn()
      }
    }
  }

  async onPermission(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const turn = this.activeTurn
    const signal = turn?.signal
    if (!turn || request.sessionId !== this.sessionId || signal?.aborted) {
      return CANCELLED_PERMISSION
    }
    const toolCall = (request.toolCall ?? {}) as Record<string, unknown>
    const options = Array.isArray(request.options)
      ? (request.options as Array<{ optionId: string; kind?: string; name?: string }>)
      : []

    const plan = this.resolvePermission?.() ?? this.launchPermission
    const decision = plan ? (plan.autoApproveTools ? 'allow' : plan.approval) : 'dsh'

    if (decision === 'allow' || decision === 'deny') {
      const desired = decision === 'allow'
        ? (plan?.autoApproveTools && options.some(o => o.kind === 'allow_always') ? 'allow_always' : 'allow_once')
        : 'reject_once'
      const chosen = options.find(o => o.kind === desired)
      if (chosen) return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
      if (decision === 'deny') {
        this.permissionDenied = true
        const reject = options.find(o => o.kind === 'reject_once') ?? options.find(o => o.kind === 'reject_always')
        return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : CANCELLED_PERMISSION
      }
      return CANCELLED_PERMISSION
    }

    try {
      const inputSummary = toolCall.rawInput !== undefined
        ? ` — ${JSON.stringify(toolCall.rawInput).slice(0, 200)}`
        : ''
      const outcome = await this.approval?.request({
        agent: this.agent,
        toolName: String(toolCall.kind || 'antigravity'),
        callId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined,
        reason: `${String(toolCall.title ?? 'Antigravity tool request')}${inputSummary}`,
        signal,
      })
      if (this.activeTurn !== turn || signal?.aborted) return CANCELLED_PERMISSION
      const denied = outcome === 'rejected' || outcome === 'unavailable' || outcome === undefined
      if (denied) this.permissionDenied = true

      let desiredKind: string | undefined
      if (outcome === 'allowed-always') {
        desiredKind = options.some(o => o.kind === 'allow_always') ? 'allow_always' : 'allow_once'
      } else if (outcome === 'allowed-once') {
        desiredKind = 'allow_once'
      } else if (denied) {
        desiredKind = 'reject_once'
      }
      const chosen = desiredKind ? options.find(o => o.kind === desiredKind) : undefined
      if (chosen) {
        return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
      }
    } catch {
      return CANCELLED_PERMISSION
    }
    return CANCELLED_PERMISSION
  }

  async onElicitation(request: AcpElicitationRequest): Promise<AcpElicitationResponse> {
    const signal = this.activeTurn?.signal
    if (!this.userQuestions || signal?.aborted) {
      return { action: 'decline' }
    }
    const schemaProps = (request.requestedSchema?.properties ?? {}) as Record<
      string,
      { type?: string; description?: string; enum?: unknown[] }
    >
    const propEntries = Object.entries(schemaProps)
    const questions = propEntries.length > 0
      ? propEntries.map(([key, prop]) => ({
          id: key,
          question: prop.description || `${request.message} (${key})`,
          detail: request.message,
          ...(Array.isArray(prop.enum)
            ? { options: prop.enum.map(v => ({ label: String(v) })) }
            : prop.type === 'boolean'
              ? { options: [{ label: 'true' }, { label: 'false' }] }
              : {}),
        }))
      : [{ id: 'response', question: request.message }]

    try {
      const result = await this.userQuestions.ask({
        agent: this.agent,
        questions,
        signal,
      })
      if (!result?.answers || signal?.aborted) {
        return { action: 'decline' }
      }
      const content: Record<string, unknown> = {}
      for (const [key, rawValue] of Object.entries(result.answers)) {
        const schemaProp = schemaProps[key]
        const strVal = Array.isArray(rawValue) ? rawValue[0] : rawValue
        if (schemaProp?.type === 'boolean') {
          content[key] = strVal === 'true'
        } else if (schemaProp?.type === 'number' || schemaProp?.type === 'integer') {
          const parsed = Number(strVal)
          content[key] = Number.isFinite(parsed) ? parsed : strVal
        } else {
          content[key] = strVal
        }
      }
      return { action: 'accept', content }
    } catch {
      return { action: 'decline' }
    }
  }

  private assertConnected(): AcpProcess {
    if (!this.process || this.disconnected) {
      throw new AntigravityError('ACP_DISCONNECTED', 'Antigravity process is unavailable.')
    }
    return this.process
  }

  assertSelection(model?: string, effort?: string): void {
    this.assertConnected()
    if (model !== undefined && currentModelId(findSelectOption(this.configOptions, 'model')) !== model) {
      throw new AntigravityError('ACP_MODEL_UNAVAILABLE', 'Antigravity did not confirm the selected model. Refresh the catalog and retry.')
    }
    if (effort !== undefined) {
      const option = findSelectOption(this.configOptions, 'thought_level')
      if (option?.currentValue !== effort || !optionValues(option).includes(effort)) {
        throw new AntigravityError('ACP_EFFORT_UNAVAILABLE', 'Antigravity did not confirm the selected thinking level. Refresh the catalog and retry.')
      }
    }
  }

  async applySelection(model?: string, effort?: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const proc = this.assertConnected()
    if (this.activeTurn) {
      throw new AntigravityError('ACP_CONCURRENT_PROMPT_REJECTED', 'An Antigravity prompt is already running on this session.')
    }
    if (model !== undefined) {
      const option = findSelectOption(this.configOptions, 'model')
      if (!option || !isAcpId(model) || (currentModelId(option) !== model && !optionValues(option).includes(model))) {
        throw new AntigravityError('ACP_MODEL_UNAVAILABLE', 'The selected model is not available to this Antigravity Session. Refresh the catalog and retry.')
      }
      if (currentModelId(option) !== model) {
        const result = await proc.setConfigOption(this.sessionId, option.id, model, signal)
        if (Array.isArray(result?.configOptions)) this.configOptions = result.configOptions
      }
      this.assertSelection(model)
    }
    if (effort !== undefined) {
      // Re-read the selected model's option state; switching models may replace or remove it.
      const option = findSelectOption(this.configOptions, 'thought_level')
      if (!model || !option || !isAcpId(effort) || !optionValues(option).includes(effort)) {
        throw new AntigravityError('ACP_EFFORT_UNAVAILABLE', 'The selected thinking level is not available for this model. Refresh the catalog and retry.')
      }
      if (option.currentValue !== effort) {
        const result = await proc.setConfigOption(this.sessionId, option.id, effort, signal)
        if (Array.isArray(result?.configOptions)) this.configOptions = result.configOptions
      }
    }
    signal?.throwIfAborted()
    this.assertSelection(model, effort)
  }

  async setMode(mode: AcpMode): Promise<void> {
    const proc = this.assertConnected()
    await proc.setMode(this.sessionId, mode)
    this.assertConnected()
    this.mode = mode
    this.confirmedMode = mode
    this.onModeUpdate?.(mode)
  }

  /**
   * Dispatch a concurrent mid-turn steer (`session/prompt` Prompt B) onto this
   * active session. Prompt A settles early with `{ stopReason: 'end_turn' }`
   * without usage; Prompt B takes over within the SAME `prompt()` stream!
   */
  steer(input: string | readonly AcpPromptBlock[], expectedTurn?: object): boolean {
    const turn = this.activeTurn
    if (!turn || this.steerTurnToken !== turn || (expectedTurn !== undefined && expectedTurn !== turn)) return false
    // Seal any in-progress text/reasoning block so Prompt B starts cleanly without swallowing text
    const sealed = turn.mapper.sealActiveBlock()
    if (sealed.length > 0) {
      turn.queue.push(...sealed)
    }
    this.dispatchPromptIntoTurn(turn, input)
    this.wakeActiveTurn()
    return true
  }

  private dispatchPromptIntoTurn(turn: PromptTurnState, input: string | readonly AcpPromptBlock[]): void {
    const proc = this.process
    if (!proc) return
    const promptSeq = ++turn.latestPromptSeq
    turn.inFlightCount += 1

    void proc.prompt(this.sessionId, input, turn.signal).then(
      (result: AcpPromptResponse) => {
        turn.inFlightCount -= 1
        // Always track stopReason/usage from the latest prompt in the turn (Prompt B supersedes Prompt A)
        if (promptSeq === turn.latestPromptSeq) {
          turn.lastStopReason = result.stopReason
          if (result.usage) {
            turn.finalUsage = {
              inputTokens: result.usage.inputTokens ?? 0,
              outputTokens: result.usage.outputTokens ?? 0,
              ...(result.usage.cachedReadTokens !== undefined
                ? { cacheReadTokens: result.usage.cachedReadTokens }
                : {}),
              totalTokens:
                result.usage.totalTokens
                ?? (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0),
            }
          }
        }
        this.wakeActiveTurn()
      },
      (error: unknown) => {
        turn.inFlightCount -= 1
        // Only treat an error on the latest prompt (or a non-cancel error) as turn failure
        if (promptSeq === turn.latestPromptSeq || !(error instanceof AntigravityError && error.code === 'ACP_CANCELLED')) {
          turn.failure ??= error
        }
        this.wakeActiveTurn()
      },
    )
  }

  async *prompt(
    input: string | readonly AcpPromptBlock[],
    signal?: AbortSignal,
    selection?: ConfirmedSelection,
  ): AsyncGenerator<StreamChunk> {
    if (!this.process || this.disconnected) {
      throw new AntigravityError('ACP_DISCONNECTED', 'Antigravity process is unavailable.')
    }
    if (this.activeTurn) {
      throw new AntigravityError(
        'ACP_CONCURRENT_PROMPT_REJECTED',
        'An Antigravity prompt is already running on this session.',
      )
    }
    if (signal?.aborted) {
      throw new AntigravityError('ACP_CANCELLED', 'Antigravity generation was cancelled.')
    }

    if (selection) this.assertSelection(selection.model, selection.effort)

    this.turnCounter += 1
    const position = currentStep(this.agent?.session) ?? { turn: this.turnCounter, step: 1 }
    const { turn: turnNumber, step: stepNumber } = position
    const slashCmd = detectSlashCommand(input)
    const endBridgePrompts = this.bridges
      .map(b => b.beginPrompt?.(signal))
      .filter((fn): fn is () => void => typeof fn === 'function')

    const mapper = new EventMapper({
      session: this.agent?.session,
      turn: turnNumber,
      step: stepNumber,
      showToolUpdates: this.config.showToolUpdates !== false,
    })

    const turn: PromptTurnState = {
      mapper,
      queue: [],
      wake: undefined,
      inFlightCount: 0,
      latestPromptSeq: 0,
      lastStopReason: '',
      finalUsage: undefined,
      failure: undefined,
      commandName: slashCmd?.name,
      signal,
      selection,
    }

    this.activeTurn = turn
    this.permissionDenied = false

    let softCancelPromise: Promise<void> | undefined
    const onAbort = () => {
      if (!softCancelPromise && this.process && !this.disconnected) {
        softCancelPromise = this.process.cancel(this.sessionId).catch(() => {})
      }
      this.wakeActiveTurn()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    if (slashCmd) {
      emitPluginRecord(this.agent?.session, PLUGIN_RECORD_TYPES.command, {
        turn: turnNumber,
        step: stepNumber,
        command: `/${slashCmd.name}`,
        ...(slashCmd.args ? { args: slashCmd.args } : {}),
        status: 'running',
        silent: SILENT_NATIVE_COMMANDS.has(slashCmd.name),
        updatedAt: Date.now(),
      })
    }

    // Dispatch Prompt A
    this.dispatchPromptIntoTurn(turn, input)

    let completedNormally = false
    try {
      while (turn.inFlightCount > 0 || turn.queue.length > 0) {
        yield* drainPromptQueue(turn)
        if (this.disconnected) {
          throw this.disconnected
        }
        if (signal?.aborted) {
          // Soft-cancel: wait briefly for agy acp's ~15ms `{ stopReason: 'cancelled' }` settlement
          // WITHOUT killing the subprocess!
          if (softCancelPromise) await softCancelPromise
          const deadline = Date.now() + Math.min(this.config.stopGraceMs, SOFT_CANCEL_WAIT_MS)
          while (turn.inFlightCount > 0 && Date.now() < deadline && !this.disconnected) {
            await Promise.race([
              new Promise<void>(resolve => { turn.wake = resolve }),
              new Promise<void>(resolve => setTimeout(resolve, Math.max(10, deadline - Date.now()))),
            ])
            turn.wake = undefined
          }
          // Read real settlement notifications received during the grace window first.
          yield* drainPromptQueue(turn)
          for (const chunk of mapper.end()) yield chunk
          mapper.cancelOpenCalls()
          completedNormally = turn.inFlightCount === 0
          yield {
            type: 'finish',
            reason: finishReasonFromStop('cancelled'),
          }
          return
        }
        if (turn.inFlightCount > 0) {
          await new Promise<void>(resolve => {
            turn.wake = resolve
          })
          turn.wake = undefined
        }
      }

      if (turn.failure) {
        throw turn.failure
      }

      for (const chunk of mapper.end()) {
        yield chunk
      }

      if (turn.finalUsage) {
        yield { type: 'usage', usage: turn.finalUsage }
      }

      const stopReason = turn.lastStopReason || 'end_turn'
      if (stopReason === 'cancelled') mapper.cancelOpenCalls()
      let reason = finishReasonFromStop(stopReason)

      // Handle silent native commands (like `/compact`) cleanly — NEVER throw ACP_EMPTY_RESPONSE!
      if (!mapper.hasText && stopReason === 'end_turn' && slashCmd && SILENT_NATIVE_COMMANDS.has(slashCmd.name)) {
        const receipt = `✓ /${slashCmd.name} completed (context: ${this.usageSnapshot.used.toLocaleString()} / ${this.usageSnapshot.size.toLocaleString()} tokens).`
        emitPluginRecord(this.agent?.session, PLUGIN_RECORD_TYPES.command, {
          turn: turnNumber,
          step: stepNumber,
          command: `/${slashCmd.name}`,
          ...(slashCmd.args ? { args: slashCmd.args } : {}),
          status: 'completed',
          silent: true,
          summary: receipt,
          updatedAt: Date.now(),
        })
        for (const chunk of mapper.appendSyntheticText(receipt)) {
          yield chunk
        }
      } else if (!mapper.hasText && this.permissionDenied && (stopReason === 'end_turn' || stopReason === 'cancelled')) {
        reason = {
          kind: 'error',
          failure: {
            code: 'ACP_PERMISSION_DENIED' as never,
            message:
              'DSH denied an Antigravity tool request and agy ended without a reply. Enable Auto-approve Antigravity tools in Settings → Antigravity, or use a permission preset that asks.',
          },
        }
      } else if (!mapper.hasText && stopReason === 'end_turn') {
        if (slashCmd) {
          const receipt = `✓ /${slashCmd.name} completed.`
          emitPluginRecord(this.agent?.session, PLUGIN_RECORD_TYPES.command, {
            turn: turnNumber,
            step: stepNumber,
            command: `/${slashCmd.name}`,
            ...(slashCmd.args ? { args: slashCmd.args } : {}),
            status: 'completed',
            silent: true,
            summary: receipt,
            updatedAt: Date.now(),
          })
          for (const chunk of mapper.appendSyntheticText(receipt)) {
            yield chunk
          }
        } else {
          reason = {
            kind: 'error',
            failure: {
              code: 'ACP_EMPTY_RESPONSE' as never,
              message: 'Antigravity returned an empty response.',
            },
          }
        }
      } else if (slashCmd) {
        emitPluginRecord(this.agent?.session, PLUGIN_RECORD_TYPES.command, {
          turn: turnNumber,
          step: stepNumber,
          command: `/${slashCmd.name}`,
          ...(slashCmd.args ? { args: slashCmd.args } : {}),
          status: reason.kind === 'error' ? 'failed' : 'completed',
          silent: false,
          updatedAt: Date.now(),
        })
      }

      completedNormally = true
      yield { type: 'finish', reason }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.activeTurn = undefined
      try {
        // DSH stops consuming the provider iterator immediately on abort. Keep
        // already observed tool receipts even if it no longer consumes text.
        for (const item of turn.queue.splice(0)) if (typeof item === 'function') item()
        if (signal?.aborted) mapper.cancelOpenCalls()
      } finally {
        for (const endFn of endBridgePrompts) endFn()
        // Soft cancel policy: only kill the subprocess if it did not settle.
        if (!completedNormally && this.process && !this.disconnected) {
          await this.process.cancel(this.sessionId).catch(() => {})
          if (turn.inFlightCount > 0) await this.close()
        }
      }
    }
  }

  async close(): Promise<void> {
    const proc = this.process
    this.process = undefined
    this.wakeActiveTurn()
    await Promise.allSettled([proc?.dispose(), ...this.bridges.map(b => b.close())])
  }
}
