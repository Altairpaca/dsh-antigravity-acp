/**
 * Shared, display-oriented metadata for every Antigravity profile setting.
 *
 * The Host owns the authoritative schema (`src/host/config.ts`); this module
 * exists so the Settings UI can render every field and label its REAL effect
 * boundary without guessing. The effect vocabulary mirrors where the adapter
 * reads a value:
 *
 * - `next-conversation` — sampled when a new AGY conversation (ACP session or
 *   its launcher) starts. Running conversations keep the value they started
 *   with; nothing is interrupted.
 * - `next-turn` — copied onto live sessions and read per prompt/permission
 *   decision, so the next turn of an already-running conversation sees it.
 * - `catalog` — sampled by the next model-catalog discovery.
 */

export type ConfigEffect = 'next-conversation' | 'next-turn' | 'catalog'

export type ConfigFieldKind = 'text' | 'number' | 'checkbox' | 'mode' | 'string-list' | 'route-list' | 'role-map'

export type ConfigGroup = 'connection' | 'defaults' | 'subagents' | 'advanced'

export interface ConfigFieldMeta {
  readonly key: string
  readonly kind: ConfigFieldKind
  readonly group: ConfigGroup
  readonly effect: ConfigEffect
  /** i18n key under `ui.` — defaults to the field key when omitted. */
  readonly label?: string
  /** i18n key for the one-sentence help text. */
  readonly hint?: string
  /** Advanced fields stay behind one disclosure inside their group. */
  readonly advanced?: boolean
  /** Parsed for compatibility with old profile patches but not exposed in settings. */
  readonly legacy?: boolean
}

export const CONFIG_FIELDS: readonly ConfigFieldMeta[] = [
  // 连接与模型
  { key: 'binaryPath', kind: 'text', group: 'connection', effect: 'next-conversation' },
  { key: 'discoveryWorkspace', kind: 'text', group: 'connection', effect: 'catalog' },

  // 默认行为（下个 AGY 对话）
  { key: 'defaultMode', kind: 'mode', group: 'defaults', effect: 'next-conversation' },
  { key: 'permissionFollowDsh', kind: 'checkbox', group: 'defaults', effect: 'next-conversation', hint: 'permissionFollowDshHint' },
  { key: 'sandbox', kind: 'checkbox', group: 'defaults', effect: 'next-conversation', label: 'sandboxOverride', hint: 'sandboxOverrideHint' },
  { key: 'autoApproveTools', kind: 'checkbox', group: 'defaults', effect: 'next-conversation', label: 'autoApproveOverride', hint: 'autoApproveOverrideHint' },
  { key: 'permissionOverrideApproval', kind: 'text', group: 'defaults', effect: 'next-turn', label: 'permissionApprovalOverride', hint: 'permissionApprovalOverrideHint' },
  { key: 'additionalDirectories', kind: 'string-list', group: 'defaults', effect: 'next-conversation' },
  { key: 'enablePromptAppend', kind: 'checkbox', group: 'defaults', effect: 'next-conversation' },
  { key: 'enableMcpGateway', kind: 'checkbox', group: 'defaults', effect: 'next-conversation' },
  { key: 'mcpGatewayAllowWrite', kind: 'checkbox', group: 'defaults', effect: 'next-conversation' },
  { key: 'mcpGatewayAllowedPlugins', kind: 'string-list', group: 'defaults', effect: 'next-conversation' },

  // 子智能体
  { key: 'subagentProviderEnabled', kind: 'checkbox', group: 'subagents', effect: 'next-conversation', legacy: true },
  { key: 'subagentDefaultMode', kind: 'text', group: 'subagents', effect: 'next-conversation', legacy: true },
  { key: 'teamMcpMode', kind: 'text', group: 'subagents', effect: 'next-conversation', hint: 'teamMcpModeHint' },
  { key: 'subagentModels', kind: 'string-list', group: 'subagents', effect: 'next-conversation', legacy: true },
  { key: 'bridgeAllowedRoutes', kind: 'route-list', group: 'subagents', effect: 'next-conversation', hint: 'bridgeAllowedRoutesHint' },
  { key: 'subagentRoute', kind: 'text', group: 'subagents', effect: 'next-conversation', label: 'legacySubagentRoute', hint: 'legacySubagentRouteHint', advanced: true },
  { key: 'subagentRoleRoutes', kind: 'role-map', group: 'subagents', effect: 'next-conversation', advanced: true },
  { key: 'forwardAgentMessages', kind: 'checkbox', group: 'subagents', effect: 'next-turn', hint: 'forwardAgentMessagesHint' },

  // 高级与诊断
  { key: 'requestTimeoutMs', kind: 'number', group: 'advanced', effect: 'next-conversation' },
  { key: 'stopGraceMs', kind: 'number', group: 'advanced', effect: 'next-conversation' },
  { key: 'contextWindow', kind: 'number', group: 'advanced', effect: 'next-conversation' },
  // Reuse window for a discovered catalogue: affects the next discovery, never
  // discards the last good snapshot.
  { key: 'catalogTtlMs', kind: 'number', group: 'advanced', effect: 'next-turn', hint: 'catalogTtlMsHint' },
  { key: 'maxPromptBytes', kind: 'number', group: 'advanced', effect: 'next-turn' },
  { key: 'sessionIdleTtlMs', kind: 'number', group: 'advanced', effect: 'next-turn' },
  { key: 'maxCachedSessions', kind: 'number', group: 'advanced', effect: 'next-turn' },
  { key: 'allowNonLocalhost', kind: 'checkbox', group: 'advanced', effect: 'next-conversation' },
  { key: 'generateTitle', kind: 'checkbox', group: 'advanced', effect: 'next-turn' },
  { key: 'showToolUpdates', kind: 'checkbox', group: 'advanced', effect: 'next-turn' },
  // Diagnostic only: log the agy → DSH question round trip (questions, options,
  // the content sent back over ACP). Changes no behaviour.
  { key: 'debugElicitation', kind: 'checkbox', group: 'advanced', effect: 'next-turn', hint: 'debugElicitationHint' },
  // Display-only: the sidebar reads the stored document, so saving flips it live.
  // It is a client render decision, not an AGY process setting.
  { key: 'showSidebarQuota', kind: 'checkbox', group: 'advanced', effect: 'next-turn', hint: 'showSidebarQuotaHint' },
  { key: 'showSidebarQuotaScope', kind: 'text', group: 'advanced', effect: 'next-turn', label: 'showSidebarQuotaScope', hint: 'showSidebarQuotaScopeHint' },
]

const byKey = new Map(CONFIG_FIELDS.map(field => [field.key, field]))

export function configFieldMeta(key: string): ConfigFieldMeta | undefined {
  return byKey.get(key)
}

export function configFieldsOf(group: ConfigGroup): readonly ConfigFieldMeta[] {
  return CONFIG_FIELDS.filter(field => field.group === group)
}

export const EFFECT_LABELS: Record<ConfigEffect, string> = {
  'next-conversation': 'effectNextConversation',
  'next-turn': 'effectNextTurn',
  catalog: 'effectCatalog',
}
