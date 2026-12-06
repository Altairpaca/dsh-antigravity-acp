import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AntigravityAdapter } from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, snapshotConfig, type AntigravityConfig } from '../src/host/config.ts'
import {
  isAcpMode,
  isPermissionApproval,
  permissionDecision,
  permissionLaunchFlags,
  permissionPresetsOf,
  readDshPermission,
  resolveEffectivePermission,
  sanitizeSessionOverride,
  type PermissionPresetsLike,
} from '../src/host/permission.ts'
import type { DshPermissionSnapshot, EffectivePermission } from '../src/shared/types.ts'
import { createFakeContext, FakeAgent } from './helpers/fake-dsh.ts'

const UNAVAILABLE: DshPermissionSnapshot = { available: false, preset: null, sandbox: null, approval: null }

function ownerOf(service: unknown): { get(service: string): unknown } {
  return { get: (name: string) => (name === 'permissionPresets' ? service : undefined) }
}

function dshSnapshot(
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access',
  approval: 'ask' | 'never',
  preset: string = sandbox,
): DshPermissionSnapshot {
  return { available: true, preset, sandbox, approval }
}

function manualConfig(overrides: Partial<AntigravityConfig> = {}): AntigravityConfig {
  return snapshotConfig({ ...DEFAULT_CONFIG, permissionFollowDsh: false, ...overrides })
}

describe('readDshPermission: optional permissionPresets service', () => {
  it('reports unavailable when the service is absent or structurally incomplete', () => {
    assert.deepEqual(readDshPermission({}, 'sess-1'), UNAVAILABLE)
    assert.deepEqual(readDshPermission(ownerOf(undefined), 'sess-1'), UNAVAILABLE)
    // Only one of current/resolve is not enough: the service face is unusable.
    assert.equal(permissionPresetsOf(ownerOf({ current: () => 'x' })), undefined)
    assert.equal(permissionPresetsOf(ownerOf({ resolve: () => ({ sandbox: 'read-only', approval: 'ask' }) })), undefined)
    assert.deepEqual(readDshPermission(ownerOf({ current: () => 'x' }), 'sess-1'), UNAVAILABLE)
  })

  it('reports unavailable for an unknown conversation, not for a guessed sandbox', () => {
    const service: PermissionPresetsLike = {
      current: () => 'danger-full-access',
      resolve: () => ({ sandbox: 'danger-full-access', approval: 'never' }),
    }
    // No session object: the adapter cannot identify the conversation.
    assert.deepEqual(readDshPermission(ownerOf(service), undefined), UNAVAILABLE)
    assert.deepEqual(readDshPermission(ownerOf(service), null), UNAVAILABLE)
    // A session that resolves to no preset name degrades instead of mutating defaults.
    const noPreset: PermissionPresetsLike = { current: () => '', resolve: () => ({ sandbox: 'read-only', approval: 'ask' }) }
    assert.deepEqual(readDshPermission(ownerOf(noPreset), 'sess-1'), UNAVAILABLE)
  })

  it('reports unavailable when the preset no longer resolves or resolves to invalid knobs', () => {
    const unknownPreset: PermissionPresetsLike = { current: () => 'deleted-preset', resolve: () => undefined as never }
    assert.deepEqual(readDshPermission(ownerOf(unknownPreset), 'sess-1'), {
      available: false,
      preset: 'deleted-preset',
      sandbox: null,
      approval: null,
    })

    const invalidKnobs: PermissionPresetsLike = { current: () => 'custom', resolve: () => ({ sandbox: 'sandboxed', approval: 'never' }) }
    assert.deepEqual(readDshPermission(ownerOf(invalidKnobs), 'sess-1'), {
      available: false,
      preset: 'custom',
      sandbox: null,
      approval: null,
    })

    const throwing: PermissionPresetsLike = {
      current: () => 'danger-full-access',
      resolve: () => {
        throw new Error('preset store is gone')
      },
    }
    assert.deepEqual(readDshPermission(ownerOf(throwing), 'sess-1'), UNAVAILABLE)
  })

  it('samples the real DSH preset for the conversation', () => {
    const session = { id: 'conv-1' }
    const service: PermissionPresetsLike = {
      current: candidate => {
        assert.equal(candidate, session)
        return 'workspace-write'
      },
      resolve: name => {
        assert.equal(name, 'workspace-write')
        return { sandbox: 'workspace-write', approval: 'ask' }
      },
    }
    assert.equal(permissionPresetsOf(ownerOf(service)), service)
    assert.deepEqual(readDshPermission(ownerOf(service), session), {
      available: true,
      preset: 'workspace-write',
      sandbox: 'workspace-write',
      approval: 'ask',
    })
  })
})

describe('resolveEffectivePermission: follow-DSH mapping', () => {
  const follow = snapshotConfig({ ...DEFAULT_CONFIG, permissionFollowDsh: true })

  it('maps danger-full-access + never to an unsandboxed, auto-allowing conversation', () => {
    const plan = resolveEffectivePermission(follow, dshSnapshot('danger-full-access', 'never'))
    assert.deepEqual(plan, {
      source: 'dsh',
      sandbox: false,
      autoApproveTools: false,
      approval: 'allow',
      mode: 'default',
      reasons: ['dsh:danger-full-access', 'approval:never→allow'],
    })
  })

  it('maps workspace-write + never to sandboxed + deny', () => {
    const plan = resolveEffectivePermission(follow, dshSnapshot('workspace-write', 'never'))
    assert.deepEqual(plan, {
      source: 'dsh',
      sandbox: true,
      autoApproveTools: false,
      approval: 'deny',
      mode: 'default',
      reasons: ['dsh:workspace-write', 'approval:never→deny'],
    })
  })

  it('maps read-only + never to a sandboxed plan conversation that denies tools', () => {
    const plan = resolveEffectivePermission(follow, dshSnapshot('read-only', 'never'))
    assert.deepEqual(plan, {
      source: 'dsh',
      sandbox: true,
      autoApproveTools: false,
      approval: 'deny',
      mode: 'plan',
      reasons: ['dsh:read-only', 'approval:never→deny', 'sandbox:read-only→plan'],
    })
  })

  it('forwards ask requests to DSH and keeps the profile default mode', () => {
    const plan = resolveEffectivePermission(
      snapshotConfig({ ...DEFAULT_CONFIG, permissionFollowDsh: true, defaultMode: 'accept-edits' }),
      dshSnapshot('workspace-write', 'ask'),
    )
    assert.deepEqual(plan, {
      source: 'dsh',
      sandbox: true,
      autoApproveTools: false,
      approval: 'dsh',
      mode: 'accept-edits',
      reasons: ['dsh:workspace-write'],
    })
    // read-only + ask still starts in plan mode.
    assert.equal(resolveEffectivePermission(follow, dshSnapshot('read-only', 'ask')).mode, 'plan')
  })

  it('uses the preset name in reasons and falls back to "custom" without one', () => {
    assert.deepEqual(
      resolveEffectivePermission(follow, dshSnapshot('workspace-write', 'ask', 'my-preset')).reasons,
      ['dsh:my-preset'],
    )
    assert.deepEqual(
      resolveEffectivePermission(follow, { available: true, preset: null, sandbox: 'workspace-write', approval: 'ask' }).reasons,
      ['dsh:custom'],
    )
  })

  it('falls back to the manual profile when the DSH service is unavailable', () => {
    const config = snapshotConfig({
      ...DEFAULT_CONFIG,
      permissionFollowDsh: true,
      sandbox: false,
      autoApproveTools: false,
      permissionOverrideApproval: 'deny',
    })
    assert.deepEqual(resolveEffectivePermission(config, UNAVAILABLE), {
      source: 'manual',
      sandbox: false,
      autoApproveTools: false,
      approval: 'deny',
      mode: 'default',
      reasons: ['dsh:unavailable→manual'],
    })
    // A snapshot that is available but missing a knob is equally unusable.
    assert.deepEqual(
      resolveEffectivePermission(config, { available: true, preset: 'gone', sandbox: null, approval: null }).reasons,
      ['dsh:unavailable→manual'],
    )
  })
})

describe('resolveEffectivePermission: manual override mode', () => {
  it('uses the profile sandbox / approval answer when DSH is not followed', () => {
    const config = manualConfig({ sandbox: false, permissionOverrideApproval: 'allow', defaultMode: 'plan' })
    assert.deepEqual(resolveEffectivePermission(config, dshSnapshot('read-only', 'never')), {
      source: 'manual',
      sandbox: false,
      autoApproveTools: false,
      approval: 'allow',
      mode: 'plan',
      reasons: ['manual'],
    })
  })

  it('auto-approval wins over the configured approval answer', () => {
    const config = manualConfig({ autoApproveTools: true, permissionOverrideApproval: 'deny' })
    const plan = resolveEffectivePermission(config, UNAVAILABLE)
    assert.equal(plan.approval, 'allow')
    assert.equal(plan.autoApproveTools, true)
    assert.deepEqual(plan.reasons, ['manual', 'auto-approve'])
  })
})

describe('resolveEffectivePermission: per-conversation override', () => {
  const follow = snapshotConfig({ ...DEFAULT_CONFIG, permissionFollowDsh: true })
  const dshPlan = resolveEffectivePermission(follow, dshSnapshot('danger-full-access', 'never'))

  it('merges leaves over the resolved plan and marks the result as a session override', () => {
    const plan = resolveEffectivePermission(follow, dshSnapshot('danger-full-access', 'never'), { approval: 'deny' })
    assert.deepEqual(plan, {
      source: 'manual',
      sandbox: false,
      autoApproveTools: false,
      approval: 'deny',
      mode: 'default',
      reasons: ['dsh:danger-full-access', 'approval:never→allow', 'session-override'],
    })
  })

  it('keeps unspecified leaves and lets the override win field by field', () => {
    const plan = resolveEffectivePermission(follow, dshSnapshot('read-only', 'never'), { sandbox: false, mode: 'accept-edits' })
    assert.equal(plan.source, 'manual')
    assert.equal(plan.sandbox, false)
    assert.equal(plan.mode, 'accept-edits')
    assert.equal(plan.approval, 'deny') // inherited from the DSH read-only mapping
    assert.deepEqual(plan.reasons, ['dsh:read-only', 'approval:never→deny', 'sandbox:read-only→plan', 'session-override'])
  })

  it('override auto-approval forces allow regardless of a conflicting approval leaf', () => {
    const plan = resolveEffectivePermission(follow, UNAVAILABLE, { autoApproveTools: true, approval: 'deny' })
    assert.equal(plan.approval, 'allow')
    assert.equal(plan.autoApproveTools, true)
    // explicit false defers to the approval leaf.
    const explicitFalse = resolveEffectivePermission(follow, UNAVAILABLE, { autoApproveTools: false, approval: 'allow' })
    assert.equal(explicitFalse.approval, 'allow')
    assert.equal(explicitFalse.autoApproveTools, false)
  })

  it('a null / undefined override leaves the resolved plan untouched', () => {
    assert.deepEqual(resolveEffectivePermission(follow, dshSnapshot('danger-full-access', 'never'), null), dshPlan)
    assert.deepEqual(resolveEffectivePermission(follow, dshSnapshot('danger-full-access', 'never'), undefined), dshPlan)
    // The adapter only ever stores sanitized overrides, and an empty object
    // sanitizes to null, so no "override" reason is added for absent leaves.
    assert.equal(sanitizeSessionOverride({}), null)
  })
})

describe('permissionLaunchFlags / permissionDecision', () => {
  const plan = (overrides: Partial<EffectivePermission>): EffectivePermission => ({
    source: 'manual',
    sandbox: true,
    autoApproveTools: false,
    approval: 'dsh',
    mode: 'default',
    reasons: [],
    ...overrides,
  })

  it('derives argv flags: approval allow implies non-interactive launch', () => {
    assert.deepEqual(permissionLaunchFlags(plan({ sandbox: false, approval: 'allow' })), {
      sandbox: false,
      autoApproveTools: true,
    })
    assert.deepEqual(permissionLaunchFlags(plan({ sandbox: true, approval: 'dsh' })), {
      sandbox: true,
      autoApproveTools: false,
    })
    assert.deepEqual(permissionLaunchFlags(plan({ sandbox: true, autoApproveTools: true })), {
      sandbox: true,
      autoApproveTools: true,
    })
  })

  it('answers one ACP permission request from the resolved plan', () => {
    assert.equal(permissionDecision(plan({ autoApproveTools: true, approval: 'deny' })), 'allow')
    assert.equal(permissionDecision(plan({ approval: 'dsh' })), 'dsh')
    assert.equal(permissionDecision(plan({ approval: 'deny' })), 'deny')
    assert.equal(permissionDecision(plan({ approval: 'allow' })), 'allow')
  })
})

describe('sanitizeSessionOverride', () => {
  it('accepts only known, well-typed leaves', () => {
    assert.equal(sanitizeSessionOverride(null), null)
    assert.equal(sanitizeSessionOverride(undefined), null)
    assert.equal(sanitizeSessionOverride({}), null)
    assert.equal(sanitizeSessionOverride({ unknownLeaf: true }), null)
    assert.deepEqual(sanitizeSessionOverride({ sandbox: false }), { sandbox: false })
    assert.deepEqual(
      sanitizeSessionOverride({ sandbox: true, autoApproveTools: true, approval: 'allow', mode: 'plan', ignored: 1 }),
      { sandbox: true, autoApproveTools: true, approval: 'allow', mode: 'plan' },
    )
  })

  it('rejects non-objects and illegal values instead of coercing them', () => {
    for (const value of ['allow', 42, true, []]) {
      assert.throws(() => sanitizeSessionOverride(value), /INVALID_PERMISSION_OVERRIDE/)
    }
    assert.throws(() => sanitizeSessionOverride({ sandbox: 'yes' }), /INVALID_PERMISSION_OVERRIDE/)
    assert.throws(() => sanitizeSessionOverride({ autoApproveTools: 1 }), /INVALID_PERMISSION_OVERRIDE/)
    assert.throws(() => sanitizeSessionOverride({ approval: 'always' }), /INVALID_PERMISSION_OVERRIDE/)
    assert.throws(() => sanitizeSessionOverride({ mode: 'yolo' }), /INVALID_PERMISSION_OVERRIDE/)
  })

  it('exposes the same value-domain guards the adapter and HTTP layer use', () => {
    for (const approved of ['dsh', 'allow', 'deny']) assert.equal(isPermissionApproval(approved), true)
    for (const bad of ['always', '', 'Dsh', null, 1]) assert.equal(isPermissionApproval(bad), false)
    for (const mode of ['default', 'accept-edits', 'plan']) assert.equal(isAcpMode(mode), true)
    for (const bad of ['auto', 'plan-mode', '', null]) assert.equal(isAcpMode(bad), false)
  })
})

describe('AntigravityAdapter permission status integration', () => {
  it('samples the DSH preset, merges the stored override, and reports drift/live state', async () => {
    const agent = new FakeAgent('sess-perm')
    const preset = { sandbox: 'workspace-write', approval: 'ask' }
    const ctx = createFakeContext({
      permissionPresets: {
        current: session => {
          assert.equal(session, agent.session)
          return 'workspace-write'
        },
        resolve: name => {
          assert.equal(name, 'workspace-write')
          return preset
        },
      },
    })
    ctx.agents.register(agent)
    const adapter = new AntigravityAdapter(snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' }), ctx as any, new MemoryBindingStore())
    try {
      const initial = adapter.getPermissionStatus(agent.id)
      assert.deepEqual(initial.dsh, {
        available: true,
        preset: 'workspace-write',
        sandbox: 'workspace-write',
        approval: 'ask',
      })
      assert.equal(initial.effective.source, 'dsh')
      assert.equal(initial.effective.approval, 'dsh')
      assert.equal(initial.override, null)
      assert.equal(initial.live, null)
      assert.equal(initial.stale, false)
      assert.equal(initial.running, false)

      assert.deepEqual(adapter.setSessionPermissionOverride(agent.id, { approval: 'deny' }), { approval: 'deny' })
      assert.deepEqual(adapter.getSessionPermissionOverride(agent.id), { approval: 'deny' })
      const overridden = adapter.getPermissionStatus(agent.id)
      assert.equal(overridden.effective.source, 'manual')
      assert.equal(overridden.effective.approval, 'deny')
      assert.deepEqual(overridden.override, { approval: 'deny' })
      assert.ok(overridden.effective.reasons.includes('session-override'))

      assert.throws(() => adapter.setSessionPermissionOverride(agent.id, { approval: 'always' }), /INVALID_PERMISSION_OVERRIDE/)
      assert.deepEqual(adapter.getSessionPermissionOverride(agent.id), { approval: 'deny' })

      assert.equal(adapter.setSessionPermissionOverride(agent.id, null), null)
      assert.equal(adapter.getSessionPermissionOverride(agent.id), null)
      assert.equal(adapter.getPermissionStatus(agent.id).effective.approval, 'dsh')
    } finally {
      await adapter.dispose()
    }
  })

  it('falls back to manual settings when the composition has no permissionPresets service', async () => {
    const agent = new FakeAgent('sess-perm-manual')
    const ctx = createFakeContext()
    ctx.agents.register(agent)
    const adapter = new AntigravityAdapter(
      snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy', permissionFollowDsh: true }),
      ctx as any,
      new MemoryBindingStore(),
    )
    try {
      const status = adapter.getPermissionStatus(agent.id)
      assert.deepEqual(status.dsh, UNAVAILABLE)
      assert.equal(status.effective.source, 'manual')
      assert.deepEqual(status.effective.reasons, ['dsh:unavailable→manual'])
    } finally {
      await adapter.dispose()
    }
  })
})
