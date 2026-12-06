import { homedir } from 'node:os'
import { resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import {
  ACP_MODES,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_PROMPT_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STOP_GRACE_MS,
  type AcpMode,
} from '../shared/constants.ts'
import type { SubagentRoleRoute } from '../shared/types.ts'

export interface AntigravityConfig {
  binaryPath: string
  discoveryWorkspace: string
  sandbox: boolean
  autoApproveTools: boolean
  allowNonLocalhost: boolean
  generateTitle: boolean
  showToolUpdates: boolean
  defaultMode: AcpMode
  requestTimeoutMs: number
  stopGraceMs: number
  contextWindow: number
  maxPromptBytes: number
  subagentRoute: string
  subagentRoleRoutes: Record<string, string>
  subagentProviderEnabled: boolean
  subagentDefaultMode: 'one-shot' | 'continuable'
  enablePromptAppend: boolean
  enableMcpGateway: boolean
  mcpGatewayAllowWrite: boolean
  mcpGatewayAllowedPlugins: string[]
  additionalDirectories: string[]
}

export const DEFAULT_CONFIG: AntigravityConfig = {
  binaryPath: 'agy',
  discoveryWorkspace: '',
  sandbox: true,
  autoApproveTools: false,
  allowNonLocalhost: false,
  generateTitle: false,
  showToolUpdates: true,
  defaultMode: 'default',
  requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  stopGraceMs: DEFAULT_STOP_GRACE_MS,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxPromptBytes: DEFAULT_MAX_PROMPT_BYTES,
  subagentRoute: '',
  subagentRoleRoutes: {},
  subagentProviderEnabled: true,
  subagentDefaultMode: 'one-shot',
  enablePromptAppend: true,
  enableMcpGateway: true,
  mcpGatewayAllowWrite: false,
  mcpGatewayAllowedPlugins: ['dsh-memory'],
  additionalDirectories: [],
}

export const Config = z.object({
  binaryPath: z.string().default(DEFAULT_CONFIG.binaryPath).volatile(),
  discoveryWorkspace: z.string().default(DEFAULT_CONFIG.discoveryWorkspace).volatile(),
  sandbox: z.boolean().default(DEFAULT_CONFIG.sandbox).volatile(),
  autoApproveTools: z.boolean().default(DEFAULT_CONFIG.autoApproveTools).volatile(),
  allowNonLocalhost: z.boolean().default(DEFAULT_CONFIG.allowNonLocalhost).volatile(),
  generateTitle: z.boolean().default(DEFAULT_CONFIG.generateTitle).volatile(),
  showToolUpdates: z.boolean().default(DEFAULT_CONFIG.showToolUpdates).volatile(),
  defaultMode: z.union([...ACP_MODES]).default(DEFAULT_CONFIG.defaultMode).volatile(),
  requestTimeoutMs: z.natural().default(DEFAULT_CONFIG.requestTimeoutMs).volatile(),
  stopGraceMs: z.natural().default(DEFAULT_CONFIG.stopGraceMs).volatile(),
  contextWindow: z.natural().default(DEFAULT_CONFIG.contextWindow).volatile(),
  maxPromptBytes: z.natural().default(DEFAULT_CONFIG.maxPromptBytes).volatile(),
  subagentRoute: z.string().default(DEFAULT_CONFIG.subagentRoute).volatile(),
  subagentRoleRoutes: z.dict(z.string()).default({}).volatile(),
  subagentProviderEnabled: z.boolean().default(DEFAULT_CONFIG.subagentProviderEnabled).volatile(),
  subagentDefaultMode: z.union(['one-shot', 'continuable']).default(DEFAULT_CONFIG.subagentDefaultMode).volatile(),
  enablePromptAppend: z.boolean().default(DEFAULT_CONFIG.enablePromptAppend).volatile(),
  enableMcpGateway: z.boolean().default(DEFAULT_CONFIG.enableMcpGateway).volatile(),
  mcpGatewayAllowWrite: z.boolean().default(DEFAULT_CONFIG.mcpGatewayAllowWrite).volatile(),
  mcpGatewayAllowedPlugins: z.array(z.string()).default([...DEFAULT_CONFIG.mcpGatewayAllowedPlugins]).volatile(),
  additionalDirectories: z.array(z.string()).default([]).volatile(),
})

function isForbiddenRecursiveProvider(provider: string): boolean {
  const lower = provider.trim().toLowerCase()
  return (
    lower === 'antigravity'
    || lower === 'antigravity-native'
    || lower === 'agy'
    || lower.startsWith('antigravity:')
    || lower.startsWith('antigravity-')
  )
}

export function parseSubagentRoute(raw: string | undefined, role = 'default'): SubagentRoleRoute | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  // Supports "provider/model" or "provider/model@effort"
  const slashIdx = trimmed.indexOf('/')
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    throw new Error(`Invalid subagent route "${trimmed}": expected "<provider>/<model>[@<effort>]".`)
  }
  const provider = trimmed.slice(0, slashIdx).trim()
  const rest = trimmed.slice(slashIdx + 1).trim()
  if (!provider || !rest) {
    throw new Error(`Invalid subagent route "${trimmed}": provider and model must be non-empty.`)
  }
  if (isForbiddenRecursiveProvider(provider)) {
    throw new Error(`Subagent route "${trimmed}" cannot target Antigravity recursively.`)
  }
  const atIdx = rest.lastIndexOf('@')
  if (atIdx > 0 && atIdx < rest.length - 1) {
    return {
      role,
      provider,
      model: rest.slice(0, atIdx).trim(),
      reasoningEffort: rest.slice(atIdx + 1).trim(),
    }
  }
  return { role, provider, model: rest }
}

export function parseSubagentRoleRoutes(
  config: Pick<AntigravityConfig, 'subagentRoute' | 'subagentRoleRoutes'>,
): Map<string, SubagentRoleRoute> {
  const map = new Map<string, SubagentRoleRoute>()
  const defaultRoute = parseSubagentRoute(config.subagentRoute, 'default')
  if (defaultRoute) {
    map.set('default', defaultRoute)
  }
  if (config.subagentRoleRoutes) {
    for (const [roleName, spec] of Object.entries(config.subagentRoleRoutes)) {
      const normalizedRole = roleName.trim().toLowerCase()
      if (!normalizedRole || !spec?.trim()) continue
      const parsed = parseSubagentRoute(spec, normalizedRole)
      if (parsed) map.set(normalizedRole, parsed)
    }
  }
  return map
}

function unwrapVolatile<T>(value: unknown): T | undefined {
  if (value !== null && typeof value === 'object' && 'get' in value && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): T }).get()
  }
  return value as T | undefined
}

export function resolveConfig(input?: Record<string, unknown>): AntigravityConfig {
  const source = (input ?? {}) as Record<string, unknown>
  const resolved = {} as AntigravityConfig
  const define = <K extends keyof AntigravityConfig>(key: K, fallback: AntigravityConfig[K]) => {
    Object.defineProperty(resolved, key, {
      enumerable: true,
      get() {
        const value = unwrapVolatile<AntigravityConfig[K]>(source[key])
        return value === undefined ? fallback : value
      },
    })
  }
  for (const key of Object.keys(DEFAULT_CONFIG) as (keyof AntigravityConfig)[]) {
    define(key, DEFAULT_CONFIG[key])
  }
  return resolved
}

export function snapshotConfig(config: Partial<AntigravityConfig>): AntigravityConfig {
  return {
    binaryPath: (config.binaryPath ?? DEFAULT_CONFIG.binaryPath).trim() || DEFAULT_CONFIG.binaryPath,
    discoveryWorkspace: (config.discoveryWorkspace ?? DEFAULT_CONFIG.discoveryWorkspace).trim(),
    sandbox: config.sandbox ?? DEFAULT_CONFIG.sandbox,
    autoApproveTools: config.autoApproveTools ?? DEFAULT_CONFIG.autoApproveTools,
    allowNonLocalhost: config.allowNonLocalhost ?? DEFAULT_CONFIG.allowNonLocalhost,
    generateTitle: config.generateTitle ?? DEFAULT_CONFIG.generateTitle,
    showToolUpdates: config.showToolUpdates ?? DEFAULT_CONFIG.showToolUpdates,
    defaultMode: ACP_MODES.includes(config.defaultMode as AcpMode)
      ? (config.defaultMode as AcpMode)
      : DEFAULT_CONFIG.defaultMode,
    requestTimeoutMs: positiveInt(config.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs),
    stopGraceMs: positiveInt(config.stopGraceMs, DEFAULT_CONFIG.stopGraceMs),
    contextWindow: positiveInt(config.contextWindow, DEFAULT_CONFIG.contextWindow),
    maxPromptBytes: positiveInt(config.maxPromptBytes, DEFAULT_CONFIG.maxPromptBytes),
    subagentRoute: (config.subagentRoute ?? DEFAULT_CONFIG.subagentRoute).trim(),
    subagentRoleRoutes: { ...(config.subagentRoleRoutes ?? {}) },
    subagentProviderEnabled: config.subagentProviderEnabled ?? DEFAULT_CONFIG.subagentProviderEnabled,
    subagentDefaultMode: config.subagentDefaultMode === 'continuable' ? 'continuable' : 'one-shot',
    enablePromptAppend: config.enablePromptAppend ?? DEFAULT_CONFIG.enablePromptAppend,
    enableMcpGateway: config.enableMcpGateway ?? DEFAULT_CONFIG.enableMcpGateway,
    mcpGatewayAllowWrite: config.mcpGatewayAllowWrite ?? DEFAULT_CONFIG.mcpGatewayAllowWrite,
    mcpGatewayAllowedPlugins: [...(config.mcpGatewayAllowedPlugins ?? DEFAULT_CONFIG.mcpGatewayAllowedPlugins)],
    additionalDirectories: [...(config.additionalDirectories ?? [])],
  }
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

export function resolveDiscoveryWorkspace(config: Pick<AntigravityConfig, 'discoveryWorkspace'>): string {
  const configured = config.discoveryWorkspace?.trim()
  if (configured) return resolve(configured)
  return process.cwd() || homedir()
}
