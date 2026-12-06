import type {
  ApprovalPolicy,
  DshPermissionSnapshot,
  EffectivePermission,
  PermissionApproval,
  SandboxMode,
  SessionPermissionOverride,
} from '../shared/types.ts'
import type { AcpMode } from '../shared/constants.ts'
import type { AntigravityConfig } from './config.ts'

/** Structural face of DSH's `ctx.permissionPresets` (optional service). */
export interface PermissionPresetSpecLike {
  readonly sandbox: SandboxMode
  readonly approval: ApprovalPolicy
}

export interface PermissionPresetsLike {
  current(session: unknown): string
  resolve(name: string): PermissionPresetSpecLike
}

export interface PermissionOwnerLike {
  get?(service: string): unknown
}

export function permissionPresetsOf(owner: PermissionOwnerLike): PermissionPresetsLike | undefined {
  const service = owner.get?.('permissionPresets')
  return service && typeof (service as PermissionPresetsLike).current === 'function'
    && typeof (service as PermissionPresetsLike).resolve === 'function'
    ? (service as PermissionPresetsLike)
    : undefined
}

const SANDBOX_MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']
const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never']
const APPROVAL_OVERRIDES: readonly PermissionApproval[] = ['dsh', 'allow', 'deny']
const MODES: readonly AcpMode[] = ['default', 'accept-edits', 'plan']

function isSandbox(value: unknown): value is SandboxMode {
  return SANDBOX_MODES.includes(value as SandboxMode)
}
function isApproval(value: unknown): value is ApprovalPolicy {
  return APPROVAL_POLICIES.includes(value as ApprovalPolicy)
}
export function isPermissionApproval(value: unknown): value is PermissionApproval {
  return APPROVAL_OVERRIDES.includes(value as PermissionApproval)
}
export function isAcpMode(value: unknown): value is AcpMode {
  return MODES.includes(value as AcpMode)
}

/**
 * Sample the DSH permission knobs of one conversation.
 *
 * The service is optional: a composition without permission presets reports
 * `available: false` and callers fall back to the manual profile settings.
 * A preset name that no longer resolves also degrades to unavailable rather
 * than guessing a sandbox.
 */
export function readDshPermission(owner: PermissionOwnerLike, session: unknown): DshPermissionSnapshot {
  const service = permissionPresetsOf(owner)
  if (!service || !session) return { available: false, preset: null, sandbox: null, approval: null }
  try {
    const preset = service.current(session)
    if (!preset) return { available: false, preset: null, sandbox: null, approval: null }
    const spec = service.resolve(preset)
    if (!spec || !isSandbox(spec.sandbox) || !isApproval(spec.approval)) {
      return { available: false, preset, sandbox: null, approval: null }
    }
    return { available: true, preset, sandbox: spec.sandbox, approval: spec.approval }
  } catch {
    return { available: false, preset: null, sandbox: null, approval: null }
  }
}

/** Validate an untrusted per-conversation override; unknown leaves are dropped. */
export function sanitizeSessionOverride(value: unknown): SessionPermissionOverride | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_PERMISSION_OVERRIDE')
  const input = value as Record<string, unknown>
  const override: SessionPermissionOverride = {}
  if ('sandbox' in input) {
    if (typeof input.sandbox !== 'boolean') throw new Error('INVALID_PERMISSION_OVERRIDE')
    ;(override as { sandbox?: boolean }).sandbox = input.sandbox
  }
  if ('autoApproveTools' in input) {
    if (typeof input.autoApproveTools !== 'boolean') throw new Error('INVALID_PERMISSION_OVERRIDE')
    ;(override as { autoApproveTools?: boolean }).autoApproveTools = input.autoApproveTools
  }
  if ('approval' in input) {
    if (!isPermissionApproval(input.approval)) throw new Error('INVALID_PERMISSION_OVERRIDE')
    ;(override as { approval?: PermissionApproval }).approval = input.approval
  }
  if ('mode' in input) {
    if (!isAcpMode(input.mode)) throw new Error('INVALID_PERMISSION_OVERRIDE')
    ;(override as { mode?: AcpMode }).mode = input.mode
  }
  return Object.keys(override).length > 0 ? override : null
}

/**
 * Resolve the permission plan for one AGY conversation.
 *
 * `followDsh` mirrors the current DSH conversation:
 * - `danger-full-access` → agy sandbox off; approval `never` becomes `allow`
 *   (the user already granted full access, and DSH would otherwise reject
 *   every ACP permission request without ever asking).
 * - other sandboxes → agy sandbox on; approval `never` becomes `deny`.
 * - approval `ask` → forward each ACP request to DSH's approval service.
 * - `read-only` starts the ACP conversation in `plan` mode so edits are not
 *   attempted at all.
 *
 * Manual mode uses the profile's own `sandbox` / `autoApproveTools` plus the
 * configured approval answer, which is the documented "override DSH" path.
 */
export function resolveEffectivePermission(
  config: Pick<AntigravityConfig,
    'permissionFollowDsh' | 'sandbox' | 'autoApproveTools' | 'permissionOverrideApproval' | 'defaultMode'>,
  dsh: DshPermissionSnapshot,
  override?: SessionPermissionOverride | null,
): EffectivePermission {
  const reasons: string[] = []
  let effective: EffectivePermission

  if (config.permissionFollowDsh && dsh.available && dsh.sandbox && dsh.approval) {
    const sandbox = dsh.sandbox !== 'danger-full-access'
    const approval: PermissionApproval = dsh.approval === 'never'
      ? (dsh.sandbox === 'danger-full-access' ? 'allow' : 'deny')
      : 'dsh'
    const mode: AcpMode = dsh.sandbox === 'read-only' ? 'plan' : config.defaultMode
    reasons.push(`dsh:${dsh.preset ?? 'custom'}`)
    if (dsh.approval === 'never') reasons.push(dsh.sandbox === 'danger-full-access' ? 'approval:never→allow' : 'approval:never→deny')
    if (dsh.sandbox === 'read-only') reasons.push('sandbox:read-only→plan')
    effective = { source: 'dsh', sandbox, autoApproveTools: false, approval, mode, reasons }
  } else {
    const autoApprove = config.autoApproveTools
    const approval = autoApprove ? 'allow' : config.permissionOverrideApproval
    reasons.push(config.permissionFollowDsh ? 'dsh:unavailable→manual' : 'manual')
    if (autoApprove) reasons.push('auto-approve')
    effective = {
      source: 'manual',
      sandbox: config.sandbox,
      autoApproveTools: autoApprove,
      approval,
      mode: config.defaultMode,
      reasons,
    }
  }

  if (override) {
    const merged: EffectivePermission = {
      source: 'manual',
      sandbox: override.sandbox ?? effective.sandbox,
      autoApproveTools: override.autoApproveTools ?? effective.autoApproveTools,
      approval: override.autoApproveTools === true ? 'allow' : override.approval ?? effective.approval,
      mode: override.mode ?? effective.mode,
      reasons: [...effective.reasons, 'session-override'],
    }
    return merged
  }
  return effective
}

/** Launch flags for one resolved plan (the only place `agy` argv is derived). */
export function permissionLaunchFlags(permission: EffectivePermission): { sandbox: boolean; autoApproveTools: boolean } {
  return {
    sandbox: permission.sandbox,
    autoApproveTools: permission.autoApproveTools || permission.approval === 'allow',
  }
}

/** Answer one ACP `session/request_permission` without re-deriving DSH state. */
export function permissionDecision(permission: EffectivePermission): PermissionApproval {
  return permission.autoApproveTools ? 'allow' : permission.approval
}
