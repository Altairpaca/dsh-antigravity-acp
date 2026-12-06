export const PLUGIN_ID = '@altairpaca/dsh-antigravity'
export const PLUGIN_NAME = 'antigravity'
export const PROVIDER_ID = 'antigravity'
export const LOCALE_NS = 'antigravity'

export const PLUGIN_RECORD_TYPES = {
  toolCall: 'plugin:antigravity/tool-call',
  plan: 'plugin:antigravity/plan',
  subagent: 'plugin:antigravity/subagent',
  command: 'plugin:antigravity/command',
} as const

export type PluginRecordKind = (typeof PLUGIN_RECORD_TYPES)[keyof typeof PLUGIN_RECORD_TYPES]

export const ACP_MODES = ['default', 'accept-edits', 'plan'] as const
export type AcpMode = (typeof ACP_MODES)[number]

export const DEFAULT_CONTEXT_WINDOW = 1_048_576
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
export const DEFAULT_STOP_GRACE_MS = 5_000
export const DEFAULT_MAX_PROMPT_BYTES = 180_000
export const MAX_SINGLE_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_TURN_IMAGE_BYTES = 20 * 1024 * 1024

/** Native agy commands known to execute silently without emitting agent_message_chunk. */
export const SILENT_NATIVE_COMMANDS = new Set<string>(['compact'])
