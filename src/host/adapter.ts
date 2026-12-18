import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { RequestError } from '@agentclientprotocol/sdk'
import {
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  DEFAULT_CONTEXT_WINDOW,
  MAX_SINGLE_IMAGE_BYTES,
  PROVIDER_ID,
  type AcpMode,
} from '../shared/constants.ts'
import type {
  AcpAvailableCommand,
  AcpUsageSnapshot,
  EffectivePermission,
  PermissionStatus,
  SessionBinding,
  SessionPermissionOverride,
  UsageQuotaStatus,
} from '../shared/types.ts'
import type { AcpNewSessionOptions, SubprocessRuntimeLike } from './acp-process.ts'
import type { BindingStoreLike } from './binding-store.ts'
import {
  resolveDiscoveryWorkspace,
  snapshotConfig,
  type AntigravityConfig,
} from './config.ts'
import { isLocalDeployment } from './deployment.ts'
import { AntigravityError, createLlmError } from './errors.ts'
import {
  permissionDecision,
  permissionLaunchFlags,
  readDshPermission,
  resolveEffectivePermission,
  sanitizeSessionOverride,
} from './permission.ts'
import type { SessionLogTarget } from './event-mapper.ts'
import { ModelCatalog, probeModelReasoning, type CatalogSnapshot, type CatalogStatus } from './model-catalog.ts'
import {
  agentMessagePrompt,
  analyzePendingMessages,
  buildPromptBlocks,
  hasActiveImages,
  hasConversationHistory,
  isHumanMessage,
  messageSignature,
  isAcpId,
  utilityPrompt,
  type AttachmentsServiceLike,
  type DshMessageLike,
} from './model-utils.ts'
import {
  NativeAcpSession,
  type ApprovalServiceLike,
  type SessionBridgeLike,
  type UserQuestionsServiceLike,
} from './native-session.ts'
import { UsageQuotaTracker, fetchAgyUsageQuota } from './usage-quota.ts'

const DEFAULT_SESSION_IDLE_TTL_MS = 15 * 60 * 1000
const DEFAULT_MAX_CACHED_SESSIONS = 6

/**
 * Minimum gap between two conversation-driven catalogue probes.
 *
 * A probe is a whole `agy acp` subprocess plus a `session/set_config_option`
 * round-trip per advertised model, so it must not run per turn. One minute is
 * the smallest window that keeps an entering/switching user feeling "fresh"
 * while a long conversation cannot turn into a probe storm: a turn inside the
 * window is answered from the last good snapshot, and the catalogue's normal
 * `catalogTtlMs` reuse window still applies to every other caller.
 */
export const CATALOG_ACTIVITY_MIN_MS = 60_000
/**
 * Minimum gap between two conversation-driven quota reads.
 *
 * `agy usage` is a second subprocess start, so the same one-minute floor is
 * applied; the tracker's own 15s auto-coalescing stays untouched for callers
 * that use `{ auto: true }` (the settings page and the sidebar card).
 */
export const USAGE_ACTIVITY_MIN_MS = 60_000

const RESTART_CONFIG_KEYS: (keyof AntigravityConfig)[] = [
  'binaryPath',
  'sandbox',
  'autoApproveTools',
  'allowNonLocalhost',
  'enablePromptAppend',
  'enableMcpGateway',
  'mcpGatewayAllowWrite',
]
const BRIDGE_CONFIG_KEYS: (keyof AntigravityConfig)[] = ['subagentRoute', 'subagentRoleRoutes']
const DISCOVERY_CONFIG_KEYS: (keyof AntigravityConfig)[] = ['discoveryWorkspace', 'requestTimeoutMs', 'stopGraceMs', 'contextWindow']
const MAX_DISCOVERY_MS = 30_000

export interface AdapterAgentLike {
  readonly id: string
  readonly session: Session | SessionLogTarget
}

/** Human user message with non-empty text: the only event an automatic title may cite. */
function isHumanTitleInput(data: unknown): boolean {
  if (data === null || typeof data !== 'object') return false
  const record = data as { readonly source?: { readonly kind?: unknown }; readonly content?: unknown }
  if (record.source?.kind !== 'user') return false
  if (typeof record.content === 'string') return record.content.trim().length > 0
  if (!Array.isArray(record.content)) return false
  return record.content.some(block => block !== null && typeof block === 'object'
    && (block as { readonly type?: unknown }).type === 'text'
    && typeof (block as { readonly text?: unknown }).text === 'string'
    && ((block as { readonly text: string }).text).trim().length > 0)
}

export interface AdapterContextLike {
  readonly subprocess: SubprocessRuntimeLike
  readonly workingDirectory: { get(session: unknown): string }
  readonly agents: { get(id: string): AdapterAgentLike | undefined }
  get?(service: string): unknown
  /** Cordis event bus. Used to announce a changed model catalogue to DSH consumers. */
  emit?(name: string, ...args: unknown[]): void
  logger?: { warn?(msg: string): void; info?(msg: string): void }
}

export interface AdapterHooks {
  readonly createBridges?: (params: {
    sessionId: string
    agent: AdapterAgentLike
    config: AntigravityConfig
    cwd: string
  }) => Promise<readonly SessionBridgeLike[]>
  readonly buildSystemPromptAppend?: (params: {
    sessionId: string
    agent: AdapterAgentLike
    config: AntigravityConfig
  }) => Promise<string | undefined>
  readonly onAvailableCommandsUpdate?: (commands: readonly AcpAvailableCommand[]) => void
  /**
   * A background probe replaced the advertised model list.
   *
   * DSH caches `listModels()` per provider and has no polling of its own, so a
   * catalogue that changes without this signal stays invisible in the model
   * picker until something else forces a re-read. The adapter also emits
   * `llm/models-updated`; this hook exists for the host registration that wants
   * to re-commit routes (`registration.replace`).
   */
  readonly onModelsUpdated?: () => void
  /** Optional trusted identity boundary. Return an opaque authorization epoch, not a token.
   *  Standard AGY ACP does not currently expose such a signal; absent this hook stale entries are never routable. */
  readonly verifyCatalogScope?: (signal: AbortSignal) => Promise<string | undefined>
}

export interface AdapterOptions {
  readonly sessionIdleTtlMs?: number
  readonly maxCachedSessions?: number
  readonly hooks?: AdapterHooks
  /** Injected clock. Defaults to `Date.now`; tests use it to advance the activity throttle. */
  readonly now?: () => number
}

function classifyError(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  if (error instanceof AntigravityError) return createLlmError(error.message, error.code)
  if (error instanceof RequestError) {
    if (error.code === -32000 || error.code === 401) {
      return createLlmError(
        'Sign in with the official agy CLI outside DSH, then retry. This plugin never extracts or proxies OAuth tokens.',
        'ACP_AUTH_REQUIRED',
      )
    }
    if (error.code === 403) return createLlmError('Antigravity denied this ACP request.', 'ACP_PERMISSION_DENIED')
    return createLlmError(`Antigravity rejected the ACP request (${error.code}): ${error.message}`, 'ACP_RPC_ERROR')
  }
  const msg = error instanceof Error ? error.message : String(error)
  return createLlmError(
    `Antigravity disconnected (${msg}). Reopen the Session and verify agy status before retrying.`,
    'ACP_DISCONNECTED',
  )
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    return JSON.stringify(a) === JSON.stringify(b)
  }
  return false
}

/**
 * Antigravity ACP LLM Adapter for DSH.
 *
 * Features:
 * - Provider ID `'antigravity'`
 * - Durable `forwardedMessageIds` Set (no brittle `forwardedUserCount`)
 * - Real-time `usage_update` + `_meta.antigravity.tier` context window
 * - `session_info_update` → DSH `session/title` synchronization
 * - `session/set_mode`, `session/fork`, `session/list`, `session/load`
 * - `_meta.antigravity.systemPrompt.append`, `additionalDirectories`, `embeddedContext`
 * - Lossless mid-turn steer watermark integration
 */
export class AntigravityAdapter extends LlmAdapter {
  readonly config: AntigravityConfig
  readonly ctx: AdapterContextLike
  readonly store: BindingStoreLike
  private readonly hooks: AdapterHooks
  private readonly sessions = new Map<string, NativeAcpSession>()
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly activePrompts = new Map<string, number>()
  private readonly retiring = new Set<Promise<unknown>>()
  private readonly liveForwardedIds = new Map<string, Set<string>>()
  private readonly liveContextWindows = new Map<string, number>()
  private readonly sessionModes = new Map<string, AcpMode>()
  private readonly sessionAdditionalDirs = new Map<string, string[]>()
  private readonly sessionPermissionOverrides = new Map<string, SessionPermissionOverride>()
  private readonly optionSessionIdleTtlMs: number | undefined
  private readonly optionMaxCachedSessions: number | undefined

  private readonly catalog: ModelCatalog
  private readonly quota: UsageQuotaTracker
  private configGeneration = 0
  private lastConfig: AntigravityConfig
  private readonly sessionIdleTtlMs: number
  private readonly maxCachedSessions: number
  private readonly now: () => number
  /** Last catalogue signature announced to DSH, so an unchanged list never churns the picker. */
  private publishedModels = ''
  private disposed = false

  constructor(
    config: AntigravityConfig,
    ctx: AdapterContextLike,
    store: BindingStoreLike,
    options: AdapterOptions = {},
  ) {
    super()
    this.config = config
    this.ctx = ctx
    this.store = store
    this.hooks = options.hooks ?? {}
    this.now = options.now ?? Date.now
    // Catalogue ages and quota freshness are read through the same clock the
    // activity throttle uses: mixing two clocks makes "just refreshed" depend
    // on which code path observed it.
    this.catalog = new ModelCatalog(this.now)
    this.quota = new UsageQuotaTracker(this.now)
    this.lastConfig = snapshotConfig(config)
    this.sessionIdleTtlMs = options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS
    this.maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS
    this.optionSessionIdleTtlMs = options.sessionIdleTtlMs
    this.optionMaxCachedSessions = options.maxCachedSessions
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider || PROVIDER_ID, name: 'Antigravity ACP' }
  }

  getActiveSession(sessionId: string): NativeAcpSession | undefined {
    const session = this.sessions.get(sessionId)
    if (!session || session.disconnected || !session.process) return undefined
    return session
  }

  /** Called synchronously by `steer-router` when a mid-turn steer is dispatched. */
  recordForwardedMessage(sessionId: string, messageKey: string, _signature: string): void {
    let set = this.liveForwardedIds.get(sessionId)
    if (!set) {
      set = new Set()
      this.liveForwardedIds.set(sessionId, set)
    }
    set.add(messageKey)
  }

  setSessionAdditionalDirectories(sessionId: string, dirs: readonly string[]): void {
    this.sessionAdditionalDirs.set(sessionId, [...dirs])
  }

  getLatestContextWindow(sessionId?: string): number {
    if (sessionId && this.liveContextWindows.has(sessionId)) {
      return this.liveContextWindows.get(sessionId)!
    }
    const catalog = this.catalog.available()
    if (catalog) return catalog.contextWindow
    return snapshotConfig(this.config).contextWindow || DEFAULT_CONTEXT_WINDOW
  }

  async getSessionModeStatus(sessionId: string): Promise<{ requestedMode: AcpMode | null; appliedMode: AcpMode | null }> {
    const binding = await this.store.get(sessionId)
    return {
      requestedMode: this.sessionModes.get(sessionId) ?? binding?.mode ?? null,
      appliedMode: this.getActiveSession(sessionId)?.confirmedMode ?? null,
    }
  }

  async setSessionMode(sessionId: string, mode: AcpMode): Promise<void> {
    // Store the startup intent before publishing it. A not-yet-bound session can only hold it in memory.
    await this.store.patch(sessionId, { mode })
    this.sessionModes.set(sessionId, mode)
    const live = this.getActiveSession(sessionId)
    if (live) await live.setMode(mode)
  }

  /** Current override selected inside one Antigravity conversation. */
  getSessionPermissionOverride(sessionId: string): SessionPermissionOverride | null {
    return this.sessionPermissionOverrides.get(sessionId) ?? null
  }

  /** Replace (or clear) the per-conversation permission override. */
  setSessionPermissionOverride(sessionId: string, value: unknown): SessionPermissionOverride | null {
    const override = sanitizeSessionOverride(value)
    if (override) this.sessionPermissionOverrides.set(sessionId, override)
    else this.sessionPermissionOverrides.delete(sessionId)
    return override
  }

  private effectivePermissionFor(sessionId: string, agent?: AdapterAgentLike): EffectivePermission {
    const dsh = readDshPermission(this.ctx, agent?.session)
    return resolveEffectivePermission(
      snapshotConfig(this.config),
      dsh,
      this.sessionPermissionOverrides.get(sessionId),
    )
  }

  /** Team-board writes never override a more restrictive live DSH or ACP permission. */
  teamTaskWriteAccess(agent: AdapterAgentLike): 'deny' | 'ask' | 'allow' {
    const dsh = readDshPermission(this.ctx, agent.session)
    const live = this.getActiveSession(agent.id)
    const effective = this.effectivePermissionFor(agent.id, agent)
    if (!live || dsh.sandbox === 'read-only' || live.confirmedMode === 'plan'
      || this.sessionModes.get(agent.id) === 'plan' || effective.mode === 'plan'
      || permissionDecision(effective) === 'deny') return 'deny'
    if (dsh.approval === 'never') return dsh.sandbox === 'danger-full-access' ? 'allow' : 'deny'
    // With no verified full-access DSH policy, use the approval service, even for ACP auto-approve.
    return 'ask'
  }

  /** Resolved DSH-vs-override permission plan plus live-process drift for one conversation. */
  getPermissionStatus(sessionId: string): PermissionStatus {
    const agent = this.ctx.agents.get(sessionId)
    const dsh = readDshPermission(this.ctx, agent?.session)
    const effective = this.effectivePermissionFor(sessionId, agent)
    const live = this.getActiveSession(sessionId)
    const launchFlags = live?.launchPermission ? permissionLaunchFlags(live.launchPermission) : null
    const expected = permissionLaunchFlags(effective)
    return {
      sessionId,
      dsh,
      effective,
      live: launchFlags,
      override: this.sessionPermissionOverrides.get(sessionId) ?? null,
      stale: launchFlags !== null && (launchFlags.sandbox !== expected.sandbox || launchFlags.autoApproveTools !== expected.autoApproveTools),
      running: live !== undefined,
    }
  }

  async listAcpSessions(cwd?: string): Promise<readonly { sessionId: string; cwd?: string; title?: string; updatedAt?: string }[]> {
    const config = snapshotConfig(this.config)
    this.assertDeployment(config)
    const live = this.reusableLiveSession(config)
    if (live?.process) {
      const res = await live.process.listSessions(cwd)
      return res.sessions
    }
    const ephemeral = await NativeAcpSession.start({
      runtime: this.ctx.subprocess,
      config,
      cwd: cwd || resolveDiscoveryWorkspace(config),
    })
    try {
      const res = await ephemeral.process!.listSessions(cwd)
      return res.sessions
    } finally {
      await ephemeral.close()
    }
  }

  async forkAcpSession(
    sourceDshSessionId: string,
    targetDshSessionId?: string,
  ): Promise<{ agySessionId: string; cwd: string }> {
    const config = snapshotConfig(this.config)
    this.assertDeployment(config)
    const binding = await this.store.get(sourceDshSessionId)
    const live = this.getActiveSession(sourceDshSessionId)
    const parentAgyId = live?.sessionId ?? binding?.agySessionId
    const cwd = live?.cwd ?? binding?.cwd
    if (!parentAgyId || !cwd) {
      throw createLlmError('Cannot fork: source session is not bound to Antigravity.', 'ACP_FORK_UNAVAILABLE')
    }

    let forkedId: string
    if (live?.process) {
      const res = await live.process.forkSession(parentAgyId, cwd, [])
      forkedId = res.sessionId
    } else {
      const ephemeral = await NativeAcpSession.start({
        runtime: this.ctx.subprocess,
        config,
        cwd,
        sessionId: parentAgyId,
      })
      try {
        const res = await ephemeral.process!.forkSession(parentAgyId, cwd, [])
        forkedId = res.sessionId
      } finally {
        await ephemeral.close()
      }
    }

    if (targetDshSessionId) {
      await this.store.put(targetDshSessionId, {
        agySessionId: forkedId,
        cwd,
        forwardedMessageIds: [...(binding?.forwardedMessageIds ?? [])],
        ...(binding?.lastUserSignature ? { lastUserSignature: binding.lastUserSignature } : {}),
        ...(binding?.mode ? { mode: binding.mode } : {}),
        parentAgySessionId: parentAgyId,
      })
    }
    return { agySessionId: forkedId, cwd }
  }

  async loadAcpSession(
    agySessionId: string,
    targetDshSessionId: string,
    cwd: string,
  ): Promise<SessionBinding> {
    const config = snapshotConfig(this.config)
    this.assertDeployment(config)
    const live = this.reusableLiveSession(config)
    let title: string | undefined
    if (live?.process) {
      await live.process.loadSession(agySessionId, cwd, [])
    } else {
      const ephemeral = await NativeAcpSession.start({
        runtime: this.ctx.subprocess,
        config,
        cwd,
        sessionId: agySessionId,
      })
      try {
        await ephemeral.process!.loadSession(agySessionId, cwd, [])
        title = ephemeral.title
      } finally {
        await ephemeral.close()
      }
    }
    const binding: SessionBinding = {
      agySessionId,
      cwd,
      forwardedMessageIds: [],
      ...(title ? { title } : {}),
    }
    await this.store.put(targetDshSessionId, binding)
    return binding
  }

  private clearIdleTimer(sessionId: string): void {
    const timer = this.idleTimers.get(sessionId)
    if (!timer) return
    clearTimeout(timer)
    this.idleTimers.delete(sessionId)
  }

  private retireSessions(sessions: readonly NativeAcpSession[]): void {
    if (!sessions.length) return
    const closing = Promise.allSettled(sessions.map(session => session.close()))
    this.retiring.add(closing)
    void closing.then(() => {
      this.retiring.delete(closing)
    })
  }

  private retireAllSessions(): void {
    for (const sessionId of this.idleTimers.keys()) this.clearIdleTimer(sessionId)
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.retireSessions(sessions)
  }

  private touchSession(sessionId: string, session: NativeAcpSession): void {
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, session)
  }

  private scheduleIdleEviction(sessionId: string, session: NativeAcpSession): void {
    this.clearIdleTimer(sessionId)
    const ttl = this.optionSessionIdleTtlMs ?? snapshotConfig(this.config).sessionIdleTtlMs
    if (this.disposed || !(ttl > 0 && Number.isFinite(ttl))) return
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionId)
      if ((this.activePrompts.get(sessionId) ?? 0) > 0) return
      if (this.sessions.get(sessionId) === session) {
        this.sessions.delete(sessionId)
        this.retireSessions([session])
      }
    }, ttl)
    timer.unref?.()
    this.idleTimers.set(sessionId, timer)
  }

  private evictExcessSessions(protectedSessionId: string): void {
    const max = this.optionMaxCachedSessions ?? snapshotConfig(this.config).maxCachedSessions
    if (!(max >= 0) || !Number.isFinite(max)) return
    while (this.sessions.size > max) {
      let evicted = false
      for (const [candidateId, candidateSession] of this.sessions) {
        if (candidateId === protectedSessionId && max > 0) continue
        if ((this.activePrompts.get(candidateId) ?? 0) > 0) continue
        this.clearIdleTimer(candidateId)
        this.sessions.delete(candidateId)
        this.retireSessions([candidateSession])
        evicted = true
        break
      }
      if (!evicted) break
    }
  }

  syncConfig(): { changed: boolean; replaceModels: boolean } {
    const next = snapshotConfig(this.config)
    const prev = this.lastConfig
    this.lastConfig = next
    // Read per probe, never a reason to discard the snapshot: a longer/shorter
    // reuse window only decides when the NEXT discovery happens.
    this.catalog.configure({ validateMs: next.catalogTtlMs })

    const allKeys = Object.keys(next) as (keyof AntigravityConfig)[]
    if (!allKeys.some(key => !sameValue(next[key], prev[key]))) {
      return { changed: false, replaceModels: false }
    }
    this.configGeneration += 1
    const restartAll = RESTART_CONFIG_KEYS.some(key => !sameValue(next[key], prev[key]))
    const restartBridge = BRIDGE_CONFIG_KEYS.some(key => !sameValue(next[key], prev[key]))
    const discoveryChanged = DISCOVERY_CONFIG_KEYS.some(key => !sameValue(next[key], prev[key]))
    const resetCatalog = restartAll || discoveryChanged

    if (resetCatalog) {
      this.catalog.reset()
      this.quota.reset()
    }
    // New values apply to conversations started after this change. Existing
    // conversations keep their launched process/bridges so saving settings can
    // never interrupt a running AGY turn; per-turn fields below are copied so
    // the next turn already sees them.
    void restartAll
    void restartBridge
    for (const session of this.sessions.values()) session.config = next
    return {
      changed: true,
      replaceModels: resetCatalog || next.contextWindow !== prev.contextWindow,
    }
  }

  private assertGeneration(generation: number): void {
    if (this.disposed) throw createLlmError('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    if (generation !== this.configGeneration) {
      throw createLlmError(
        'Antigravity settings changed while preparing this request. Retry to apply the updated settings.',
        'ACP_CONFIG_CHANGED',
      )
    }
  }

  private assertDeployment(config: AntigravityConfig): void {
    if (!config.allowNonLocalhost && !isLocalDeployment(this.ctx)) {
      throw createLlmError(
        'Antigravity is disabled on a non-localhost DSH listener. Enable Allow non-localhost deployments in Settings → Antigravity first.',
        'ACP_NON_LOCALHOST_DISABLED',
      )
    }
  }

  private inputModalitiesFor(supportsImage: boolean): ('text' | 'image')[] {
    return supportsImage && this.ctx.get?.('attachments') ? ['text', 'image'] : ['text']
  }

  override imageRequestTarget(
    _provider: string,
    _model: string,
    image: Parameters<LlmAdapter['imageRequestTarget']>[2],
  ): ReturnType<LlmAdapter['imageRequestTarget']> {
    const bytes = image.bytes
    const maxImageBytes = typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0
      ? Math.min(bytes, MAX_SINGLE_IMAGE_BYTES)
      : MAX_SINGLE_IMAGE_BYTES
    return {
      width: image.width,
      height: image.height,
      maxImageBytes,
      imageTargetBytes: maxImageBytes,
    }
  }

  private reusableLiveSession(config: AntigravityConfig): NativeAcpSession | undefined {
    for (const session of this.sessions.values()) {
      if (!session.process || session.disconnected) continue
      if (
        session.config.binaryPath !== config.binaryPath
        || session.config.sandbox !== config.sandbox
        || session.config.autoApproveTools !== config.autoApproveTools
      ) {
        continue
      }
      return session
    }
    return undefined
  }

  catalogStatus(): CatalogStatus {
    this.syncConfig()
    return this.catalog.status()
  }

  async refreshCatalog(): Promise<CatalogStatus> {
    this.syncConfig()
    if (!this.disposed) await this.discoverCatalog(true)
    return this.catalogStatus()
  }

  usageStatus(): UsageQuotaStatus {
    this.syncConfig()
    return this.quota.status()
  }

  async refreshUsage(options?: { readonly auto?: boolean }): Promise<UsageQuotaStatus> {
    this.syncConfig()
    if (this.disposed) return this.quota.status()
    const config = snapshotConfig(this.config)
    return this.quota.refresh(async () => {
      this.assertDeployment(config)
      return fetchAgyUsageQuota({
        runtime: this.ctx.subprocess,
        binaryPath: config.binaryPath,
        cwd: resolveDiscoveryWorkspace(config),
        timeoutMs: config.requestTimeoutMs,
        graceMs: config.stopGraceMs,
      })
    }, options)
  }

  /**
   * A conversation just became active, entered, or changed its model.
   *
   * Called on ACP session establishment, on a confirmed model switch, and at the
   * start of every turn. Both reads are strictly fire-and-forget: a probe spawns
   * `agy`, so awaiting it here would delay the first token, and a failed probe
   * must never fail a turn — every rejection is swallowed and surfaced through
   * `catalogStatus()` / `usageStatus()` instead.
   *
   * Throttling keys off the tracker's own `checkedAt`, not off this call: a
   * probe triggered by the client (entering a conversation) or by the settings
   * page counts as the last check, so landing a prompt two seconds later does
   * not spawn a second `agy`.
   */
  noteConversationActivity(): void {
    if (this.disposed) return
    this.triggerCatalogActivity()
    this.triggerUsageActivity()
  }

  private triggerCatalogActivity(): void {
    const status = this.catalog.status()
    if (status.status === 'refreshing' || !this.due(status.checkedAt, CATALOG_ACTIVITY_MIN_MS)) return
    void this.discoverCatalog(true).catch(() => undefined)
  }

  private triggerUsageActivity(): void {
    const status = this.quota.status()
    if (status.status === 'refreshing' || !this.due(status.checkedAt, USAGE_ACTIVITY_MIN_MS)) return
    // Not `{ auto: true }`: the floor above is already stricter than the
    // tracker's auto-coalescing window, and auto would make this path silently
    // skip when an unrelated auto refresh landed moments earlier.
    void this.refreshUsage().catch(() => undefined)
  }

  private due(checkedAt: number | null, minMs: number): boolean {
    return checkedAt === null || this.now() - checkedAt >= minMs
  }

  /**
   * Tell DSH that the advertised models changed.
   *
   * Comparing a signature (id + display name) keeps a no-op probe from
   * re-committing routes on every conversation entry, which would make the model
   * picker flicker. The current per-conversation selection is session state and
   * is deliberately never touched here: a refresh may move agy's own default,
   * but the user's choice stays what the next turn applies.
   */
  private publishModelsIfChanged(): void {
    const signature = this.catalog.status().models.map(model => `${model.id}\u0000${model.name}`).join('\n')
    if (signature === this.publishedModels) return
    this.publishedModels = signature
    try {
      this.ctx.emit?.('llm/models-updated', PROVIDER_ID)
    } catch (error) {
      this.ctx.logger?.warn?.(`Antigravity could not announce its model catalogue: ${String(error)}`)
    }
    try {
      this.hooks.onModelsUpdated?.()
    } catch (error) {
      this.ctx.logger?.warn?.(`Antigravity model update hook failed: ${String(error)}`)
    }
  }

  private async discoverCatalog(force: boolean): Promise<void> {
    const config = snapshotConfig(this.config)
    await this.catalog.discover({
      force,
      timeoutMs: Math.min(config.requestTimeoutMs, MAX_DISCOVERY_MS),
      probe: async (signal, identify) => {
        this.assertDeployment(config)
        const runtime = this.ctx.subprocess
        const cwd = resolveDiscoveryWorkspace(config)
        const executable = await runtime.resolveExecutable(config.binaryPath)
        signal.throwIfAborted()
        const firstScope = this.hooks.verifyCatalogScope
          ? await this.verifiedCatalogScope(executable, cwd, signal)
          : undefined
        identify(firstScope)
        signal.throwIfAborted()
        // Always probe a new ACP session. Reusing a conversation can substitute its selected model for the ACP default.
        const session = await NativeAcpSession.start({
          runtime: { resolveExecutable: async () => executable, spawn: spec => runtime.spawn(spec) },
          config,
          cwd,
          signal,
          discoveryOnly: true,
          onAvailableCommandsUpdate: cmds => {
            if (!signal.aborted) this.hooks.onAvailableCommandsUpdate?.(cmds)
          },
        })
        try {
          const version: unknown = session.process?.initializeResult?.agentInfo
          const snapshot = await probeModelReasoning({
            configOptions: session.configOptions,
            supportsImage: session.promptCapabilities.image,
            contextWindow: session.contextWindow,
            version: version && typeof version === 'object' && 'version' in version ? version.version : undefined,
          }, async (model, probeSignal) => {
            await session.applySelection(model, undefined, probeSignal)
            return session.configOptions
          }, signal)
          if (this.hooks.verifyCatalogScope && firstScope !== await this.verifiedCatalogScope(executable, cwd, signal)) {
            throw createLlmError('Antigravity authorization changed while discovering models. Retry discovery.', 'ACP_AUTH_REQUIRED')
          }
          return snapshot
        } finally {
          await session.close()
        }
      },
    })
    // Reached for every discovery path — the settings Refresh button, the
    // picker's out-of-window revalidation, and the activity trigger — so a
    // changed list always reaches DSH instead of waiting for a manual refresh.
    this.publishModelsIfChanged()
  }

  private async verifiedCatalogScope(executable: string, cwd: string, signal: AbortSignal): Promise<string | undefined> {
    const scope = await this.hooks.verifyCatalogScope?.(signal)
    if (!scope) return undefined
    const path = await realpath(executable)
    const file = await stat(path, { bigint: true })
    signal.throwIfAborted()
    return createHash('sha256').update(JSON.stringify([
      scope, path, cwd, file.dev.toString(), file.ino.toString(), file.size.toString(),
      file.mtimeNs.toString(), file.ctimeNs.toString(),
    ])).digest('hex')
  }

  async discover(signal?: AbortSignal): Promise<CatalogSnapshot> {
    this.syncConfig()
    const generation = this.configGeneration
    this.assertGeneration(generation)
    signal?.throwIfAborted()
    const discovery = this.discoverCatalog(false)
    if (signal) {
      let stop!: () => void
      const cancelled = new Promise<never>((_, reject) => {
        stop = () => reject(createLlmError('Antigravity discovery was cancelled.', 'ACP_CANCELLED'))
        signal.addEventListener('abort', stop, { once: true })
        if (signal.aborted) stop()
      })
      try {
        await Promise.race([discovery, cancelled])
      } finally {
        signal.removeEventListener('abort', stop)
      }
    } else {
      await discovery
    }
    this.assertGeneration(generation)
    return this.catalog.current()
  }

  private assertProvider(provider: string): void {
    if (provider !== PROVIDER_ID) {
      throw createLlmError('This route is not owned by Antigravity. No prompt was sent.', 'ACP_MODEL_UNAVAILABLE')
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    this.assertProvider(provider)
    const cached = this.catalog.available()
    if (cached === undefined) return this.catalogModels(await this.discover(), false)
    // Stale-while-revalidate: the picker renders the last good catalogue at
    // once (badged `Cached`), and agy is probed in the background only when the
    // reuse window has actually run out.
    if (!this.catalog.fresh()) void this.discoverCatalog(false).catch(() => undefined)
    return this.catalogModels(cached, !this.catalog.fresh())
  }

  private catalogModels(snapshot: CatalogSnapshot, stale: boolean): readonly LlmModelInfo[] {
    const { models, supportsImage } = snapshot
    const inputModalities = this.inputModalitiesFor(supportsImage)
    return models.map(({ id, name, description }) => ({
      id,
      name,
      description,
      provider: PROVIDER_ID,
      inputModalities,
      ...(stale ? { badge: { tone: 'warning' as const, text: { en: 'Cached', zh: '缓存' } } } : {}),
    }))
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    this.assertProvider(provider)
    let snapshot = this.catalog.available()
    if (snapshot === undefined || !this.catalog.fresh()) snapshot = await this.discover(signal)
    let selected = snapshot.models.find(candidate => candidate.id === model)
    if (selected === undefined) {
      // The model is not in a snapshot we consider trustworthy, so ask agy once
      // more before refusing: the catalogue may simply be older than the model.
      await this.discoverCatalog(true)
      snapshot = this.catalog.current()
      selected = snapshot.models.find(candidate => candidate.id === model)
    }
    if (selected === undefined) {
      throw createLlmError('The selected Antigravity model is not in the catalog. Refresh the catalog and retry.', 'ACP_MODEL_UNAVAILABLE')
    }
    return {
      ...selected,
      provider,
      inputModalities: this.inputModalitiesFor(snapshot.supportsImage),
      context: { contextWindow: snapshot.contextWindow },
    }
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    this.syncConfig()
    const generation = this.configGeneration
    const config = snapshotConfig(this.config)
    const resolved = await this.resolveModel(provider, model, signal)
    this.assertGeneration(generation)
    return {
      model: resolved,
      stream: options => {
        if (options.provider !== provider || options.model !== model) {
          throw createLlmError('Antigravity prepared a different route. No prompt was sent.', 'ACP_MODEL_UNAVAILABLE')
        }
        return this.streamWithConfig(options, config, generation)
      },
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.syncConfig()
    return this.streamWithConfig(options, snapshotConfig(this.config), this.configGeneration)
  }

  private async *utility(
    options: GenerateOptions,
    config: AntigravityConfig,
    generation: number,
  ): AsyncGenerator<StreamChunk> {
    this.assertGeneration(generation)
    if (options.purpose === 'session-title' && !config.generateTitle) {
      throw createLlmError(
        'Antigravity title generation is disabled. DSH will keep its fallback title or native session_info_update title.',
        'ACP_TITLE_DISABLED',
      )
    }
    const session = await NativeAcpSession.start({
      runtime: this.ctx.subprocess,
      config,
      cwd: resolveDiscoveryWorkspace(config),
      signal: options.signal,
    })
    try {
      this.assertGeneration(generation)
      await session.applySelection(options.model, options.reasoningEffort, options.signal)
      this.assertGeneration(generation)
      const prompt = utilityPrompt({
        system: options.system,
        messages: options.messages as unknown as readonly DshMessageLike[],
      })
      if (Buffer.byteLength(prompt, 'utf8') > config.maxPromptBytes) {
        throw createLlmError(
          'The Antigravity utility request is too large. Shorten the conversation or utility input.',
          'ACP_PROMPT_TOO_LARGE',
        )
      }
      yield* session.prompt(prompt, options.signal, { model: options.model, effort: options.reasoningEffort })
    } finally {
      await session.close()
    }
  }

  private syncSessionTitle(agent: AdapterAgentLike, sessionId: string, title: string): void {
    const trimmed = title.trim()
    if (!trimmed) return
    try {
      const session = agent.session as unknown as {
        append?(type: string, data: unknown): void
        snapshotEvents?(): readonly { readonly type?: unknown; readonly seq?: unknown; readonly data?: unknown }[]
      }
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      // DSH 0.3.0-rc.4 strictly validates stored V4 logs on open: a
      // `session/title` event with source.kind !== 'user' must cite distinct
      // earlier human `user/message` seqs (`messageSeqs` may be empty only for
      // an explicit user rename). Collect those seqs from the live log and
      // never append a provider title that cannot cite a human message.
      const messageSeqs = events
        .filter(event => event.type === 'user/message' && typeof event.seq === 'number'
          && isHumanTitleInput(event.data))
        .map(event => event.seq as number)
      const currentTitle = [...events].reverse().find(event => event.type === 'session/title')?.data as
        | { readonly title?: unknown }
        | undefined
      if (currentTitle?.title !== trimmed && messageSeqs.length > 0) {
        session.append?.('session/title', {
          title: trimmed,
          messageSeqs,
          source: { kind: 'provider', provider: PROVIDER_ID },
        })
      }
    } catch {
      // Ignore if session title event is unavailable in minimal mocks
    }
    void this.store.patch(sessionId, { title: trimmed }).catch(() => {})
  }

  private syncUsageMetadata(sessionId: string, usage: AcpUsageSnapshot): void {
    if (usage.size > 0) {
      this.liveContextWindows.set(sessionId, usage.size)
      void this.store
        .patch(sessionId, {
          contextWindow: usage.size,
          ...(usage.tier ? { tier: usage.tier } : {}),
        })
        .catch(() => {})
    }
  }

  async *streamWithConfig(
    options: GenerateOptions,
    config: AntigravityConfig,
    generation: number,
  ): AsyncGenerator<StreamChunk> {
    this.assertGeneration(generation)
    this.assertDeployment(config)
    this.assertProvider(options.provider)
    if (!isAcpId(options.model)) throw createLlmError('Antigravity requires an exact model ID. No prompt was sent.', 'ACP_MODEL_UNAVAILABLE')
    if (options.signal?.aborted) throw createLlmError('Antigravity generation was cancelled.', 'ACP_CANCELLED')

    if (options.purpose === 'compaction') {
      throw createLlmError(
        'Use native Antigravity `/agy-compact` instead of DSH host compaction on Antigravity-bound sessions.',
        'ACP_UNSUPPORTED_PURPOSE',
      )
    }
    if (options.purpose !== undefined || options.sessionId === undefined) {
      try {
        yield* this.utility(options, config, generation)
      } catch (error) {
        this.catalog.observeAuthorizationFailure(error)
        if (options.signal?.aborted) throw createLlmError('Antigravity generation was cancelled.', 'ACP_CANCELLED')
        throw classifyError(error)
      }
      return
    }

    const sessionId = String(options.sessionId)
    const agent = this.ctx.agents.get(sessionId)
    if (!agent) {
      throw createLlmError(
        'The DSH Session is not active. Reopen it before using Antigravity.',
        'ACP_SESSION_UNAVAILABLE',
      )
    }

    const cwd = this.ctx.workingDirectory.get(agent.session)
    const messages = options.messages as unknown as readonly DshMessageLike[]
    const binding = await this.store.get(sessionId)
    this.assertGeneration(generation)

    // A session is new when it has no binding and no model output yet. Checking
    // for assistant/tool history (instead of counting human messages) keeps
    // DSH subagent children working: their first turn carries an agent-message
    // plus host-context user messages, not a single human message.
    if (!binding && (hasConversationHistory(messages) || messages.filter(isHumanMessage).length > 1)) {
      throw createLlmError(
        'An existing DSH Session cannot switch to Antigravity mid-conversation. Start a new Session instead.',
        'ACP_MODEL_FAMILY_LOCKED',
      )
    }
    if (binding && binding.cwd !== cwd) {
      throw createLlmError(
        'The workspace of an Antigravity-bound Session cannot change. Start a new Session in the other directory.',
        'ACP_WORKSPACE_CHANGED',
      )
    }

    // Merge durable forwardedMessageIds + synchronous live steer watermark
    const forwardedSet = new Set<string>(binding?.forwardedMessageIds ?? [])
    for (const liveKey of this.liveForwardedIds.get(sessionId) ?? []) {
      forwardedSet.add(liveKey)
    }

    const analysis = analyzePendingMessages(messages, forwardedSet, {
      forwardAgentMessages: config.forwardAgentMessages,
    })
    if (analysis.pendingHuman.length === 0) {
      if (analysis.hasUnforwardedHostContext) {
        // Pure host context injection without human input: stop cleanly without prompting agy
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      throw createLlmError(
        'This message was already forwarded to Antigravity. Retry is disabled to avoid duplicate tool execution.',
        'ACP_DUPLICATE_PROMPT',
      )
    }

    const pendingHumanMessages = analysis.pendingHuman.map(entry => agentMessagePrompt(entry.message))
    const pendingKeys = analysis.pendingHuman.map(entry => entry.key)

    if (this.activePrompts.has(sessionId)) {
      throw createLlmError('An Antigravity prompt is already running on this session.', 'ACP_CONCURRENT_PROMPT_REJECTED')
    }
    this.activePrompts.set(sessionId, 1)
    this.clearIdleTimer(sessionId)
    // A turn starting IS the moment the user is looking at this conversation:
    // entering it, coming back to it, or sending the message that follows a
    // model switch. Both reads are throttled and non-blocking (see the method),
    // so this cannot delay the first token or fail the turn.
    this.noteConversationActivity()
    let session = this.sessions.get(sessionId)

    try {
      if (!session?.process || session.disconnected) {
        if (session) {
          this.sessions.delete(sessionId)
          await session.close()
        }

        const systemPromptAppend =
          config.enablePromptAppend && this.hooks.buildSystemPromptAppend
            ? await this.hooks.buildSystemPromptAppend({ sessionId, agent, config })
            : undefined

        const extraDirs = [
          ...config.additionalDirectories,
          ...(this.sessionAdditionalDirs.get(sessionId) ?? []),
          ...(binding?.additionalDirectories ?? []),
        ]
        const uniqueDirs = [...new Set(extraDirs.map(d => d.trim()).filter(Boolean))]

        const sessionOptions: AcpNewSessionOptions = {
          ...(systemPromptAppend ? { systemPromptAppend } : {}),
          ...(uniqueDirs.length > 0 ? { additionalDirectories: uniqueDirs } : {}),
        }

        const permission = this.effectivePermissionFor(sessionId, agent)
        const bridges = this.hooks.createBridges
          ? await this.hooks.createBridges({ sessionId, agent, config, cwd })
          : []
        try {
          session = await NativeAcpSession.start({
            runtime: this.ctx.subprocess,
            config,
            agent,
            approval: this.ctx.get?.('approval') as ApprovalServiceLike | undefined,
            userQuestions: this.ctx.get?.('userQuestions') as UserQuestionsServiceLike | undefined,
            ...(this.ctx.logger ? { logger: this.ctx.logger } : {}),
            permission,
            resolvePermission: () => this.effectivePermissionFor(sessionId, agent),
            cwd,
            signal: options.signal,
            sessionId: binding?.agySessionId,
            bridges,
            sessionOptions,
            onDisconnect: exitedSession => {
              if (this.sessions.get(sessionId) === exitedSession) {
                this.clearIdleTimer(sessionId)
                this.sessions.delete(sessionId)
              }
            },
            onUsageUpdate: usage => this.syncUsageMetadata(sessionId, usage),
            onSessionInfoUpdate: info => {
              if (info.title) this.syncSessionTitle(agent, sessionId, info.title)
            },
            onAvailableCommandsUpdate: cmds => this.hooks.onAvailableCommandsUpdate?.(cmds),
          })
          this.assertGeneration(generation)
        } catch (error) {
          await session?.close()
          this.catalog.observeAuthorizationFailure(error)
          if (options.signal?.aborted) throw createLlmError('Antigravity generation was cancelled.', 'ACP_CANCELLED')
          throw classifyError(error)
        }

        this.touchSession(sessionId, session)
        this.evictExcessSessions(sessionId)
      } else {
        this.touchSession(sessionId, session)
      }

      // Apply an explicit mode (saved draft intent, DSH override, or the
      // permission plan for a read-only preset) before this turn runs. This is
      // what makes a running conversation's mode change take effect next turn.
      const effectiveForTurn = this.effectivePermissionFor(sessionId, agent)
      const desiredMode = this.sessionModes.get(sessionId) ?? binding?.mode ?? effectiveForTurn.mode
      if (desiredMode && desiredMode !== session.confirmedMode) {
        await session.setMode(desiredMode).catch(() => {})
      }

      if (hasActiveImages(pendingHumanMessages) && !session.promptCapabilities.image) {
        throw createLlmError(
          'This Antigravity CLI version does not support image attachments.',
          'ACP_IMAGE_UNSUPPORTED',
        )
      }

      let promptBlocks
      try {
        promptBlocks = await buildPromptBlocks(pendingHumanMessages, {
          attachments: this.ctx.get?.('attachments') as AttachmentsServiceLike | undefined,
          imageTarget: ref =>
            this.imageRequestTarget(
              options.provider,
              options.model,
              ref as unknown as Parameters<LlmAdapter['imageRequestTarget']>[2],
            ),
          supportsEmbeddedContext: session.promptCapabilities.embeddedContext,
          signal: options.signal,
        })
      } catch (error) {
        if (error instanceof LlmError) throw error
        if (options.signal?.aborted) throw createLlmError('Antigravity generation was cancelled.', 'ACP_CANCELLED')
        throw createLlmError('Could not read an attached file or image from DSH storage.', 'ACP_ATTACHMENT_READ_FAILED')
      }

      this.assertGeneration(generation)
      if (!promptBlocks.length) {
        throw createLlmError('Enter a text message or attach an image before using Antigravity.', 'ACP_EMPTY_PROMPT')
      }

      try {
        await session.applySelection(options.model, options.reasoningEffort, options.signal)
        this.assertGeneration(generation)
        // ACP confirmed the requested route. A switch is exactly the other
        // moment the catalogue/quota must not be stale, so re-check them (the
        // prompt-start call above is throttled, so this is normally a no-op).
        this.noteConversationActivity()

        // Commit forwardedMessageIds right at dispatch (after all generation & preflight checks pass)
        const lastSig = messageSignature(pendingHumanMessages.at(-1)!)
        session.assertSelection(options.model, options.reasoningEffort)
        if (options.signal?.aborted) throw createLlmError('Antigravity generation was cancelled.', 'ACP_CANCELLED')
        const readySession = session
        const staged = new Set<string>()
        let previousSignature: string | undefined
        await this.store.update(sessionId, current => {
          const ids = new Set([...(current?.forwardedMessageIds ?? []), ...forwardedSet])
          previousSignature = current?.lastUserSignature
          for (const key of pendingKeys) if (!ids.has(key)) { ids.add(key); staged.add(key) }
          const mode = this.sessionModes.get(sessionId) ?? current?.mode
          return {
            ...current,
            agySessionId: readySession.sessionId,
            cwd,
            forwardedMessageIds: [...ids],
            lastUserSignature: lastSig,
            ...(mode ? { mode } : {}),
            contextWindow: readySession.contextWindow,
            ...(readySession.tier ? { tier: readySession.tier } : {}),
            ...(readySession.title ? { title: readySession.title } : {}),
          }
        })
        try {
          this.assertGeneration(generation)
          session.assertSelection(options.model, options.reasoningEffort)
          if (options.signal?.aborted) throw createLlmError('Antigravity generation was cancelled.', 'ACP_CANCELLED')
        } catch (error) {
          // Storage may yield between selection and dispatch. No prompt has been attempted;
          // remove this turn's staged watermark so a fresh attempt is possible.
          await this.store.update(sessionId, current => current && {
            ...current,
            forwardedMessageIds: current.forwardedMessageIds.filter(key => !staged.has(key)),
            lastUserSignature: current.lastUserSignature === lastSig ? previousSignature : current.lastUserSignature,
          }).catch(() => this.ctx.logger?.warn?.('Could not roll back an unsent Antigravity prompt watermark.'))
          throw error
        }
        for (const k of pendingKeys) this.recordForwardedMessage(sessionId, k, lastSig)

        yield* session.prompt(promptBlocks, options.signal, { model: options.model, effort: options.reasoningEffort })
      } catch (error) {
        this.catalog.observeAuthorizationFailure(error)
        if (options.signal?.aborted) throw createLlmError('Antigravity generation was cancelled.', 'ACP_CANCELLED')
        throw classifyError(error)
      }
    } finally {
      const remaining = (this.activePrompts.get(sessionId) ?? 1) - 1
      if (remaining > 0) {
        this.activePrompts.set(sessionId, remaining)
      } else {
        this.activePrompts.delete(sessionId)
        if (session && this.sessions.get(sessionId) === session) {
          if (session.disconnected || !session.process) {
            this.sessions.delete(sessionId)
          } else {
            this.touchSession(sessionId, session)
            this.scheduleIdleEviction(sessionId, session)
          }
        }
        this.evictExcessSessions(sessionId)
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.configGeneration += 1
    this.catalog.reset()
    for (const sessionId of this.idleTimers.keys()) this.clearIdleTimer(sessionId)
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled([...sessions.map(session => session.close()), ...this.retiring])
    this.retiring.clear()
    await this.store.close()
  }
}
