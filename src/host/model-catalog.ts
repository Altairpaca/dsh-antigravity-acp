import { RequestError } from '@agentclientprotocol/sdk'
import type { LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_CATALOG_VALIDATE_MS,
  DEFAULT_CONTEXT_WINDOW,
  MAX_CATALOG_VALIDATE_MS,
  MIN_CATALOG_VALIDATE_MS,
} from '../shared/constants.ts'
import { AntigravityError, createLlmError, type AntigravityErrorCode } from './errors.ts'
import { currentModelId, findSelectOption, optionEntries, reasoningMetadata } from './model-utils.ts'

/** After a failed probe, wait this long before asking agy again. */
const FAILURE_RETRY_MS = 60_000

interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: LlmModelReasoningInfo
}

export interface CatalogSnapshot {
  readonly models: readonly CatalogModel[]
  readonly defaultModel: string | undefined
  readonly supportsImage: boolean
  readonly contextWindow: number
  readonly cliVersion: string | null
}

export interface CatalogStatus {
  readonly status: 'idle' | 'refreshing' | 'ready' | 'stale' | 'unavailable'
  readonly source: 'acp' | 'snapshot' | null
  readonly checkedAt: number | null
  readonly updatedAt: number | null
  readonly models: readonly { readonly id: string; readonly name: string }[]
  readonly defaultModel: { readonly id: string; readonly name: string } | null
  readonly errorCode: AntigravityErrorCode | null
  readonly cliVersion: string | null
  /** Age of the last good snapshot; `null` before the first successful probe. */
  readonly ageMs: number | null
  /** True when the snapshot is older than the validate window or a probe failed. */
  readonly stale: boolean
}

interface CatalogState {
  readonly configOptions: unknown
  readonly supportsImage: boolean
  readonly contextWindow: number
  readonly version: unknown
}

export function readCatalog(state: CatalogState): CatalogSnapshot {
  const modelOption = findSelectOption(state.configOptions, 'model')
  const defaultModel = currentModelId(modelOption)
  const entries = optionEntries(modelOption)
  if (!entries.length && defaultModel) entries.push({ value: defaultModel })
  const defaultReasoning = defaultModel
    ? reasoningMetadata(findSelectOption(state.configOptions, 'thought_level'))
    : undefined
  return {
    models: entries.map(model => ({
      id: model.value,
      name: model.name ?? model.value,
      ...(model.description ? { description: model.description } : {}),
      // Session options describe only the model ACP confirms is current in this probe.
      ...(model.value === defaultModel && defaultReasoning ? { reasoning: defaultReasoning } : {}),
    })),
    defaultModel,
    supportsImage: state.supportsImage,
    contextWindow: Number.isSafeInteger(state.contextWindow) && state.contextWindow > 0
      ? state.contextWindow : DEFAULT_CONTEXT_WINDOW,
    cliVersion: typeof state.version === 'string' && /^[0-9][0-9A-Za-z.+-]{0,63}$/.test(state.version)
      ? state.version : null,
  }
}

/** Enrich the initial catalog by switching models in a disposable, prompt-free ACP session. */
export async function probeModelReasoning(
  state: CatalogState,
  selectModel: (id: string, signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
): Promise<CatalogSnapshot> {
  signal.throwIfAborted()
  const snapshot = readCatalog(state)
  if (!snapshot.defaultModel) return snapshot

  const models = [...snapshot.models]
  for (const [index, model] of models.entries()) {
    if (model.id === snapshot.defaultModel) continue
    signal.throwIfAborted()
    let configOptions: unknown
    try {
      configOptions = await selectModel(model.id, signal)
    } catch (error) {
      signal.throwIfAborted()
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      const fault = faultFor(error)
      if (fault.transient || fault.code === 'ACP_AUTH_REQUIRED' || fault.code === 'ACP_PERMISSION_DENIED') throw error
      if (code === -32601) break // Older server doesn't implement session/set_config_option.
      // A single rejected model switch cannot invalidate the advertised catalog.
      if (error instanceof RequestError || fault.code === 'ACP_MODEL_UNAVAILABLE') continue
      throw error
    }
    signal.throwIfAborted()
    if (currentModelId(findSelectOption(configOptions, 'model')) !== model.id) continue
    // A supported level can carry over from the previous model. Only its option
    // list is authoritative, not the current value as a DSH adapter default.
    const reasoning = reasoningMetadata(findSelectOption(configOptions, 'thought_level'), false)
    if (reasoning) models[index] = { ...model, reasoning }
  }
  return { ...snapshot, models }
}

type Fault = { code: AntigravityErrorCode; message: string; transient?: true }

function faultFor(error: unknown): Fault {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  switch (code) {
    case -32000:
    case 401:
    case 'ACP_AUTH_REQUIRED':
      return { code: 'ACP_AUTH_REQUIRED', message: 'Antigravity sign-in is required. Sign in with the official agy CLI, then retry.' }
    case 403:
    case 'EACCES':
    case 'EPERM':
    case 'ACP_PERMISSION_DENIED':
      return { code: 'ACP_PERMISSION_DENIED', message: 'Antigravity denied access to the catalog.' }
    case 'ACP_TIMEOUT':
      return { code, message: 'Antigravity model discovery timed out. Retry to discover the current models.', transient: true }
    case 'ACP_DISCONNECTED':
      return { code, message: 'Antigravity disconnected during model discovery. Verify agy and retry.', transient: true }
    case 'ACP_NON_LOCALHOST_DISABLED':
      return { code, message: 'Antigravity is disabled on a non-localhost DSH listener.' }
    case 'ACP_MODEL_UNAVAILABLE':
      return { code, message: 'Antigravity did not report a usable model or ACP default. Retry discovery.' }
    default:
      return { code: 'ACP_RPC_ERROR', message: 'Antigravity model discovery failed. Verify agy and retry.' }
  }
}

interface Healthy {
  readonly value: CatalogSnapshot
  readonly updatedAt: number
  /** Hash of a verified local account/authorization epoch and executable identity; never exposed. */
  readonly isolation?: string
}

interface Discovery {
  readonly controller: AbortController
  readonly done: Promise<void>
}

/**
 * Per-adapter memory only; configuration changes replace the scope and discard every result.
 *
 * Two lifetimes, deliberately separate:
 *
 * - DISPLAY: a successful snapshot never expires. Settings and the model picker
 *   keep showing it together with its age, so a catalogue that has not been
 *   refreshed reads as "cached N ago", never as "no models". Only a proven
 *   identity change (authorization/permission failure) clears it.
 * - VALIDATION: `discover()` reuses the snapshot for `validateMs` (default 10
 *   minutes, configurable up to 1 hour) and then probes agy once. Prompt-time
 *   model resolution goes through here, so a retired model cannot be used
 *   forever while the per-turn probe cost disappears.
 */
export class ModelCatalog {
  private healthy?: Healthy
  private fault?: Fault
  private checkedAt: number | null = null
  private pending?: Discovery
  private validateMs = DEFAULT_CATALOG_VALIDATE_MS
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  /** Set the reuse window for a discovered catalogue. Never discards a snapshot. */
  configure(options: { validateMs?: number }): void {
    if (options.validateMs === undefined || !Number.isFinite(options.validateMs)) return
    this.validateMs = Math.min(MAX_CATALOG_VALIDATE_MS, Math.max(MIN_CATALOG_VALIDATE_MS, Math.floor(options.validateMs)))
  }

  reset(): void {
    this.pending?.controller.abort(new AntigravityError('ACP_CONFIG_CHANGED', 'Antigravity discovery was superseded.'))
    this.pending = undefined
    this.healthy = undefined
    this.fault = undefined
    this.checkedAt = null
  }

  observeAuthorizationFailure(error: unknown): void {
    const fault = faultFor(error)
    if (fault.code !== 'ACP_AUTH_REQUIRED' && fault.code !== 'ACP_PERMISSION_DENIED') return
    this.reset()
    this.fault = fault
    this.checkedAt = this.now()
  }

  private snapshotAge(): number | null {
    return this.healthy ? this.now() - this.healthy.updatedAt : null
  }

  /** Inside the validate window and not shadowed by a fault: a probe would add nothing. */
  fresh(): boolean {
    return this.healthy !== undefined && this.fault === undefined && (this.snapshotAge() ?? 0) < this.validateMs
  }

  /** Last good snapshot, regardless of age. Display and prompt paths read this. */
  available(): CatalogSnapshot | undefined {
    return this.healthy?.value
  }

  status(): CatalogStatus {
    const snapshot = this.healthy
    const value = snapshot?.value
    const ageMs = this.snapshotAge()
    const stale = snapshot !== undefined && (this.fault !== undefined || (ageMs ?? 0) >= this.validateMs)
    const models = value?.models.map(({ id, name }) => ({ id, name })) ?? []
    return {
      status: this.pending ? 'refreshing'
        : snapshot === undefined ? (this.fault ? 'unavailable' : 'idle')
          : stale ? 'stale' : 'ready',
      source: snapshot === undefined ? null : stale ? 'snapshot' : 'acp',
      checkedAt: this.checkedAt,
      updatedAt: snapshot?.updatedAt ?? null,
      models,
      defaultModel: models.find(model => model.id === value?.defaultModel) ?? null,
      errorCode: this.fault?.code ?? null,
      cliVersion: snapshot?.value.cliVersion ?? null,
      ageMs,
      stale,
    }
  }

  current(): CatalogSnapshot {
    const available = this.available()
    if (available) return available
    const fault = this.fault ?? faultFor(new AntigravityError('ACP_MODEL_UNAVAILABLE', 'No catalog.'))
    throw createLlmError(fault.message, fault.code)
  }

  /** Shared in-flight probe, but no sharing across a reset/dispose. Caller cancellation does not cancel other readers. */
  async discover(options: {
    force: boolean
    timeoutMs: number
    probe: (signal: AbortSignal, identify: (scope: string | undefined) => void) => Promise<CatalogSnapshot>
  }): Promise<void> {
    if (this.pending) return this.pending.done
    const checkedAt = this.checkedAt
    if (!options.force && (this.fresh()
      || (this.fault !== undefined && checkedAt !== null && this.now() - checkedAt < FAILURE_RETRY_MS))) return

    const controller = new AbortController()
    const { signal } = controller
    const timeout = setTimeout(() => controller.abort(new AntigravityError('ACP_TIMEOUT', 'Discovery timed out.')), options.timeoutMs)
    let isolation: string | undefined
    let interrupted!: () => void
    const aborted = new Promise<never>((_, reject) => {
      interrupted = () => reject(signal.reason)
      signal.addEventListener('abort', interrupted, { once: true })
    })
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return options.probe(signal, value => { isolation = value })
    })
    const done = (async () => {
      try {
        const snapshot = await Promise.race([work, aborted])
        if (this.pending?.controller !== controller) return
        if (!snapshot.models.length) throw new AntigravityError('ACP_MODEL_UNAVAILABLE', 'No ACP models.')
        this.healthy = { value: snapshot, updatedAt: this.now(), isolation }
        this.fault = undefined
      } catch (error) {
        if (this.pending?.controller !== controller) return
        this.fault = faultFor(error)
        const history = this.healthy
        // A transient failure keeps the last good snapshot for DISPLAY (the
        // list must not blank out just because one probe timed out). Anything
        // that proves a different account/authorization scope still drops it:
        // showing another identity's model list is worse than showing nothing.
        const identityChanged = isolation !== undefined && history?.isolation !== undefined
          && history.isolation !== isolation
        if (!this.fault.transient || identityChanged) this.healthy = undefined
      } finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', interrupted)
        if (this.pending?.controller === controller) {
          this.checkedAt = this.now()
          this.pending = undefined
        }
      }
    })()
    this.pending = { controller, done }
    return done
  }
}
