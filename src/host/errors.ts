import { LlmError, type BuiltinLlmFailureCode } from '@deepseek-ai/dsh-llm'

export type AntigravityErrorCode =
  | 'ACP_TIMEOUT'
  | 'ACP_CANCELLED'
  | 'ACP_STDIO_UNAVAILABLE'
  | 'ACP_AUTH_REQUIRED'
  | 'ACP_RPC_ERROR'
  | 'ACP_DISCONNECTED'
  | 'ACP_CONFIG_CHANGED'
  | 'ACP_DISPOSED'
  | 'ACP_NON_LOCALHOST_DISABLED'
  | 'ACP_MODEL_FAMILY_LOCKED'
  | 'ACP_WORKSPACE_CHANGED'
  | 'ACP_HISTORY_DIVERGED'
  | 'ACP_DUPLICATE_PROMPT'
  | 'ACP_EMPTY_PROMPT'
  | 'ACP_EMPTY_RESPONSE'
  | 'ACP_PERMISSION_DENIED'
  | 'ACP_IMAGE_UNSUPPORTED'
  | 'ACP_ATTACHMENT_READ_FAILED'
  | 'ACP_MODEL_UNAVAILABLE'
  | 'ACP_EFFORT_UNAVAILABLE'
  | 'ACP_MODE_UNAVAILABLE'
  | 'ACP_CONCURRENT_PROMPT_REJECTED'
  | 'ACP_SUBAGENTS_UNAVAILABLE'
  | 'ACP_PROMPT_TOO_LARGE'
  | 'ACP_SESSION_UNAVAILABLE'
  | 'ACP_TITLE_DISABLED'
  | 'ACP_UNSUPPORTED_PURPOSE'
  | 'ACP_MCP_WRITE_FORBIDDEN'
  | 'ACP_FORK_UNAVAILABLE'
  | 'USAGE_TIMEOUT'
  | 'USAGE_UNAVAILABLE'
  | 'USAGE_INVALID_RESPONSE'

export class AntigravityError extends Error {
  readonly code: AntigravityErrorCode

  constructor(code: AntigravityErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AntigravityError'
    this.code = code
  }
}

export function createLlmError(message: string, code: AntigravityErrorCode | BuiltinLlmFailureCode): LlmError {
  return new LlmError(message, code as BuiltinLlmFailureCode)
}

export function isAuthRequiredError(error: unknown): boolean {
  if (error instanceof AntigravityError && error.code === 'ACP_AUTH_REQUIRED') return true
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (code === -32000 || code === 'ACP_AUTH_REQUIRED') return true
  }
  return false
}
