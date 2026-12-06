import type { LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm'
import { DEFAULT_CONTEXT_WINDOW } from '../shared/constants.ts'
import { AntigravityError, createLlmError, type AntigravityErrorCode } from './errors.ts'
import { currentModelId, findSelectOption, optionEntries, reasoningMetadata } from './model-utils.ts'

const FRESH_MS = 30_000
const SNAPSHOT_MS = 2 * 60_000
const RETRY_COOLDOWN_MS = 5_000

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
}

export function readCatalog(state: {
  configOptions: unknown
  supportsImage: boolean
  contextWindow: number
  version: unknown
}): CatalogSnapshot {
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

/** Per-adapter memory only; configuration changes replace the scope and discard every result. */
export class ModelCatalog {
  private healthy?: Healthy
  private fault?: Fault
  private checkedAt: number | null = null
  private staleEligible = false
  private pending?: Discovery
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  reset(): void {
    this.pending?.controller.abort(new AntigravityError('ACP_CONFIG_CHANGED', 'Antigravity discovery was superseded.'))
    this.pending = undefined
    this.healthy = undefined
    this.fault = undefined
    this.checkedAt = null
    this.staleEligible = false
  }

  observeAuthorizationFailure(error: unknown): void {
    const fault = faultFor(error)
    if (fault.code !== 'ACP_AUTH_REQUIRED' && fault.code !== 'ACP_PERMISSION_DENIED') return
    this.reset()
    this.fault = fault
    this.checkedAt = this.now()
  }

  private history(): Healthy | undefined {
    if (this.healthy && this.now() - this.healthy.updatedAt >= SNAPSHOT_MS) this.healthy = undefined
    return this.healthy
  }

  available(): CatalogSnapshot | undefined {
    const history = this.history()
    if (this.pending || !history) return undefined
    if (!this.fault && this.now() - history.updatedAt < FRESH_MS) return history.value
    if (this.fault?.transient && this.staleEligible && this.checkedAt !== null
      && this.now() - this.checkedAt < RETRY_COOLDOWN_MS) return history.value
    return undefined
  }

  status(): CatalogStatus {
    const history = this.history()
    const available = this.available()
    const models = available?.models.map(({ id, name }) => ({ id, name })) ?? []
    return {
      status: this.pending ? 'refreshing' : available ? (this.fault ? 'stale' : 'ready')
        : this.fault ? 'unavailable' : 'idle',
      source: available && !this.fault ? 'acp' : history ? 'snapshot' : null,
      checkedAt: this.checkedAt,
      updatedAt: history?.updatedAt ?? null,
      models,
      defaultModel: models.find(model => model.id === available?.defaultModel) ?? null,
      errorCode: this.fault?.code ?? null,
      cliVersion: history?.value.cliVersion ?? null,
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
    if (!options.force && ((!this.fault && this.available())
      || (this.fault && checkedAt !== null && this.now() - checkedAt < RETRY_COOLDOWN_MS))) return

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
        this.staleEligible = false
      } catch (error) {
        if (this.pending?.controller !== controller) return
        this.fault = faultFor(error)
        const history = this.history()
        this.staleEligible = this.fault.transient === true && !!isolation && history?.isolation === isolation
        if (!this.fault.transient || (isolation && history?.isolation && history.isolation !== isolation)) {
          this.healthy = undefined
        }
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
