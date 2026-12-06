import { useEffect, useState } from 'react'
import { ACP_MODES, type AcpMode } from '../shared/constants.ts'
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
  if (!response.ok) throw new HttpError(response.status)
  return response.json()
}

export function post(path: string, body: object, signal?: AbortSignal): Promise<unknown> {
  return request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })
}

type Decoder<T> = (value: unknown) => T

export class HttpError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`) }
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
