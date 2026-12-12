import {
  USAGE_AUTO_REFRESH_COALESCE_MS,
  USAGE_AUTO_RETRY_MS,
} from '../shared/constants.ts'
import type {
  UsageQuotaBucket,
  UsageQuotaGroup,
  UsageQuotaState,
  UsageQuotaStatus,
} from '../shared/types.ts'
import type { SubprocessLike, SubprocessRuntimeLike } from './acp-process.ts'
import { AntigravityError } from './errors.ts'

const MAX_STDOUT_BYTES = 256 * 1024
const MAX_STDERR_BYTES = 16 * 1024
const MAX_USAGE_TIMEOUT_MS = 30_000

export interface ParsedUsageQuota {
  readonly description: string | null
  readonly groups: readonly UsageQuotaGroup[]
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asOptionalText(value: unknown, maxLength = 512): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLength) : undefined
}

function clampFraction(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

function extractJsonObject(rawStdout: string): Record<string, unknown> | undefined {
  const trimmed = rawStdout.trim()
  if (!trimmed) return undefined
  try {
    return asRecord(JSON.parse(trimmed))
  } catch {
    const lines = trimmed.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim()
      if (!line || !line.startsWith('{')) continue
      try {
        const parsed = asRecord(JSON.parse(line))
        if (parsed) return parsed
      } catch {
        // Continue scanning earlier lines.
      }
    }
    return undefined
  }
}

export function isUsageAuthMessage(text: string): boolean {
  return /\b(unauthori[sz]ed|not\s+logged\s+in|sign\s+in|login\s+required|auth\s+required|401)\b/i.test(text)
}

export function parseAgyUsageOutput(rawStdout: string): ParsedUsageQuota {
  const root = extractJsonObject(rawStdout)
  if (!root) {
    throw new AntigravityError('USAGE_INVALID_RESPONSE', 'Antigravity usage CLI returned an invalid JSON payload.')
  }
  const status = typeof root.status === 'string' ? root.status.toUpperCase() : ''
  if (status && status !== 'SUCCESS') {
    const msg = typeof root.error === 'string'
      ? root.error
      : typeof root.response === 'string'
        ? root.response
        : ''
    if (isUsageAuthMessage(msg)) {
      throw new AntigravityError(
        'ACP_AUTH_REQUIRED',
        'Sign in with the official agy CLI outside DSH, then retry.',
      )
    }
    throw new AntigravityError('USAGE_UNAVAILABLE', 'Antigravity usage CLI reported a failure.')
  }

  const command = asRecord(root.command)
  const data = asRecord(command?.data)
  if (command?.name !== 'usage' || !data || !Array.isArray(data.groups)) {
    throw new AntigravityError('USAGE_INVALID_RESPONSE', 'Antigravity usage CLI returned an unexpected structure.')
  }

  const groups: UsageQuotaGroup[] = []
  for (const rawGroup of data.groups) {
    const group = asRecord(rawGroup)
    const groupName = asOptionalText(group?.name, 160)
    if (!group || !groupName || !Array.isArray(group.buckets)) continue

    const buckets: UsageQuotaBucket[] = []
    for (const rawBucket of group.buckets) {
      const bucket = asRecord(rawBucket)
      const id = asOptionalText(bucket?.id, 128)
      const name = asOptionalText(bucket?.name, 160)
      if (!bucket || !id || !name) continue
      const disabled = bucket.disabled === true
      const description = asOptionalText(bucket.description, 512)
      const window = asOptionalText(bucket.window, 64)
      const resetTime = asOptionalText(bucket.reset_time, 128)
      buckets.push({
        id,
        name,
        ...(description ? { description } : {}),
        ...(window ? { window } : {}),
        remainingFraction: disabled ? null : clampFraction(bucket.remaining_fraction),
        ...(resetTime ? { resetTime } : {}),
        ...(disabled ? { disabled: true } : {}),
      })
    }

    const groupDescription = asOptionalText(group.description, 512)
    groups.push({
      name: groupName,
      ...(groupDescription ? { description: groupDescription } : {}),
      buckets,
    })
  }

  return {
    description: asOptionalText(data.description, 1024) ?? null,
    groups,
  }
}

function classifyUsageError(error: unknown): string {
  if (error instanceof AntigravityError) return error.code
  if (error instanceof Error) {
    if (error.name === 'AbortError' || /timed?\s*out/i.test(error.message)) return 'USAGE_TIMEOUT'
    if (isUsageAuthMessage(error.message)) return 'ACP_AUTH_REQUIRED'
  }
  return 'USAGE_UNAVAILABLE'
}

function collectBounded(
  stream: NodeJS.ReadableStream | null | undefined,
  maxBytes: number,
): Promise<string> {
  if (!stream) return Promise.resolve('')
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let bytes = 0
    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (bytes < maxBytes) {
        const take = buf.subarray(0, maxBytes - bytes)
        chunks.push(take)
        bytes += take.byteLength
      }
    })
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    stream.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

export async function fetchAgyUsageQuota(params: {
  readonly runtime: SubprocessRuntimeLike
  readonly binaryPath: string
  readonly cwd: string
  readonly timeoutMs: number
  readonly graceMs?: number
  readonly signal?: AbortSignal
}): Promise<ParsedUsageQuota> {
  const executable = await params.runtime.resolveExecutable(params.binaryPath)
  params.signal?.throwIfAborted()

  const timeoutMs = Math.max(1_000, Math.min(params.timeoutMs, MAX_USAGE_TIMEOUT_MS))
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(params.signal?.reason)
  params.signal?.addEventListener('abort', onParentAbort, { once: true })

  let child: SubprocessLike | undefined
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
    child?.terminate()
  }, timeoutMs)
  timer.unref?.()

  try {
    child = params.runtime.spawn({
      argv: [executable, 'usage', '--output-format', 'json'],
      cwd: params.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: params.graceMs,
    })
    child.stdin?.end()

    const stdoutPromise = collectBounded(child.stdout, MAX_STDOUT_BYTES)
    const stderrPromise = collectBounded(child.stderr, MAX_STDERR_BYTES)
    const exitedCleanly = await child.waitForExit(controller.signal)
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise])

    if (timedOut) {
      throw new AntigravityError('USAGE_TIMEOUT', 'Timed out while reading Antigravity quota.')
    }
    params.signal?.throwIfAborted()

    if (!exitedCleanly) {
      if (isUsageAuthMessage(`${stderr}\n${stdout}`)) {
        throw new AntigravityError(
          'ACP_AUTH_REQUIRED',
          'Sign in with the official agy CLI outside DSH, then retry.',
        )
      }
      throw new AntigravityError('USAGE_UNAVAILABLE', 'Antigravity usage CLI exited with a non-zero status.')
    }

    return parseAgyUsageOutput(stdout)
  } catch (error) {
    if (timedOut) {
      throw new AntigravityError('USAGE_TIMEOUT', 'Timed out while reading Antigravity quota.')
    }
    throw error
  } finally {
    clearTimeout(timer)
    params.signal?.removeEventListener('abort', onParentAbort)
    child?.terminate()
  }
}

export class UsageQuotaTracker {
  private lastSnapshot: ParsedUsageQuota | null = null
  private checkedAt: number | null = null
  private updatedAt: number | null = null
  private errorCode: string | null = null
  private inFlight: Promise<UsageQuotaStatus> | undefined
  private autoCooldownUntil = 0
  private generation = 0
  /** Injected clock so freshness/throttle decisions are testable without wall-clock sleeps. */
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  status(): UsageQuotaStatus {
    const state: UsageQuotaState = this.inFlight
      ? 'refreshing'
      : this.lastSnapshot
        ? (this.errorCode ? 'stale' : 'ready')
        : this.errorCode
          ? 'unavailable'
          : 'idle'

    return {
      status: state,
      checkedAt: this.checkedAt,
      updatedAt: this.updatedAt,
      errorCode: this.errorCode,
      description: this.lastSnapshot?.description ?? null,
      groups: this.lastSnapshot?.groups ?? [],
    }
  }

  reset(): void {
    this.generation += 1
    this.lastSnapshot = null
    this.checkedAt = null
    this.updatedAt = null
    this.errorCode = null
    this.inFlight = undefined
    this.autoCooldownUntil = 0
  }

  async refresh(
    probe: () => Promise<ParsedUsageQuota>,
    options?: { readonly auto?: boolean },
  ): Promise<UsageQuotaStatus> {
    if (this.inFlight) return this.inFlight
    if (options?.auto === true && this.now() < this.autoCooldownUntil) {
      return this.status()
    }

    const generation = this.generation
    let run!: Promise<UsageQuotaStatus>
    run = (async (): Promise<UsageQuotaStatus> => {
      try {
        const snapshot = await probe()
        if (generation !== this.generation) return this.status()
        const now = this.now()
        this.lastSnapshot = snapshot
        this.checkedAt = now
        this.updatedAt = now
        this.errorCode = null
        this.autoCooldownUntil = now + USAGE_AUTO_REFRESH_COALESCE_MS
      } catch (error) {
        if (generation !== this.generation) return this.status()
        const now = this.now()
        this.checkedAt = now
        this.errorCode = classifyUsageError(error)
        this.autoCooldownUntil = now + USAGE_AUTO_RETRY_MS
      } finally {
        if (this.inFlight === run) {
          this.inFlight = undefined
        }
      }
      return this.status()
    })()

    this.inFlight = run
    return run
  }
}
