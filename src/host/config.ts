import { homedir } from 'node:os'
import { resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import {
  ACP_MODES,
  DEFAULT_CATALOG_VALIDATE_MS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_PROMPT_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STOP_GRACE_MS,
  MAX_CATALOG_VALIDATE_MS,
  MIN_CATALOG_VALIDATE_MS,
  TEAM_MCP_MODES,
  type AcpMode,
  type TeamMcpMode,
} from '../shared/constants.ts'
import { CONFIG_FIELDS } from '../shared/config-meta.ts'
import type { PermissionApproval, SubagentRoleRoute } from '../shared/types.ts'

export interface AntigravityConfig {
  binaryPath: string
  discoveryWorkspace: string
  sandbox: boolean
  autoApproveTools: boolean
  allowNonLocalhost: boolean
  generateTitle: boolean
  showToolUpdates: boolean
  /**
   * Show the Antigravity quota card in the Web sidebar footer. This is a pure
   * display decision owned by the client; the Host only stores it so the
   * settings page and the sidebar read the same document.
   */
  showSidebarQuota: boolean
  /**
   * Where the sidebar quota card appears. `antigravity` limits it to
   * conversations whose model selection is this plugin's provider; `always`
   * shows it in every conversation. Display-only, like `showSidebarQuota`.
   */
  showSidebarQuotaScope: 'antigravity' | 'always'
  /** Forward DSH agent/team messages into the AGY conversation as user prompts. */
  forwardAgentMessages: boolean
  defaultMode: AcpMode
  /** Follow the current DSH conversation's sandbox/approval knobs. */
  permissionFollowDsh: boolean
  /** How ACP permission requests are answered when not following DSH. */
  permissionOverrideApproval: PermissionApproval
  requestTimeoutMs: number
  stopGraceMs: number
  contextWindow: number
  /** Reuse window for a discovered model catalogue before agy is probed again. */
  catalogTtlMs: number
  maxPromptBytes: number
  sessionIdleTtlMs: number
  maxCachedSessions: number
  subagentModels: string[]
  bridgeAllowedRoutes: string[]
  subagentRoute: string
  subagentRoleRoutes: Record<string, string>
  subagentProviderEnabled: boolean
  subagentDefaultMode: 'one-shot' | 'continuable'
  teamMcpMode: TeamMcpMode
  enablePromptAppend: boolean
  /**
   * Log every agy → DSH question round trip (derived questions + options, the
   * exact `content` returned over ACP, and any lossy mapping). Off by default:
   * it is a diagnostic, not a behaviour switch.
   */
  debugElicitation: boolean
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
  // Off by default: a fresh install shows no quota surface and runs no poll.
  showSidebarQuota: false,
  showSidebarQuotaScope: 'antigravity',
  forwardAgentMessages: true,
  defaultMode: 'default',
  permissionFollowDsh: true,
  permissionOverrideApproval: 'dsh',
  requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  stopGraceMs: DEFAULT_STOP_GRACE_MS,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  catalogTtlMs: DEFAULT_CATALOG_VALIDATE_MS,
  maxPromptBytes: DEFAULT_MAX_PROMPT_BYTES,
  sessionIdleTtlMs: 15 * 60 * 1000,
  maxCachedSessions: 6,
  subagentModels: [],
  bridgeAllowedRoutes: [],
  subagentRoute: '',
  subagentRoleRoutes: {},
  subagentProviderEnabled: true,
  subagentDefaultMode: 'one-shot',
  teamMcpMode: 'off',
  enablePromptAppend: true,
  debugElicitation: false,
  enableMcpGateway: true,
  mcpGatewayAllowWrite: false,
  mcpGatewayAllowedPlugins: [
    'dsh-memory',
    'dsh-tool-cordis',
    'dsh-plugin-market',
    'dsh-plugin-manager',
    'dsh-tool-skill',
  ],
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
  showSidebarQuota: z.boolean().default(DEFAULT_CONFIG.showSidebarQuota).volatile(),
  showSidebarQuotaScope: z.union(['antigravity', 'always']).default(DEFAULT_CONFIG.showSidebarQuotaScope).volatile(),
  forwardAgentMessages: z.boolean().default(DEFAULT_CONFIG.forwardAgentMessages).volatile(),
  defaultMode: z.union([...ACP_MODES]).default(DEFAULT_CONFIG.defaultMode).volatile(),
  permissionFollowDsh: z.boolean().default(DEFAULT_CONFIG.permissionFollowDsh).volatile(),
  permissionOverrideApproval: z.union(['dsh', 'allow', 'deny']).default(DEFAULT_CONFIG.permissionOverrideApproval).volatile(),
  requestTimeoutMs: z.natural().default(DEFAULT_CONFIG.requestTimeoutMs).volatile(),
  catalogTtlMs: z.natural().default(DEFAULT_CONFIG.catalogTtlMs).volatile(),
  stopGraceMs: z.natural().default(DEFAULT_CONFIG.stopGraceMs).volatile(),
  contextWindow: z.natural().default(DEFAULT_CONFIG.contextWindow).volatile(),
  maxPromptBytes: z.natural().default(DEFAULT_CONFIG.maxPromptBytes).volatile(),
  sessionIdleTtlMs: z.natural().default(DEFAULT_CONFIG.sessionIdleTtlMs).volatile(),
  maxCachedSessions: z.natural().default(DEFAULT_CONFIG.maxCachedSessions).volatile(),
  subagentModels: z.array(z.string()).default([]).volatile(),
  bridgeAllowedRoutes: z.array(z.string()).default([]).volatile(),
  subagentRoute: z.string().default(DEFAULT_CONFIG.subagentRoute).volatile(),
  subagentRoleRoutes: z.dict(z.string()).default({}).volatile(),
  subagentProviderEnabled: z.boolean().default(DEFAULT_CONFIG.subagentProviderEnabled).volatile(),
  subagentDefaultMode: z.union(['one-shot', 'continuable']).default(DEFAULT_CONFIG.subagentDefaultMode).volatile(),
  teamMcpMode: z.union([...TEAM_MCP_MODES]).default(DEFAULT_CONFIG.teamMcpMode).volatile(),
  enablePromptAppend: z.boolean().default(DEFAULT_CONFIG.enablePromptAppend).volatile(),
  debugElicitation: z.boolean().default(DEFAULT_CONFIG.debugElicitation).volatile(),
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

function roleNameFor(route: { provider: string; model: string }, index: number): string {
  if (index === 0) return 'default'
  const base = `${route.provider}-${route.model}`.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return base || `route-${index + 1}`
}

export function parseSubagentRoleRoutes(
  config: Pick<AntigravityConfig, 'subagentRoute' | 'subagentRoleRoutes' | 'bridgeAllowedRoutes'>,
): Map<string, SubagentRoleRoute> {
  const map = new Map<string, SubagentRoleRoute>()
  const defaultRoute = parseSubagentRoute(config.subagentRoute, 'default')
  if (defaultRoute) {
    map.set('default', defaultRoute)
  }
  const checked = (config.bridgeAllowedRoutes ?? []).map(spec => spec.trim()).filter(Boolean)
  for (const [index, spec] of checked.entries()) {
    const parsed = parseSubagentRoute(spec, 'default')
    if (!parsed) continue
    let role = roleNameFor(parsed, map.has('default') ? index + 1 : index)
    if (map.has(role)) role = `${role}-${index + 1}`
    map.set(role, { ...parsed, role })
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
    showSidebarQuota: config.showSidebarQuota ?? DEFAULT_CONFIG.showSidebarQuota,
    showSidebarQuotaScope: config.showSidebarQuotaScope === 'always' ? 'always' : DEFAULT_CONFIG.showSidebarQuotaScope,
    forwardAgentMessages: config.forwardAgentMessages ?? DEFAULT_CONFIG.forwardAgentMessages,
    defaultMode: ACP_MODES.includes(config.defaultMode as AcpMode)
      ? (config.defaultMode as AcpMode)
      : DEFAULT_CONFIG.defaultMode,
    permissionFollowDsh: config.permissionFollowDsh ?? DEFAULT_CONFIG.permissionFollowDsh,
    permissionOverrideApproval: config.permissionOverrideApproval === 'allow' || config.permissionOverrideApproval === 'deny'
      ? config.permissionOverrideApproval
      : DEFAULT_CONFIG.permissionOverrideApproval,
    requestTimeoutMs: positiveInt(config.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs),
    stopGraceMs: positiveInt(config.stopGraceMs, DEFAULT_CONFIG.stopGraceMs),
    contextWindow: positiveInt(config.contextWindow, DEFAULT_CONFIG.contextWindow),
    catalogTtlMs: Math.min(MAX_CATALOG_VALIDATE_MS, Math.max(
      MIN_CATALOG_VALIDATE_MS,
      nonNegativeInt(config.catalogTtlMs, DEFAULT_CONFIG.catalogTtlMs),
    )),
    maxPromptBytes: positiveInt(config.maxPromptBytes, DEFAULT_CONFIG.maxPromptBytes),
    sessionIdleTtlMs: nonNegativeInt(config.sessionIdleTtlMs, DEFAULT_CONFIG.sessionIdleTtlMs),
    maxCachedSessions: nonNegativeInt(config.maxCachedSessions, DEFAULT_CONFIG.maxCachedSessions),
    subagentModels: [...(config.subagentModels ?? DEFAULT_CONFIG.subagentModels)],
    bridgeAllowedRoutes: [...(config.bridgeAllowedRoutes ?? DEFAULT_CONFIG.bridgeAllowedRoutes)],
    subagentRoute: (config.subagentRoute ?? DEFAULT_CONFIG.subagentRoute).trim(),
    subagentRoleRoutes: { ...(config.subagentRoleRoutes ?? {}) },
    subagentProviderEnabled: config.subagentProviderEnabled ?? DEFAULT_CONFIG.subagentProviderEnabled,
    subagentDefaultMode: config.subagentDefaultMode === 'continuable' ? 'continuable' : 'one-shot',
    teamMcpMode: config.teamMcpMode === 'read-only' || config.teamMcpMode === 'collaborate' ? config.teamMcpMode : 'off',
    enablePromptAppend: config.enablePromptAppend ?? DEFAULT_CONFIG.enablePromptAppend,
    debugElicitation: config.debugElicitation ?? DEFAULT_CONFIG.debugElicitation,
    enableMcpGateway: config.enableMcpGateway ?? DEFAULT_CONFIG.enableMcpGateway,
    mcpGatewayAllowWrite: config.mcpGatewayAllowWrite ?? DEFAULT_CONFIG.mcpGatewayAllowWrite,
    mcpGatewayAllowedPlugins: [...(config.mcpGatewayAllowedPlugins ?? DEFAULT_CONFIG.mcpGatewayAllowedPlugins)],
    additionalDirectories: [...(config.additionalDirectories ?? [])],
  }
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

/** Every profile field must have display metadata, and every metadata row a field. */
export function assertConfigMetaComplete(keys: readonly string[] = Object.keys(DEFAULT_CONFIG)): void {
  const described = new Set(CONFIG_FIELDS.map(field => field.key))
  const missing = keys.filter(key => !described.has(key))
  const extra = [...described].filter(key => !keys.includes(key))
  if (missing.length || extra.length) {
    throw new Error(`Antigravity config metadata drift: missing=[${missing.join(',')}] extra=[${extra.join(',')}]`)
  }
}

export function resolveDiscoveryWorkspace(config: Pick<AntigravityConfig, 'discoveryWorkspace'>): string {
  const configured = config.discoveryWorkspace?.trim()
  if (configured) return resolve(configured)
  return process.cwd() || homedir()
}
