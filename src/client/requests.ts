import { useEffect, useState } from 'react'
import { ACP_MODES, type AcpMode } from '../shared/constants.ts'
import type {
  AntigravityModelInfo,
  CliAuthStatus,
  CliBinaryStatus,
  CliInstallStage,
  CliInstallStatus,
  CliLoginPhase,
  CliLoginStatus,
  CliPlatformStatus,
  CliReleaseStatus,
  CliStatusPayload,
  DshProviderModels,
  EffectivePermission,
  PermissionApproval,
  PermissionStatus,
  SessionPermissionOverride,
  SubagentModelCatalog,
  UsageQuotaBucket,
  UsageQuotaGroup,
  UsageQuotaState,
  UsageQuotaStatus,
} from '../shared/types.ts'
import type { McpGatewaySelection, McpGatewayToolInfo, PromptAppendPreview } from '../shared/types.ts'

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isMode(value: unknown): value is AcpMode {
  return ACP_MODES.some(mode => mode === value)
}

export async function request(path: string, options?: RequestInit): Promise<unknown> {
  const url = new URL(`plugins/antigravity/${path}`, document.baseURI)
  const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...options })
  if (!response.ok) throw new HttpError(response.status, await errorCodeOf(response))
  return response.json()
}

/**
 * The Host answers a refused CLI operation with `{ error: "CLI_..." }`.
 *
 * Reading that body is best-effort: a proxy or an older Host may return an
 * empty/non-JSON body, in which case the HTTP status is all we get.
 */
async function errorCodeOf(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json()
    if (record(body) && typeof body.error === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(body.error)) return body.error
  } catch { /* the body may be empty or not JSON */ }
  return null
}

export function post(path: string, body: object, signal?: AbortSignal): Promise<unknown> {
  return request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })
}

type Decoder<T> = (value: unknown) => T

export class HttpError extends Error {
  // Explicit field, not a constructor parameter property: Node's strip-only
  // TypeScript loader (`node --test tests/*.test.ts`) cannot erase those, and
  // this module is imported directly by the client tests.
  readonly status: number
  /** Machine-readable error code from the Host body, when it sent one. */
  readonly code: string | null

  constructor(status: number, code: string | null = null) {
    super(`HTTP ${status}`)
    this.status = status
    this.code = code
  }
}

type Loaded<T> = { data?: T; failed?: boolean; status?: number }

/** Reopening a section reuses the current draft, not any stale HTTP request. */
export function useResource<T>(path: string | undefined, decode: Decoder<T>): Loaded<T> & { retry: () => void } {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<Loaded<T> & { path: string; revision: number }>()
  useEffect(() => {
    if (!path) return
    const abort = new AbortController()
    void request(path, { signal: abort.signal }).then(decode).then(
      data => { if (!abort.signal.aborted) setResult({ path, revision, data }) },
      error => { if (!abort.signal.aborted) setResult({ path, revision, failed: true, status: error instanceof HttpError ? error.status : undefined }) },
    )
    return () => abort.abort()
  }, [path, revision, decode])
  return { ...(result?.path === path && result?.revision === revision ? result : undefined), retry: () => setRevision(n => n + 1) }
}

export const catalogStatuses = ['idle', 'refreshing', 'ready', 'stale', 'unavailable'] as const
type Model = { id: string; name: string }
export interface CatalogStatus {
  status: typeof catalogStatuses[number]
  source: 'acp' | 'snapshot' | null
  checkedAt: number | null
  updatedAt: number | null
  models: Model[]
  defaultModel: Model | null
  cliVersion?: string | null
  errorCode: string | null
}

function isModel(v: unknown): v is Model {
  return record(v) && typeof v.id === 'string' && typeof v.name === 'string' && !!v.id && !!v.name
}
function isTimestamp(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 8.64e15)
}
export function decodeCatalog(v: unknown): CatalogStatus {
  if (!record(v) || !catalogStatuses.some(s => s === v.status) || ![null, 'acp', 'snapshot'].includes(v.source as null | string)
    || !isTimestamp(v.checkedAt) || !isTimestamp(v.updatedAt) || !Array.isArray(v.models) || !v.models.every(isModel)
    || !(v.defaultModel === null || isModel(v.defaultModel)) || !(v.errorCode === null || typeof v.errorCode === 'string')) {
    throw new Error('Invalid catalog status')
  }
  return {
    status: v.status as CatalogStatus['status'], source: v.source as CatalogStatus['source'], checkedAt: v.checkedAt,
    updatedAt: v.updatedAt, models: v.models, defaultModel: v.defaultModel,
    cliVersion: typeof v.cliVersion === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.+ -]{0,63}$/.test(v.cliVersion) ? v.cliVersion : null,
    errorCode: typeof v.errorCode === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(v.errorCode) ? v.errorCode : null,
  }
}

export interface ModeState {
  sessionId: string
  state: 'draft' | 'running' | 'unavailable'
  canSetMode: boolean
  requestedMode: AcpMode | null
  appliedMode: AcpMode | null
  ok?: true
}
export function decodeMode(v: unknown): ModeState {
  if (!record(v) || typeof v.sessionId !== 'string' || !['draft', 'running', 'unavailable'].includes(v.state as string)
    || !(v.requestedMode === null || isMode(v.requestedMode)) || !(v.appliedMode === null || isMode(v.appliedMode))
    || typeof v.canSetMode !== 'boolean') throw new Error('Invalid mode state')
  return {
    sessionId: v.sessionId, state: v.state as ModeState['state'], canSetMode: v.canSetMode,
    requestedMode: v.requestedMode, appliedMode: v.appliedMode, ok: v.ok === true ? true : undefined,
  }
}

function strings(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(s => typeof s === 'string')
}
export function isSelection(v: unknown): v is McpGatewaySelection {
  return record(v) && strings(v.enabledTools) && strings(v.enabledPlugins) && typeof v.allowWriteTools === 'boolean'
}
function isTool(v: unknown): v is McpGatewayToolInfo {
  return record(v) && typeof v.name === 'string' && typeof v.source === 'string' && typeof v.description === 'string'
    && (v.access === 'read' || v.access === 'write') && typeof v.requiresApproval === 'boolean'
    && typeof v.selected === 'boolean' && typeof v.enabledByDefault === 'boolean'
}
export function decodeToolCatalog(v: unknown) {
  if (!record(v) || typeof v.sessionId !== 'string' || typeof v.canEdit !== 'boolean' || typeof v.canWrite !== 'boolean'
    || !Array.isArray(v.tools) || !v.tools.every(isTool) || !isSelection(v.selection)) throw new Error('Invalid tool catalog')
  return { sessionId: v.sessionId, canEdit: v.canEdit, canWrite: v.canWrite, tools: v.tools as McpGatewayToolInfo[], selection: v.selection }
}
export function decodePreview(v: unknown): PromptAppendPreview {
  if (!record(v) || !(v.presetId === null || typeof v.presetId === 'string') || typeof v.appendText !== 'string'
    || typeof v.totalChars !== 'number' || !Array.isArray(v.sections)
    || !v.sections.every(s => record(s) && typeof s.name === 'string' && typeof s.included === 'boolean'
      && typeof s.reason === 'string' && typeof s.charCount === 'number' && typeof s.preview === 'string')) {
    throw new Error('Invalid prompt preview')
  }
  return { presetId: v.presetId, appendText: v.appendText, totalChars: v.totalChars, sections: v.sections }
}

const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access'] as const
const APPROVAL_POLICIES = ['ask', 'never'] as const
const PERMISSION_ANSWERS = ['dsh', 'allow', 'deny'] as const

export interface ModelsCatalog extends SubagentModelCatalog {}

function isSandboxMode(value: unknown): value is typeof SANDBOX_MODES[number] {
  return SANDBOX_MODES.some(mode => mode === value)
}
function isApprovalPolicy(value: unknown): value is typeof APPROVAL_POLICIES[number] {
  return APPROVAL_POLICIES.some(policy => policy === value)
}
function isPermissionAnswer(value: unknown): value is PermissionApproval {
  return PERMISSION_ANSWERS.some(answer => answer === value)
}
function isModelInfo(value: unknown): value is AntigravityModelInfo {
  return record(value) && typeof value.id === 'string' && !!value.id && typeof value.name === 'string'
}

/** GET /models: live AGY models plus the DSH providers a subagent route may target. */
export function decodeModels(v: unknown): ModelsCatalog {
  if (!record(v) || !Array.isArray(v.agy) || !v.agy.every(isModelInfo) || !Array.isArray(v.dsh)) {
    throw new Error('Invalid model catalog')
  }
  const dsh: DshProviderModels[] = v.dsh.map(provider => {
    if (!record(provider) || typeof provider.provider !== 'string' || !provider.provider
      || typeof provider.name !== 'string' || !Array.isArray(provider.models) || !provider.models.every(isModelInfo)) {
      throw new Error('Invalid model catalog')
    }
    return { provider: provider.provider, name: provider.name, models: provider.models }
  })
  return { agy: v.agy, dsh }
}

function isOverride(value: unknown): value is SessionPermissionOverride | null {
  if (value === null) return true
  if (!record(value)) return false
  const known = new Set(['sandbox', 'autoApproveTools', 'approval', 'mode'])
  if (Object.keys(value).some(key => !known.has(key))) return false
  return (value.sandbox === undefined || typeof value.sandbox === 'boolean')
    && (value.autoApproveTools === undefined || typeof value.autoApproveTools === 'boolean')
    && (value.approval === undefined || isPermissionAnswer(value.approval))
    && (value.mode === undefined || isMode(value.mode))
}

/**
 * GET/POST /permission: the DSH knobs of one conversation, the resolved AGY
 * plan, the launch flags of a live process, and any per-conversation override.
 */
export function decodePermission(v: unknown): PermissionStatus {
  if (!record(v) || typeof v.sessionId !== 'string' || !record(v.dsh) || !record(v.effective)
    || !(v.live === null || (record(v.live) && typeof v.live.sandbox === 'boolean'
      && typeof v.live.autoApproveTools === 'boolean'))
    || !isOverride(v.override) || typeof v.stale !== 'boolean' || typeof v.running !== 'boolean') {
    throw new Error('Invalid permission status')
  }
  const dsh = v.dsh
  if (typeof dsh.available !== 'boolean' || !(dsh.preset === null || typeof dsh.preset === 'string')
    || !(dsh.sandbox === null || isSandboxMode(dsh.sandbox))
    || !(dsh.approval === null || isApprovalPolicy(dsh.approval))) {
    throw new Error('Invalid DSH permission snapshot')
  }
  const effective = v.effective
  if ((effective.source !== 'dsh' && effective.source !== 'manual') || typeof effective.sandbox !== 'boolean'
    || typeof effective.autoApproveTools !== 'boolean' || !isPermissionAnswer(effective.approval)
    || !isMode(effective.mode) || !strings(effective.reasons)) {
    throw new Error('Invalid effective permission')
  }
  return v as unknown as PermissionStatus & { effective: EffectivePermission }
}

export interface SessionInfo {
  sessionId: string
  provider: string | null
  model: string | null
  reasoningEffort?: string | null
  blank: boolean
  active: boolean
}
/** Authoritative session state from the Host, independent of client projections. */
export function decodeSessionInfo(v: unknown): SessionInfo {
  if (!record(v) || typeof v.sessionId !== 'string' || typeof v.blank !== 'boolean' || typeof v.active !== 'boolean'
    || !(v.provider === null || typeof v.provider === 'string') || !(v.model === null || typeof v.model === 'string')
    || !(v.reasoningEffort === undefined || v.reasoningEffort === null || typeof v.reasoningEffort === 'string')) {
    throw new Error('Invalid session info')
  }
  return {
    sessionId: v.sessionId,
    provider: v.provider as string | null,
    model: v.model as string | null,
    reasoningEffort: (v.reasoningEffort ?? null) as string | null,
    blank: v.blank,
    active: v.active,
  }
}

export const usageQuotaStates: readonly UsageQuotaState[] = ['idle', 'refreshing', 'ready', 'stale', 'unavailable']

function isUsageBucket(value: unknown): value is UsageQuotaBucket {
  if (!record(value) || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !value.name) {
    return false
  }
  if (value.description !== undefined && typeof value.description !== 'string') return false
  if (value.window !== undefined && typeof value.window !== 'string') return false
  if (!(value.remainingFraction === null || (typeof value.remainingFraction === 'number' && Number.isFinite(value.remainingFraction)))) {
    return false
  }
  if (!(value.resetTime === undefined || value.resetTime === null || typeof value.resetTime === 'string')) return false
  if (value.disabled !== undefined && typeof value.disabled !== 'boolean') return false
  return true
}

function isUsageGroup(value: unknown): value is UsageQuotaGroup {
  if (!record(value) || typeof value.name !== 'string' || !value.name || !Array.isArray(value.buckets)) return false
  if (value.description !== undefined && typeof value.description !== 'string') return false
  return value.buckets.every(isUsageBucket)
}

export function decodeUsageQuota(v: unknown): UsageQuotaStatus {
  if (!record(v) || !usageQuotaStates.some(s => s === v.status)
    || !isTimestamp(v.checkedAt) || !isTimestamp(v.updatedAt)
    || !(v.errorCode === null || typeof v.errorCode === 'string')
    || !(v.description === null || typeof v.description === 'string')
    || !Array.isArray(v.groups) || !v.groups.every(isUsageGroup)) {
    throw new Error('Invalid usage quota status')
  }
  return {
    status: v.status as UsageQuotaState,
    checkedAt: v.checkedAt,
    updatedAt: v.updatedAt,
    errorCode: typeof v.errorCode === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(v.errorCode) ? v.errorCode : null,
    description: v.description,
    groups: v.groups,
  }
}

/**
 * Antigravity CLI lifecycle, as the Settings card sees it.
 *
 * `agy` is the official Antigravity executable: the card reports what the Host
 * observed, asks it to install/update from the official release, and mirrors the
 * `agy login --no-browser` flow. Token material never crosses this layer — the
 * Host only forwards the sign-in URL and the redacted status.
 */
export const cliInstallStages: readonly CliInstallStage[] = [
  'idle', 'checking', 'downloading', 'verifying', 'extracting', 'installing', 'done', 'failed',
]
export const cliLoginPhases: readonly CliLoginPhase[] = [
  'idle', 'starting', 'waiting-code', 'submitting', 'verifying', 'succeeded', 'failed', 'cancelled',
]

function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}
function isNullableText(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= 4096)
}
function cliErrorCode(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : null
}

function decodeCliBinary(v: unknown): CliBinaryStatus {
  if (!record(v) || typeof v.configured !== 'string' || typeof v.available !== 'boolean'
    || !isNullableText(v.path) || !isNullableText(v.version) || !isNullableText(v.errorCode)) {
    throw new Error('Invalid CLI binary status')
  }
  return {
    configured: v.configured,
    path: v.path,
    available: v.available,
    version: v.version === '' ? null : v.version,
    errorCode: cliErrorCode(v.errorCode),
  }
}

function decodeCliRelease(v: unknown): CliReleaseStatus {
  if (!record(v) || !isNullableText(v.latestVersion) || !(v.updateAvailable === null || typeof v.updateAvailable === 'boolean')
    || !isTimestamp(v.checkedAt) || !isNullableText(v.errorCode)) {
    throw new Error('Invalid CLI release status')
  }
  return {
    latestVersion: v.latestVersion === '' ? null : v.latestVersion,
    updateAvailable: v.updateAvailable,
    checkedAt: v.checkedAt,
    errorCode: cliErrorCode(v.errorCode),
  }
}

function decodeCliPlatform(v: unknown): CliPlatformStatus {
  if (!record(v) || !isNullableText(v.id) || typeof v.installable !== 'boolean' || typeof v.targetPath !== 'string') {
    throw new Error('Invalid CLI platform status')
  }
  return { id: v.id, installable: v.installable, targetPath: v.targetPath }
}

function decodeCliAuth(v: unknown): CliAuthStatus {
  if (!record(v) || typeof v.available !== 'boolean' || !(v.signedIn === null || typeof v.signedIn === 'boolean')
    || !isNullableText(v.account) || !isNullableText(v.method) || !isTimestamp(v.checkedAt) || !isNullableText(v.errorCode)) {
    throw new Error('Invalid CLI auth status')
  }
  return {
    available: v.available,
    signedIn: v.signedIn,
    account: v.account,
    method: v.method,
    checkedAt: v.checkedAt,
    errorCode: cliErrorCode(v.errorCode),
  }
}

function decodeCliInstall(v: unknown): CliInstallStatus {
  if (!record(v) || typeof v.active !== 'boolean' || !cliInstallStages.some(stage => stage === v.stage)
    || !isTimestamp(v.startedAt) || !isTimestamp(v.finishedAt)
    || !isNullableText(v.fromVersion) || !isNullableText(v.toVersion)
    || !isByteCount(v.receivedBytes) || !(v.totalBytes === null || isByteCount(v.totalBytes))
    || !isNullableText(v.errorCode) || !isNullableText(v.targetPath)) {
    throw new Error('Invalid CLI install status')
  }
  return {
    active: v.active,
    stage: v.stage as CliInstallStage,
    startedAt: v.startedAt,
    finishedAt: v.finishedAt,
    fromVersion: v.fromVersion,
    toVersion: v.toVersion,
    receivedBytes: v.receivedBytes,
    totalBytes: v.totalBytes,
    errorCode: cliErrorCode(v.errorCode),
    targetPath: v.targetPath,
  }
}

function decodeCliLogin(v: unknown): CliLoginStatus {
  if (!record(v) || !cliLoginPhases.some(phase => phase === v.phase)
    || !isNullableText(v.url) || !isTimestamp(v.startedAt) || !isTimestamp(v.finishedAt)
    || !isNullableText(v.account) || !isNullableText(v.errorCode) || !isNullableText(v.message)) {
    throw new Error('Invalid CLI login status')
  }
  return {
    phase: v.phase as CliLoginPhase,
    url: v.url,
    startedAt: v.startedAt,
    finishedAt: v.finishedAt,
    account: v.account,
    errorCode: cliErrorCode(v.errorCode),
    message: v.message,
  }
}

/** The whole connection card, as one strictly checked snapshot. */
export function decodeCliStatus(v: unknown): CliStatusPayload {
  if (!record(v)) throw new Error('Invalid CLI status')
  return {
    binary: decodeCliBinary(v.binary),
    release: decodeCliRelease(v.release),
    platform: decodeCliPlatform(v.platform),
    auth: decodeCliAuth(v.auth),
    install: decodeCliInstall(v.install),
    login: decodeCliLogin(v.login),
  }
}

export interface CliLoginSnapshot {
  login: CliLoginStatus
  auth: CliAuthStatus
}

function decodeCliInstallResponse(v: unknown): { install: CliInstallStatus } {
  if (!record(v)) throw new Error('Invalid CLI install response')
  return { install: decodeCliInstall(v.install) }
}

function decodeCliLoginResponse(v: unknown): CliLoginSnapshot {
  if (!record(v)) throw new Error('Invalid CLI login response')
  return { login: decodeCliLogin(v.login), auth: decodeCliAuth(v.auth) }
}

/** POST /cli-install: the Host starts (or refuses) an official-release update. */
export async function startCliInstall(): Promise<{ install: CliInstallStatus }> {
  return decodeCliInstallResponse(await post('cli-install', {}))
}

/** POST /cli-login-start: the Host runs `agy login --no-browser`. */
export async function startCliLogin(): Promise<CliLoginSnapshot> {
  return decodeCliLoginResponse(await post('cli-login-start', {}))
}

/** POST /cli-login-code: hand the printed authorization code back to agy. */
export async function submitCliLoginCode(code: string): Promise<CliLoginSnapshot> {
  return decodeCliLoginResponse(await post('cli-login-code', { code }))
}

/** POST /cli-login-cancel: stop the pending `agy login` process cleanly. */
export async function cancelCliLogin(): Promise<CliLoginSnapshot> {
  return decodeCliLoginResponse(await post('cli-login-cancel', {}))
}
