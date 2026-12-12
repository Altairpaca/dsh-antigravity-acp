import type {} from '@deepseek-ai/dsh-session'
import type { AcpMode } from './constants.ts'

export interface AntigravityToolDiff {
  readonly path?: string
  readonly oldText?: string
  readonly newText?: string
  readonly unified?: string
}

export interface AntigravityToolLocation {
  readonly path: string
  readonly line?: number
}

export interface AntigravityToolCallRecord {
  readonly turn: number
  readonly step: number
  readonly toolCallId: string
  readonly title: string
  readonly kind: string
  /** ACP programmatic name; separate from the free-form title. */
  readonly toolName?: string
  readonly mcpServer?: string
  /** Insert before this assistant block (zero-based); absent in legacy snapshots. */
  readonly beforeBlock?: number
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  readonly input?: unknown
  readonly output?: string
  readonly outputTruncated?: boolean
  readonly diff?: AntigravityToolDiff
  readonly locations?: readonly AntigravityToolLocation[]
  readonly exitCode?: number
  readonly error?: string
  readonly updatedAt: number
}

/** One question agy asked, as DSH presented it (options = what agy offered). */
export interface AntigravityQuestionRow {
  readonly id: string
  readonly question: string
  readonly options: readonly string[]
  readonly multiSelect?: boolean
  /** The user supplied something for this question (a choice or free text). */
  readonly answered: boolean
}

/**
 * One agy `ask_question` round trip: the questions/options agy offered on the
 * way in and the exact form `content` sent back over ACP. This is the record
 * that makes "did the answer actually reach agy?" answerable from the timeline.
 */
export interface AntigravityQuestionRecord {
  readonly turn: number
  readonly step: number
  readonly at: number
  /** agy's form message, e.g. "The agent has 3 questions." Never a question itself. */
  readonly message?: string
  readonly questions: readonly AntigravityQuestionRow[]
  /** Present when answers were returned; absent when the form was declined. */
  readonly content?: Record<string, unknown>
  readonly declined: boolean
  /** Why the form was declined (no DSH answerer, cancelled turn, ...). */
  readonly reason?: string
  /** Answers DSH could not encode faithfully into agy's schema. */
  readonly issues?: readonly string[]
  readonly updatedAt: number
}

export interface AntigravityPlanEntry {
  readonly id?: string
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
  readonly priority?: string
}

export interface AntigravityPlanRecord {
  readonly turn: number
  readonly step: number
  readonly entries: readonly AntigravityPlanEntry[]
  readonly markdown?: string
  readonly updatedAt: number
}

export interface AntigravitySubagentRecord {
  readonly turn: number
  readonly step: number
  readonly runId: string
  readonly role?: string
  readonly route?: string
  readonly provider?: string
  readonly mode?: 'one-shot' | 'continuable'
  readonly status: 'running' | 'completed' | 'failed' | 'aborted'
  readonly summary?: string
  readonly error?: string
  readonly updatedAt: number
}

export interface AntigravityCommandRecord {
  readonly turn: number
  readonly step: number
  readonly command: string
  readonly args?: string
  readonly status: 'running' | 'completed' | 'failed'
  readonly silent?: boolean
  readonly summary?: string
  readonly error?: string
  readonly updatedAt: number
}

export interface AcpUsageSnapshot {
  readonly used: number
  readonly size: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedInputTokens?: number
  readonly tier?: string
}

export interface AcpAvailableCommand {
  readonly name: string
  readonly description?: string
  readonly inputHint?: string
}

export interface SubagentRoleRoute {
  readonly role: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
  readonly description?: string
}

export interface PromptAppendSectionPreview {
  readonly name: string
  readonly included: boolean
  readonly reason: string
  readonly charCount: number
  readonly preview: string
}

export interface PromptAppendPreview {
  readonly presetId: string | null
  readonly appendText: string
  readonly totalChars: number
  readonly sections: readonly PromptAppendSectionPreview[]
}

export interface McpGatewayToolInfo {
  readonly name: string
  readonly source: string
  readonly description: string
  readonly access: 'read' | 'write'
  readonly enabledByDefault: boolean
  readonly selected: boolean
  readonly requiresApproval: boolean
}

export interface McpGatewaySelection {
  readonly enabledTools: readonly string[]
  readonly allowWriteTools: boolean
  readonly enabledPlugins: readonly string[]
}

export interface SessionBinding {
  readonly agySessionId: string
  readonly cwd: string
  readonly forwardedMessageIds: readonly string[]
  readonly lastUserSignature?: string
  readonly mode?: AcpMode
  readonly title?: string
  readonly contextWindow?: number
  readonly tier?: string
  readonly additionalDirectories?: readonly string[]
  readonly parentAgySessionId?: string
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:antigravity/tool-call': AntigravityToolCallRecord
    'plugin:antigravity/plan': AntigravityPlanRecord
    'plugin:antigravity/subagent': AntigravitySubagentRecord
    'plugin:antigravity/command': AntigravityCommandRecord
    'plugin:antigravity/question': AntigravityQuestionRecord
  }
}

/** DSH-owned permission knobs sampled from the current conversation. */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type ApprovalPolicy = 'ask' | 'never'
export type PermissionApproval = 'dsh' | 'allow' | 'deny'

export interface DshPermissionSnapshot {
  readonly available: boolean
  readonly preset: string | null
  readonly sandbox: SandboxMode | null
  readonly approval: ApprovalPolicy | null
}

/** One resolved permission plan for an AGY conversation. */
export interface EffectivePermission {
  readonly source: 'dsh' | 'manual'
  /** Whether the agy process receives `--sandbox`. */
  readonly sandbox: boolean
  /** Whether ACP tool requests are answered without asking (and `--dangerously-skip-permissions`). */
  readonly autoApproveTools: boolean
  /** How ACP `session/request_permission` is answered. */
  readonly approval: PermissionApproval
  /** ACP mode the conversation starts in. */
  readonly mode: AcpMode
  readonly reasons: readonly string[]
}

/** Per-conversation override selected inside an Antigravity conversation. */
export interface SessionPermissionOverride {
  readonly sandbox?: boolean
  readonly autoApproveTools?: boolean
  readonly approval?: PermissionApproval
  readonly mode?: AcpMode
}

export interface PermissionStatus {
  readonly sessionId: string
  readonly dsh: DshPermissionSnapshot
  readonly effective: EffectivePermission
  /** Launch flags of the process currently backing the conversation, when any. */
  readonly live: { readonly sandbox: boolean; readonly autoApproveTools: boolean } | null
  readonly override: SessionPermissionOverride | null
  /** True when the live process flags no longer match the resolved plan. */
  readonly stale: boolean
  readonly running: boolean
}

export interface AntigravityModelInfo {
  readonly id: string
  readonly name: string
}

export interface DshProviderModels {
  readonly provider: string
  readonly name: string
  readonly models: readonly AntigravityModelInfo[]
}

/** Model directories used by the subagent checkbox editors. */
export interface SubagentModelCatalog {
  readonly agy: readonly AntigravityModelInfo[]
  readonly dsh: readonly DshProviderModels[]
  /** True when the AGY list is the last good snapshot rather than a fresh probe. */
  readonly stale?: boolean
  readonly updatedAt?: number | null
}

export interface UsageQuotaBucket {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly window?: string
  readonly remainingFraction: number | null
  readonly resetTime?: string | null
  readonly disabled?: boolean
}

export interface UsageQuotaGroup {
  readonly name: string
  readonly description?: string
  readonly buckets: readonly UsageQuotaBucket[]
}

export type UsageQuotaState = 'idle' | 'refreshing' | 'ready' | 'stale' | 'unavailable'

export interface UsageQuotaStatus {
  readonly status: UsageQuotaState
  readonly checkedAt: number | null
  readonly updatedAt: number | null
  readonly errorCode: string | null
  readonly description: string | null
  readonly groups: readonly UsageQuotaGroup[]
}

// ---------------------------------------------------------------------------
// Official CLI lifecycle (install / update / sign-in).
//
// The plugin never reads or writes OAuth material. It only runs the official
// `agy` executable: `--version`, `login --status`, `login --no-browser`, and the
// official release manifest used by Google's own installer.
// ---------------------------------------------------------------------------

/** Current executable as resolved through the configured `binaryPath`. */
export interface CliBinaryStatus {
  readonly configured: string
  readonly path: string | null
  readonly available: boolean
  readonly version: string | null
  readonly errorCode: string | null
}

/** Latest published CLI release, read from the official manifest. */
export interface CliReleaseStatus {
  readonly latestVersion: string | null
  /** null when either side of the comparison is unknown. */
  readonly updateAvailable: boolean | null
  readonly checkedAt: number | null
  readonly errorCode: string | null
}

export interface CliPlatformStatus {
  /** Official manifest key, e.g. `linux_amd64`. null when unsupported here. */
  readonly id: string | null
  readonly installable: boolean
  /** Absolute path the installer would replace when run now. */
  readonly targetPath: string
}

export interface CliAuthStatus {
  /** Whether the CLI binary could be resolved and probed at all. */
  readonly available: boolean
  readonly signedIn: boolean | null
  readonly account: string | null
  readonly method: string | null
  readonly checkedAt: number | null
  readonly errorCode: string | null
}

export type CliInstallStage =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'installing'
  | 'done'
  | 'failed'

export interface CliInstallStatus {
  readonly active: boolean
  readonly stage: CliInstallStage
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly fromVersion: string | null
  readonly toVersion: string | null
  readonly receivedBytes: number
  readonly totalBytes: number | null
  readonly errorCode: string | null
  readonly targetPath: string | null
}

export type CliLoginPhase =
  | 'idle'
  | 'starting'
  | 'waiting-code'
  | 'submitting'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export interface CliLoginStatus {
  readonly phase: CliLoginPhase
  /** Official sign-in URL printed by `agy login --no-browser`. */
  readonly url: string | null
  readonly startedAt: number | null
  readonly finishedAt: number | null
  /** Account confirmed by `agy login --status` after a successful sign-in. */
  readonly account: string | null
  readonly errorCode: string | null
  /** Last diagnostic line with any token-like text redacted. */
  readonly message: string | null
}

/** One owner-authenticated snapshot behind the Settings connection card. */
export interface CliStatusPayload {
  readonly binary: CliBinaryStatus
  readonly release: CliReleaseStatus
  readonly platform: CliPlatformStatus
  readonly auth: CliAuthStatus
  readonly install: CliInstallStatus
  readonly login: CliLoginStatus
}
