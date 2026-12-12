export const PLUGIN_ID = '@altairpaca/dsh-antigravity'
export const PLUGIN_NAME = 'antigravity'
export const PROVIDER_ID = 'antigravity'
export const LOCALE_NS = 'antigravity'

export const PLUGIN_RECORD_TYPES = {
  toolCall: 'plugin:antigravity/tool-call',
  plan: 'plugin:antigravity/plan',
  subagent: 'plugin:antigravity/subagent',
  command: 'plugin:antigravity/command',
  question: 'plugin:antigravity/question',
} as const

export type PluginRecordKind = (typeof PLUGIN_RECORD_TYPES)[keyof typeof PLUGIN_RECORD_TYPES]

export const ACP_MODES = ['default', 'accept-edits', 'plan'] as const
export type AcpMode = (typeof ACP_MODES)[number]

export const TEAM_MCP_MODES = ['off', 'read-only', 'collaborate'] as const
export type TeamMcpMode = (typeof TEAM_MCP_MODES)[number]

export const DEFAULT_CONTEXT_WINDOW = 1_048_576
/**
 * How long one discovered model catalogue may answer new prompts before agy is
 * probed again. This is a REPEAT-USE window, not a display expiry: `agy acp` is
 * a whole subprocess plus a handful of upstream calls, and probing once per
 * turn bought nothing — the ACP session still validates the model when it is
 * applied. Ten minutes keeps a retired model from being selectable for long
 * while dropping the per-turn probe; the settings UI may raise it to an hour.
 */
export const DEFAULT_CATALOG_VALIDATE_MS = 10 * 60_000
export const MIN_CATALOG_VALIDATE_MS = 30_000
export const MAX_CATALOG_VALIDATE_MS = 60 * 60_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
export const DEFAULT_STOP_GRACE_MS = 5_000
export const USAGE_AUTO_REFRESH_COALESCE_MS = 15_000
export const USAGE_AUTO_RETRY_MS = 30_000
export const DEFAULT_MAX_PROMPT_BYTES = 180_000
export const MAX_SINGLE_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_TURN_IMAGE_BYTES = 20 * 1024 * 1024
/**
 * Fallback maximum request dimension when a block carries no usable width or
 * height (0.3.0 `ImageRequestTarget` requires both). Intrinsic dimensions are
 * used whenever the durable attachment reference has them.
 */
export const MAX_SINGLE_IMAGE_DIMENSION = 4096
/** Largest attached file this plugin embeds as ACP text context. */
export const MAX_EMBEDDED_TEXT_BYTES = 1024 * 1024

/** Native agy commands known to execute silently without emitting agent_message_chunk. */
export const SILENT_NATIVE_COMMANDS = new Set<string>(['compact'])
