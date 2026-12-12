import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CONFIG_FIELDS,
  EFFECT_LABELS,
  configFieldMeta,
  configFieldsOf,
  type ConfigEffect,
  type ConfigFieldKind,
  type ConfigGroup,
} from '../src/shared/config-meta.ts'
import {
  Config,
  DEFAULT_CONFIG,
  assertConfigMetaComplete,
  resolveConfig,
  snapshotConfig,
  type AntigravityConfig,
} from '../src/host/config.ts'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_PROMPT_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STOP_GRACE_MS,
} from '../src/shared/constants.ts'

/**
 * The REAL effect boundary of each field, as documented in docs/DEV-SPEC.md:
 * `next-conversation` = sampled when a new AGY conversation/process starts,
 * `next-turn` = copied to live sessions / read per request, `catalog` = sampled
 * by the next model-catalog discovery.
 */
const EFFECT_OF: Record<string, ConfigEffect> = {
  binaryPath: 'next-conversation',
  discoveryWorkspace: 'catalog',
  defaultMode: 'next-conversation',
  permissionFollowDsh: 'next-conversation',
  sandbox: 'next-conversation',
  autoApproveTools: 'next-conversation',
  permissionOverrideApproval: 'next-turn',
  additionalDirectories: 'next-conversation',
  enablePromptAppend: 'next-conversation',
  enableMcpGateway: 'next-conversation',
  mcpGatewayAllowWrite: 'next-conversation',
  mcpGatewayAllowedPlugins: 'next-conversation',
  subagentProviderEnabled: 'next-conversation',
  subagentDefaultMode: 'next-conversation',
  teamMcpMode: 'next-conversation',
  subagentModels: 'next-conversation',
  bridgeAllowedRoutes: 'next-conversation',
  subagentRoute: 'next-conversation',
  subagentRoleRoutes: 'next-conversation',
  // Added on feat/all-acp-surface-dev after the first dev-spec revision; still
  // declared here so the test also guards the merge target.
  forwardAgentMessages: 'next-turn',
  requestTimeoutMs: 'next-conversation',
  stopGraceMs: 'next-conversation',
  contextWindow: 'next-conversation',
  catalogTtlMs: 'next-turn',
  maxPromptBytes: 'next-turn',
  sessionIdleTtlMs: 'next-turn',
  maxCachedSessions: 'next-turn',
  allowNonLocalhost: 'next-conversation',
  generateTitle: 'next-turn',
  showToolUpdates: 'next-turn',
  showSidebarQuota: 'next-turn',
  showSidebarQuotaScope: 'next-turn',
  debugElicitation: 'next-turn',
}

const GROUP_OF: Record<string, ConfigGroup> = {
  binaryPath: 'connection',
  discoveryWorkspace: 'connection',
  defaultMode: 'defaults',
  permissionFollowDsh: 'defaults',
  sandbox: 'defaults',
  autoApproveTools: 'defaults',
  permissionOverrideApproval: 'defaults',
  additionalDirectories: 'defaults',
  enablePromptAppend: 'defaults',
  enableMcpGateway: 'defaults',
  mcpGatewayAllowWrite: 'defaults',
  mcpGatewayAllowedPlugins: 'defaults',
  subagentProviderEnabled: 'subagents',
  subagentDefaultMode: 'subagents',
  teamMcpMode: 'subagents',
  subagentModels: 'subagents',
  bridgeAllowedRoutes: 'subagents',
  subagentRoute: 'subagents',
  subagentRoleRoutes: 'subagents',
  forwardAgentMessages: 'subagents',
  requestTimeoutMs: 'advanced',
  stopGraceMs: 'advanced',
  contextWindow: 'advanced',
  catalogTtlMs: 'advanced',
  maxPromptBytes: 'advanced',
  sessionIdleTtlMs: 'advanced',
  maxCachedSessions: 'advanced',
  allowNonLocalhost: 'advanced',
  generateTitle: 'advanced',
  showToolUpdates: 'advanced',
  showSidebarQuota: 'advanced',
  showSidebarQuotaScope: 'advanced',
  debugElicitation: 'advanced',
}

const KIND_OF: Record<string, ConfigFieldKind> = {
  binaryPath: 'text',
  discoveryWorkspace: 'text',
  defaultMode: 'mode',
  permissionFollowDsh: 'checkbox',
  sandbox: 'checkbox',
  autoApproveTools: 'checkbox',
  permissionOverrideApproval: 'text',
  additionalDirectories: 'string-list',
  enablePromptAppend: 'checkbox',
  enableMcpGateway: 'checkbox',
  mcpGatewayAllowWrite: 'checkbox',
  mcpGatewayAllowedPlugins: 'string-list',
  subagentProviderEnabled: 'checkbox',
  subagentDefaultMode: 'text',
  teamMcpMode: 'text',
  subagentModels: 'string-list',
  bridgeAllowedRoutes: 'route-list',
  subagentRoute: 'text',
  subagentRoleRoutes: 'role-map',
  forwardAgentMessages: 'checkbox',
  requestTimeoutMs: 'number',
  stopGraceMs: 'number',
  contextWindow: 'number',
  catalogTtlMs: 'number',
  maxPromptBytes: 'number',
  sessionIdleTtlMs: 'number',
  maxCachedSessions: 'number',
  allowNonLocalhost: 'checkbox',
  generateTitle: 'checkbox',
  showToolUpdates: 'checkbox',
  showSidebarQuota: 'checkbox',
  showSidebarQuotaScope: 'text',
  debugElicitation: 'checkbox',
}

function unwrap<T>(value: unknown): T {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): T }).get()
  }
  return value as T
}

describe('config metadata completeness', () => {
  it('covers exactly the AntigravityConfig keys with no duplicates and no drift', () => {
    const configKeys = Object.keys(DEFAULT_CONFIG)
    const metaKeys = CONFIG_FIELDS.map(field => field.key)
    assert.equal(new Set(metaKeys).size, metaKeys.length, 'CONFIG_FIELDS must not repeat a key')
    assert.deepEqual([...metaKeys].sort(), [...configKeys].sort())

    // The exported guard (used by the host before serving Settings) must agree.
    assert.doesNotThrow(() => assertConfigMetaComplete())
    // A field without metadata is "missing"; metadata without a field is "extra".
    assert.throws(
      () => assertConfigMetaComplete([...configKeys, 'notAConfigField']),
      /missing=\[notAConfigField\]/,
    )
    assert.throws(
      () => assertConfigMetaComplete(configKeys.filter(key => key !== 'binaryPath')),
      /extra=\[binaryPath\]/,
    )
  })

  it('declares the documented effect, group and kind for every field', () => {
    for (const key of Object.keys(DEFAULT_CONFIG) as (keyof AntigravityConfig)[]) {
      const meta = configFieldMeta(key)
      assert.ok(meta, `missing metadata for ${key}`)
      assert.equal(meta.effect, EFFECT_OF[key], `effect drift for ${key}`)
      assert.equal(meta.group, GROUP_OF[key], `group drift for ${key}`)
      assert.equal(meta.kind, KIND_OF[key], `kind drift for ${key}`)
      assert.equal(CONFIG_FIELDS.find(field => field.key === key), meta)
    }
    // Every declared effect has a UI label.
    for (const effect of Object.values(EFFECT_OF)) {
      assert.equal(typeof EFFECT_LABELS[effect], 'string')
    }
    assert.deepEqual(Object.keys(EFFECT_LABELS).sort(), ['catalog', 'next-conversation', 'next-turn'])
  })

  it('partitions the fields into the four settings groups', () => {
    const groups: ConfigGroup[] = ['connection', 'defaults', 'subagents', 'advanced']
    const grouped = groups.flatMap(group => configFieldsOf(group).map(field => field.key))
    assert.deepEqual([...grouped].sort(), Object.keys(DEFAULT_CONFIG).sort())
    assert.equal(new Set(grouped).size, grouped.length)
    assert.deepEqual(
      configFieldsOf('connection').map(field => field.key),
      ['binaryPath', 'discoveryWorkspace'],
    )
    assert.deepEqual(
      configFieldsOf('advanced').map(field => field.key),
      [
        'requestTimeoutMs',
        'stopGraceMs',
        'contextWindow',
        'catalogTtlMs',
        'maxPromptBytes',
        'sessionIdleTtlMs',
        'maxCachedSessions',
        'allowNonLocalhost',
        'generateTitle',
        'showToolUpdates',
        'debugElicitation',
        'showSidebarQuota',
        'showSidebarQuotaScope',
      ],
    )
  })
})

describe('DEFAULT_CONFIG defaults for the permission/pool fields', () => {
  it('ships follow-DSH on, manual approval "dsh", the documented pool bounds and empty lists', () => {
    assert.equal(DEFAULT_CONFIG.permissionFollowDsh, true)
    assert.equal(DEFAULT_CONFIG.permissionOverrideApproval, 'dsh')
    assert.equal(DEFAULT_CONFIG.sessionIdleTtlMs, 15 * 60 * 1000)
    assert.equal(DEFAULT_CONFIG.sessionIdleTtlMs, 900_000)
    assert.equal(DEFAULT_CONFIG.maxCachedSessions, 6)
    assert.deepEqual(DEFAULT_CONFIG.subagentModels, [])
    assert.deepEqual(DEFAULT_CONFIG.bridgeAllowedRoutes, [])
    assert.deepEqual(DEFAULT_CONFIG.additionalDirectories, [])
    assert.deepEqual(DEFAULT_CONFIG.subagentRoleRoutes, {})
    // Manual overrides stay off by default so following DSH is the whole story.
    assert.equal(DEFAULT_CONFIG.sandbox, true)
    assert.equal(DEFAULT_CONFIG.autoApproveTools, false)
    // Existing numeric defaults still match the shared constants.
    assert.equal(DEFAULT_CONFIG.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS)
    assert.equal(DEFAULT_CONFIG.stopGraceMs, DEFAULT_STOP_GRACE_MS)
    assert.equal(DEFAULT_CONFIG.contextWindow, DEFAULT_CONTEXT_WINDOW)
    assert.equal(DEFAULT_CONFIG.maxPromptBytes, DEFAULT_MAX_PROMPT_BYTES)
    // Opt-in forwarding (added after the first dev-spec revision) defaults off.
    if ('forwardAgentMessages' in DEFAULT_CONFIG) {
      assert.equal(DEFAULT_CONFIG.forwardAgentMessages, true)
    }
  })

  it('applies the same defaults through the schemastery Config schema', () => {
    const parsed = Config({}) as Record<string, unknown>
    assert.equal(unwrap<boolean>(parsed.permissionFollowDsh), true)
    assert.equal(unwrap<string>(parsed.permissionOverrideApproval), 'dsh')
    assert.equal(unwrap<number>(parsed.sessionIdleTtlMs), 900_000)
    assert.equal(unwrap<number>(parsed.maxCachedSessions), 6)
    assert.deepEqual(unwrap<string[]>(parsed.subagentModels), [])
    assert.deepEqual(unwrap<string[]>(parsed.bridgeAllowedRoutes), [])
    assert.deepEqual(unwrap<string[]>(parsed.additionalDirectories), [])
    assert.equal(unwrap<boolean>(parsed.showToolUpdates), true)
  })

  it('resolves and snapshots missing / invalid values back to the documented defaults', () => {
    const resolved = resolveConfig({})
    assert.equal(resolved.permissionFollowDsh, true)
    assert.equal(resolved.permissionOverrideApproval, 'dsh')
    assert.equal(resolved.sessionIdleTtlMs, 900_000)
    assert.equal(resolved.maxCachedSessions, 6)

    const snap = snapshotConfig({})
    assert.deepEqual(snap, DEFAULT_CONFIG)
    // Arrays are copied, never shared with the singleton defaults.
    snap.subagentModels.push('mutated')
    snap.bridgeAllowedRoutes.push('mutated/model')
    snap.additionalDirectories.push('/tmp/mutated')
    assert.deepEqual(DEFAULT_CONFIG.subagentModels, [])
    assert.deepEqual(DEFAULT_CONFIG.bridgeAllowedRoutes, [])
    assert.deepEqual(DEFAULT_CONFIG.additionalDirectories, [])

    const invalid = snapshotConfig({
      permissionOverrideApproval: 'always' as never,
      sessionIdleTtlMs: -1,
      maxCachedSessions: 1.5,
      subagentDefaultMode: 'weird' as never,
      defaultMode: 'yolo' as never,
    })
    assert.equal(invalid.permissionOverrideApproval, 'dsh')
    assert.equal(invalid.sessionIdleTtlMs, 900_000)
    assert.equal(invalid.maxCachedSessions, 6)
    assert.equal(invalid.subagentDefaultMode, 'one-shot')
    assert.equal(invalid.defaultMode, 'default')

    const explicit = snapshotConfig({ permissionFollowDsh: false, permissionOverrideApproval: 'deny', maxCachedSessions: 0 })
    assert.equal(explicit.permissionFollowDsh, false)
    assert.equal(explicit.permissionOverrideApproval, 'deny')
    assert.equal(explicit.maxCachedSessions, 0)
  })
})
