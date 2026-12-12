import { homedir } from 'node:os'
import type {
  CliAuthStatus,
  CliBinaryStatus,
  CliInstallStatus,
  CliLoginStatus,
  CliPlatformStatus,
  CliReleaseStatus,
  CliStatusPayload,
} from '../shared/types.ts'
import type { SubprocessRuntimeLike } from './acp-process.ts'
import { CliOperationError } from './cli-errors.ts'
import { fetchCliManifest, installCliRelease } from './cli-install.ts'
import { CliLoginFlow } from './cli-login.ts'
import { readCliAuthStatus, readCliBinaryStatus } from './cli-probe.ts'
import {
  compareVersions,
  detectCliPlatform,
  resolveCliTarget,
  type CliPlatformProbe,
} from './cli-platform.ts'

const BINARY_TTL_MS = 10_000
const AUTH_TTL_MS = 10_000
const RELEASE_TTL_MS = 5 * 60_000
const RELEASE_FAILURE_TTL_MS = 30_000

type MutableInstallStatus = { -readonly [K in keyof CliInstallStatus]: CliInstallStatus[K] }
type Cached<T> = { readonly value: T; readonly at: number }

export interface CliManagerOptions {
  readonly runtime: SubprocessRuntimeLike
  readonly binaryPath: () => string
  readonly cwd: () => string
  /** Platform probe override (tests); defaults to the running host. */
  readonly platform?: () => CliPlatformProbe
  readonly home?: () => string
  readonly env?: () => NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly tempRoot?: string
  readonly now?: () => number
  readonly onInstalled?: (result: { readonly version: string; readonly targetPath: string }) => void
  readonly onSignedIn?: (account: string | null) => void
  /** Abort out-of-process work when the plugin fiber is disposed. */
  readonly signal?: AbortSignal
}

/**
 * Owns the official CLI lifecycle for one plugin instance: status probes, the
 * in-flight install job, and the sign-in flow.
 *
 * Everything here drives the unmodified official `agy` executable and Google's
 * own release manifest; no OAuth token is read, written, or forwarded.
 */
export class CliManager {
  private readonly options: CliManagerOptions
  private readonly login: CliLoginFlow
  private readonly disposeController = new AbortController()
  private binaryCache: Cached<CliBinaryStatus> | undefined
  private authCache: Cached<CliAuthStatus> | undefined
  private releaseCache: Cached<CliReleaseStatus> | undefined
  private binaryProbe: Promise<CliBinaryStatus> | undefined
  private authProbe: Promise<CliAuthStatus> | undefined
  private installState: MutableInstallStatus | undefined
  private installPromise: Promise<void> | undefined
  private installActive = false

  constructor(options: CliManagerOptions) {
    this.options = options
    options.signal?.addEventListener('abort', () => this.disposeController.abort(), { once: true })
    this.login = new CliLoginFlow({
      runtime: options.runtime,
      binaryPath: options.binaryPath,
      cwd: options.cwd,
      verify: () => this.readAuthStatus(true),
      onSettled: state => {
        if (state.phase === 'succeeded') {
          this.authCache = undefined
          this.options.onSignedIn?.(state.account)
        }
      },
      ...(options.now ? { now: options.now } : {}),
    })
  }

  async status(options: { readonly fresh?: boolean } = {}): Promise<CliStatusPayload> {
    const platformId = this.platformId()
    const [binary, auth, release] = await Promise.all([
      this.readBinaryStatus(options.fresh === true),
      this.readAuthStatus(options.fresh === true),
      this.readReleaseStatus(platformId),
    ])
    const newer = compareVersions(binary.version, release.latestVersion)
    return {
      binary,
      release: { ...release, updateAvailable: newer === null ? null : newer < 0 },
      platform: this.platformStatus(platformId, binary.path),
      auth,
      install: this.installStatus(),
      login: this.login.state(),
    }
  }

  async startInstall(): Promise<{ readonly install: CliInstallStatus }> {
    if (this.installActive) {
      throw new CliOperationError(409, 'CLI_INSTALL_IN_PROGRESS', 'another CLI install is running')
    }
    const platformId = this.platformId()
    if (!platformId) throw new CliOperationError(400, 'CLI_PLATFORM_UNSUPPORTED', 'no official CLI build for this platform')
    const binary = await this.readBinaryStatus(false)
    const targetPath = this.targetFor(binary.path)
    const state: MutableInstallStatus = {
      active: true,
      stage: 'checking',
      startedAt: this.now(),
      finishedAt: null,
      fromVersion: binary.version,
      toVersion: null,
      receivedBytes: 0,
      totalBytes: null,
      errorCode: null,
      targetPath,
    }
    this.installState = state
    this.installActive = true
    this.installPromise = this.runInstall(state, platformId, targetPath)
    return { install: { ...state } }
  }

  private async runInstall(state: MutableInstallStatus, platformId: string, targetPath: string): Promise<void> {
    try {
      const manifest = await fetchCliManifest({
        platformId,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        signal: this.disposeController.signal,
      })
      state.toVersion = manifest.version
      const result = await installCliRelease({
        manifest,
        targetPath,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.tempRoot ? { tempRoot: this.options.tempRoot } : {}),
        signal: this.disposeController.signal,
        onStage: event => {
          state.stage = event.stage
          if (typeof event.receivedBytes === 'number') state.receivedBytes = event.receivedBytes
          if (event.totalBytes !== undefined) state.totalBytes = event.totalBytes
        },
      })
      state.stage = 'done'
      state.toVersion = result.version
      state.finishedAt = this.now()
      this.binaryCache = undefined
      this.releaseCache = undefined
      this.options.onInstalled?.({ version: result.version, targetPath: result.targetPath })
    } catch (error) {
      state.stage = 'failed'
      state.finishedAt = this.now()
      state.errorCode = error instanceof CliOperationError ? error.code : 'CLI_INSTALL_FAILED'
    } finally {
      state.active = false
      this.installActive = false
      this.installPromise = undefined
    }
  }

  async startLogin(): Promise<{ login: CliLoginStatus; auth: CliAuthStatus }> {
    const login = await this.login.start()
    return { login, auth: await this.readAuthStatus(false) }
  }

  async submitLoginCode(code: string): Promise<{ login: CliLoginStatus; auth: CliAuthStatus }> {
    const login = await this.login.submit(code)
    return { login, auth: await this.readAuthStatus(false) }
  }

  async cancelLogin(): Promise<{ login: CliLoginStatus; auth: CliAuthStatus }> {
    const login = await this.login.cancel()
    return { login, auth: await this.readAuthStatus(false) }
  }

  /** Read `agy login --status` on demand (also used by the login flow verifier). */
  async readAuthStatus(fresh: boolean): Promise<CliAuthStatus> {
    const cached = this.authCache
    if (!fresh && cached && this.now() - cached.at < AUTH_TTL_MS) return cached.value
    if (!fresh && this.authProbe) return this.authProbe
    const probe = readCliAuthStatus({
      runtime: this.options.runtime,
      configuredPath: this.options.binaryPath(),
      cwd: this.options.cwd(),
    }).then(status => {
      this.authCache = { value: status, at: this.now() }
      return status
    }).finally(() => {
      this.authProbe = undefined
    })
    this.authProbe = probe
    return probe
  }

  private async readBinaryStatus(fresh: boolean): Promise<CliBinaryStatus> {
    const cached = this.binaryCache
    if (!fresh && cached && this.now() - cached.at < BINARY_TTL_MS) return cached.value
    if (!fresh && this.binaryProbe) return this.binaryProbe
    const probe = readCliBinaryStatus({
      runtime: this.options.runtime,
      configuredPath: this.options.binaryPath(),
      cwd: this.options.cwd(),
    }).then(status => {
      this.binaryCache = { value: status, at: this.now() }
      return status
    }).finally(() => {
      this.binaryProbe = undefined
    })
    this.binaryProbe = probe
    return probe
  }

  private async readReleaseStatus(platformId: string | null): Promise<CliReleaseStatus> {
    if (!platformId) {
      return { latestVersion: null, updateAvailable: null, checkedAt: null, errorCode: 'CLI_PLATFORM_UNSUPPORTED' }
    }
    const cached = this.releaseCache
    const ttl = cached?.value.errorCode ? RELEASE_FAILURE_TTL_MS : RELEASE_TTL_MS
    if (cached && this.now() - cached.at < ttl) return cached.value
    try {
      const manifest = await fetchCliManifest({
        platformId,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      })
      const value: CliReleaseStatus = {
        latestVersion: manifest.version, updateAvailable: null, checkedAt: this.now(), errorCode: null,
      }
      this.releaseCache = { value, at: this.now() }
      return value
    } catch (error) {
      const value: CliReleaseStatus = {
        latestVersion: null,
        updateAvailable: null,
        checkedAt: this.now(),
        errorCode: error instanceof CliOperationError ? error.code : 'CLI_RELEASE_FETCH_FAILED',
      }
      this.releaseCache = { value, at: this.now() }
      return value
    }
  }

  private platformId(): string | null {
    return detectCliPlatform(this.options.platform?.() ?? {})
  }

  private platformStatus(platformId: string | null, resolvedPath: string | null): CliPlatformStatus {
    return { id: platformId, installable: platformId !== null, targetPath: this.targetFor(resolvedPath) }
  }

  private targetFor(resolvedPath: string | null): string {
    return resolveCliTarget({
      resolvedPath,
      platform: this.options.platform?.().platform ?? process.platform,
      home: this.options.home?.() ?? homedir(),
      env: this.options.env?.() ?? process.env,
    })
  }

  private installStatus(): CliInstallStatus {
    const state = this.installState
    if (!state) {
      return {
        active: false, stage: 'idle', startedAt: null, finishedAt: null,
        fromVersion: null, toVersion: null, receivedBytes: 0, totalBytes: null,
        errorCode: null, targetPath: null,
      }
    }
    return { ...state }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  async dispose(): Promise<void> {
    this.disposeController.abort()
    await this.login.dispose()
    await this.installPromise?.catch(() => undefined)
  }
}
