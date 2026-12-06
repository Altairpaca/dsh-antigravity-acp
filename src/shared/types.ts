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
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  readonly input?: unknown
  readonly output?: string
  readonly diff?: AntigravityToolDiff
  readonly locations?: readonly AntigravityToolLocation[]
  readonly exitCode?: number
  readonly error?: string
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
  }
}
