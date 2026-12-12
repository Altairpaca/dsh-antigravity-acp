import type { CliAuthStatus, CliLoginPhase, CliLoginStatus } from '../shared/types.ts'
import type { SubprocessLike, SubprocessRuntimeLike } from './acp-process.ts'
import { CliOperationError } from './cli-errors.ts'

const MAX_OUTPUT_BYTES = 16 * 1024
const DEFAULT_OVERALL_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_URL_TIMEOUT_MS = 60 * 1000
const DEFAULT_CODE_TIMEOUT_MS = 120 * 1000
const STOP_GRACE_MS = 5_000
const SIGN_IN_URL_PATTERN = /https:\/\/(?:accounts\.google\.com|antigravity\.google(?:\.[a-z.]+)?)\/[^\s"'<>`\\]+/gi
const SUCCESS_HINT = /signed in as|login successful|sign-in successful|successfully signed in|authentication successful/i

type MutableLoginStatus = { -readonly [K in keyof CliLoginStatus]: CliLoginStatus[K] }

/** The last official sign-in URL printed by the CLI (the CLI may rotate it). */
export function extractSignInUrl(output: string): string | null {
  let latest: string | null = null
  for (const match of output.matchAll(SIGN_IN_URL_PATTERN)) {
    latest = trimUrlPunctuation(match[0])
  }
  return latest
}

function trimUrlPunctuation(value: string): string {
  return value.replace(/[),.;:'"\]]+$/, '')
}

/** Keep one diagnostic line, with URLs and token-like strings removed. */
export function sanitizeLoginMessage(value: string): string | null {
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const line = lines.at(-1)
  if (!line) return null
  const redacted = line
    .replace(/https?:\/\/\S+/g, '[link]')
    .replace(/[A-Za-z0-9_\-./+=]{40,}/g, '[redacted]')
    .slice(0, 240)
  return redacted || null
}

export interface CliLoginFlowOptions {
  readonly runtime: SubprocessRuntimeLike
  readonly binaryPath: () => string
  readonly cwd: () => string
  /** Authoritative check after the CLI exits successfully (`agy login --status`). */
  readonly verify: () => Promise<CliAuthStatus>
  readonly onSettled?: (state: CliLoginStatus) => void
  readonly now?: () => number
  readonly overallTimeoutMs?: number
  readonly urlTimeoutMs?: number
  readonly codeTimeoutMs?: number
}

/**
 * Owns one `agy login --no-browser` child process.
 *
 * Compliance: the plugin only displays the URL the official CLI prints, opens
 * it in the user's browser, and pipes the user-supplied authorization code back
 * to that same child. Nothing here reads, stores, or forwards OAuth material.
 */
export class CliLoginFlow {
  private readonly options: CliLoginFlowOptions
  private current: MutableLoginStatus = {
    phase: 'idle', url: null, startedAt: null, finishedAt: null, account: null, errorCode: null, message: null,
  }
  private child: SubprocessLike | undefined
  private output = ''
  private timer: NodeJS.Timeout | undefined
  private running = false
  private cancelling = false
  private disposed = false

  constructor(options: CliLoginFlowOptions) {
    this.options = options
  }

  state(): CliLoginStatus {
    return { ...this.current }
  }

  isActive(): boolean {
    return this.running
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  async start(): Promise<CliLoginStatus> {
    if (this.running) return this.state()
    this.disposed = false
    this.cancelling = false
    this.output = ''
    let executable: string
    try {
      executable = await this.options.runtime.resolveExecutable(this.options.binaryPath().trim() || 'agy')
    } catch {
      throw new CliOperationError(400, 'CLI_NOT_FOUND', 'the official agy CLI is not installed')
    }
    this.current = {
      phase: 'starting', url: null, startedAt: this.now(), finishedAt: null, account: null, errorCode: null, message: null,
    }
    this.running = true
    try {
      const child = this.options.runtime.spawn({
        argv: [executable, 'login', '--no-browser'],
        cwd: this.options.cwd(),
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: STOP_GRACE_MS,
      })
      this.child = child
      if (!child.stdin) throw new Error('login process has no stdin')
      child.stdout?.on('data', (chunk: Buffer | string) => this.onOutput(chunk))
      child.stderr?.on('data', (chunk: Buffer | string) => this.onOutput(chunk))
      void child.done.then(
        outcome => this.onExit(outcome as { exitCode?: number | null }),
        () => this.onExit(undefined),
      )
      this.armTimer(this.options.urlTimeoutMs ?? DEFAULT_URL_TIMEOUT_MS, () => {
        if (this.current.phase === 'starting') this.fail('LOGIN_TIMEOUT', null)
      })
    } catch (error) {
      this.running = false
      this.child = undefined
      this.current = {
        ...this.current, phase: 'failed', finishedAt: this.now(),
        errorCode: 'LOGIN_START_FAILED',
        message: error instanceof Error ? error.message.slice(0, 240) : null,
      }
      throw new CliOperationError(500, 'LOGIN_START_FAILED', error instanceof Error ? error.message : undefined)
    }
    return this.state()
  }

  async submit(code: string): Promise<CliLoginStatus> {
    const trimmed = typeof code === 'string' ? code.trim() : ''
    if (!trimmed) throw new CliOperationError(400, 'LOGIN_CODE_INVALID', 'empty authorization code')
    if (trimmed.length > 2_048 || !/^[\x21-\x7e]+$/.test(trimmed)) {
      throw new CliOperationError(400, 'LOGIN_CODE_INVALID', 'authorization code is not printable text')
    }
    if (this.current.phase !== 'waiting-code' || !this.child?.stdin) {
      throw new CliOperationError(409, 'LOGIN_NOT_WAITING_CODE', 'no login flow is waiting for a code')
    }
    this.current = { ...this.current, phase: 'submitting', errorCode: null, message: null }
    try {
      if (!this.child.stdin.writable) throw new Error('login stdin is closed')
      this.child.stdin.write(`${trimmed}\n`)
    } catch (error) {
      this.current = { ...this.current, phase: 'waiting-code' }
      throw new CliOperationError(409, 'LOGIN_NOT_WAITING_CODE', error instanceof Error ? error.message : undefined)
    }
    this.armTimer(this.options.codeTimeoutMs ?? DEFAULT_CODE_TIMEOUT_MS, () => {
      if (this.current.phase === 'submitting' || this.current.phase === 'verifying') {
        this.fail('LOGIN_TIMEOUT', null)
      }
    })
    return this.state()
  }

  async cancel(): Promise<CliLoginStatus> {
    if (!this.running) return this.state()
    this.cancelling = true
    this.clearTimer()
    try {
      this.child?.terminate()
    } catch {
      // Process range already gone.
    }
    this.running = false
    this.current = {
      ...this.current, phase: 'cancelled', finishedAt: this.now(), errorCode: 'LOGIN_CANCELLED', message: null,
    }
    this.options.onSettled?.(this.state())
    return this.state()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.running) await this.cancel().catch(() => undefined)
    this.clearTimer()
    this.child = undefined
  }

  private onOutput(chunk: Buffer | string): void {
    if (!this.running) return
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    this.output = (this.output + text).slice(-MAX_OUTPUT_BYTES)
    const url = extractSignInUrl(this.output)
    if (url && url !== this.current.url) {
      this.current = {
        ...this.current,
        url,
        phase: this.current.phase === 'starting' ? 'waiting-code' : this.current.phase,
      }
      this.armTimer(this.options.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS, () => this.fail('LOGIN_TIMEOUT', null))
    } else if (url && this.current.phase === 'starting') {
      this.current = { ...this.current, phase: 'waiting-code' }
    }
  }

  private onExit(outcome: { exitCode?: number | null } | undefined): void {
    if (!this.running) return
    this.running = false
    this.clearTimer()
    const exitCode = typeof outcome?.exitCode === 'number' ? outcome.exitCode : null
    if (this.cancelling) {
      this.current = { ...this.current, phase: 'cancelled', finishedAt: this.now(), errorCode: 'LOGIN_CANCELLED' }
      this.options.onSettled?.(this.state())
      return
    }
    if (exitCode === 0) {
      void this.finishVerified()
      return
    }
    const succeededSoftly = this.current.phase === 'submitting' && SUCCESS_HINT.test(this.output)
    if (succeededSoftly) {
      void this.finishVerified()
      return
    }
    this.current = {
      ...this.current,
      phase: 'failed',
      finishedAt: this.now(),
      errorCode: this.current.phase === 'submitting' ? 'LOGIN_FAILED' : 'LOGIN_FAILED',
      message: sanitizeLoginMessage(this.output) ?? null,
    }
    this.options.onSettled?.(this.state())
  }

  private async finishVerified(): Promise<void> {
    this.current = { ...this.current, phase: 'verifying', errorCode: null }
    let auth: CliAuthStatus | undefined
    try {
      auth = await this.options.verify()
    } catch {
      auth = undefined
    }
    if (auth?.signedIn === true) {
      this.current = {
        ...this.current, phase: 'succeeded', finishedAt: this.now(),
        account: auth.account ?? this.current.account, errorCode: null, message: null,
      }
    } else {
      this.current = {
        ...this.current, phase: 'failed', finishedAt: this.now(),
        errorCode: 'LOGIN_VERIFY_FAILED', message: 'the status probe did not confirm a signed-in account',
      }
    }
    this.options.onSettled?.(this.state())
  }

  private fail(code: string, message: string | null): void {
    if (!this.running) return
    this.running = false
    this.clearTimer()
    try {
      this.child?.terminate()
    } catch {
      // Process range already gone.
    }
    this.current = {
      ...this.current, phase: 'failed', finishedAt: this.now(), errorCode: code,
      message: message ?? sanitizeLoginMessage(this.output) ?? null,
    }
    this.options.onSettled?.(this.state())
  }

  private armTimer(timeoutMs: number, onTimeout: () => void): void {
    this.clearTimer()
    this.timer = setTimeout(onTimeout, Math.max(500, timeoutMs))
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  /** Test/diagnostic helper: the phases that mean "a child is still ours". */
  static isBusyPhase(phase: CliLoginPhase): boolean {
    return phase === 'starting' || phase === 'waiting-code' || phase === 'submitting' || phase === 'verifying'
  }
}
