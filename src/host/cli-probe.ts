import type { CliAuthStatus, CliBinaryStatus } from '../shared/types.ts'
import type { SubprocessLike, SubprocessRuntimeLike } from './acp-process.ts'

const MAX_CAPTURE_BYTES = 64 * 1024
const VERSION_TIMEOUT_MS = 8_000
const AUTH_TIMEOUT_MS = 10_000
const STOP_GRACE_MS = 3_000

export interface CliCaptureResult {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

/**
 * Run one short official CLI command and capture bounded output.
 *
 * The CLI is only ever driven through its documented subcommands; no token or
 * credential file is read.
 */
export async function captureCliCommand(options: {
  readonly runtime: SubprocessRuntimeLike
  readonly executable: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly timeoutMs: number
  readonly graceMs?: number
}): Promise<CliCaptureResult> {
  const controller = new AbortController()
  let timedOut = false
  let child: SubprocessLike | undefined
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
    child?.terminate()
  }, Math.max(500, options.timeoutMs))
  timer.unref?.()

  try {
    child = options.runtime.spawn({
      argv: [options.executable, ...options.args],
      cwd: options.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: options.graceMs ?? STOP_GRACE_MS,
    })
    child.stdin?.end()
    const stdoutPromise = collectBounded(child.stdout)
    const stderrPromise = collectBounded(child.stderr)
    let outcome: { exitCode?: number | null; signal?: NodeJS.Signals | null } | undefined
    try {
      outcome = await child.done as { exitCode?: number | null; signal?: NodeJS.Signals | null }
    } catch {
      outcome = undefined
    }
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise])
    return {
      exitCode: typeof outcome?.exitCode === 'number' ? outcome.exitCode : null,
      signal: outcome?.signal ?? null,
      stdout,
      stderr,
      timedOut,
    }
  } catch (error) {
    if (timedOut || controller.signal.aborted) {
      return { exitCode: null, signal: null, stdout: '', stderr: '', timedOut }
    }
    throw error
  } finally {
    clearTimeout(timer)
    try {
      child?.terminate()
    } catch {
      // Provider already lost the process range.
    }
  }
}

function collectBounded(stream: NodeJS.ReadableStream | null | undefined): Promise<string> {
  if (!stream) return Promise.resolve('')
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let bytes = 0
    const finish = () => resolve(Buffer.concat(chunks).toString('utf8'))
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      if (bytes < MAX_CAPTURE_BYTES) {
        const take = buffer.subarray(0, MAX_CAPTURE_BYTES - bytes)
        chunks.push(take)
        bytes += take.byteLength
      }
    })
    stream.once('end', finish)
    stream.once('close', finish)
    stream.once('error', finish)
  })
}

/** `agy --version` → `1.5.29` (the CLI prints the bare version). */
export function parseCliVersion(output: string): string | null {
  const match = /(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?=\s|$)/m.exec(output.trim())
  return match?.[1] ?? null
}

/** `agy login --status` → `Signed in as <email> (Google OAuth).` */
export function parseAuthStatusOutput(
  output: string,
  exitCode: number | null,
): { signedIn: boolean | null; account: string | null; method: string | null } {
  const signed = /Signed in as\s+([^\s()]+)\s*(?:\(([^)]*)\))?/i.exec(output)
  if (signed) {
    const account = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(signed[1]!) ? signed[1]! : null
    return { signedIn: true, account, method: signed[2]?.trim() || null }
  }
  if (exitCode === 0) return { signedIn: true, account: null, method: null }
  if (exitCode === null) return { signedIn: null, account: null, method: null }
  return { signedIn: false, account: null, method: null }
}

export async function readCliBinaryStatus(options: {
  readonly runtime: SubprocessRuntimeLike
  readonly configuredPath: string
  readonly cwd: string
  readonly timeoutMs?: number
}): Promise<CliBinaryStatus> {
  const configured = options.configuredPath.trim() || 'agy'
  let executable: string
  try {
    executable = await options.runtime.resolveExecutable(configured)
  } catch {
    return { configured, path: null, available: false, version: null, errorCode: 'CLI_NOT_FOUND' }
  }
  try {
    const result = await captureCliCommand({
      runtime: options.runtime,
      executable,
      args: ['--version'],
      cwd: options.cwd,
      timeoutMs: options.timeoutMs ?? VERSION_TIMEOUT_MS,
    })
    const version = parseCliVersion(`${result.stdout}\n${result.stderr}`)
    if (result.timedOut || result.exitCode !== 0 || !version) {
      return { configured, path: executable, available: true, version, errorCode: 'CLI_VERSION_FAILED' }
    }
    return { configured, path: executable, available: true, version, errorCode: null }
  } catch {
    return { configured, path: executable, available: true, version: null, errorCode: 'CLI_VERSION_FAILED' }
  }
}

export async function readCliAuthStatus(options: {
  readonly runtime: SubprocessRuntimeLike
  readonly configuredPath: string
  readonly cwd: string
  readonly timeoutMs?: number
}): Promise<CliAuthStatus> {
  const configured = options.configuredPath.trim() || 'agy'
  let executable: string
  try {
    executable = await options.runtime.resolveExecutable(configured)
  } catch {
    return {
      available: false, signedIn: null, account: null, method: null,
      checkedAt: Date.now(), errorCode: 'CLI_NOT_FOUND',
    }
  }
  try {
    const result = await captureCliCommand({
      runtime: options.runtime,
      executable,
      args: ['login', '--status'],
      cwd: options.cwd,
      timeoutMs: options.timeoutMs ?? AUTH_TIMEOUT_MS,
    })
    if (result.timedOut) {
      return {
        available: true, signedIn: null, account: null, method: null,
        checkedAt: Date.now(), errorCode: 'CLI_STATUS_FAILED',
      }
    }
    const parsed = parseAuthStatusOutput(`${result.stdout}\n${result.stderr}`, result.exitCode)
    return {
      available: true,
      signedIn: parsed.signedIn,
      account: parsed.account,
      method: parsed.method,
      checkedAt: Date.now(),
      errorCode: parsed.signedIn === null ? 'CLI_STATUS_FAILED' : null,
    }
  } catch {
    return {
      available: true, signedIn: null, account: null, method: null,
      checkedAt: Date.now(), errorCode: 'CLI_STATUS_FAILED',
    }
  }
}
