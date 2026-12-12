import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream, RequestError } from '@agentclientprotocol/sdk'
import type { AcpMode } from '../shared/constants.ts'
import { PLUGIN_ID } from '../shared/constants.ts'
import type { AntigravityConfig } from './config.ts'
import { AntigravityError } from './errors.ts'
import type { AcpConfigOption, AcpPromptBlock } from './model-utils.ts'

const PACKAGE_VERSION = '0.5.0'
const MAX_STDERR_BYTES = 16 * 1024

export interface SubprocessLike {
  readonly stdin?: NodeJS.WritableStream & { end(): void } | null
  readonly stdout?: NodeJS.ReadableStream | null
  readonly stderr?: NodeJS.ReadableStream | null
  readonly done: Promise<unknown>
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

export interface SubprocessRuntimeLike {
  resolveExecutable(binaryPath: string): Promise<string>
  spawn(spec: {
    argv: string[]
    cwd: string
    stdio: { stdin: 'pipe'; stdout: 'pipe'; stderr: 'pipe' }
    graceMs?: number
    env?: Record<string, string>
  }): SubprocessLike
}

export interface AcpMcpServerSpec {
  readonly name: string
  readonly type?: 'http' | 'sse' | 'stdio'
  readonly url?: string
  readonly headers?: readonly { readonly name: string; readonly value: string }[]
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: readonly { readonly name: string; readonly value: string }[]
}

export interface AcpSessionResponse {
  readonly sessionId: string
  readonly configOptions?: AcpConfigOption[]
  readonly modes?: {
    readonly currentModeId?: string
    readonly availableModes?: readonly { readonly id: string; readonly name?: string; readonly description?: string }[]
  }
  readonly _meta?: Record<string, unknown>
}

// ACP resume acknowledges the supplied session ID and may omit it in its response.
export type AcpResumeResponse = Omit<AcpSessionResponse, 'sessionId'> & { readonly sessionId?: string }

export interface AcpPromptResponse {
  readonly stopReason: string
  readonly usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly cachedReadTokens?: number
    readonly totalTokens?: number
  }
  readonly _meta?: Record<string, unknown>
}

export interface AcpListSessionsResponse {
  readonly sessions: readonly {
    readonly sessionId: string
    readonly cwd?: string
    readonly title?: string
    readonly updatedAt?: string
  }[]
  readonly nextCursor?: string
}

export interface AcpElicitationRequest {
  readonly sessionId?: string
  readonly message: string
  readonly requestedSchema?: Record<string, unknown>
  readonly mode?: 'form' | 'url'
  readonly url?: string
  readonly elicitationId?: string
}

export interface AcpElicitationResponse {
  readonly action: 'accept' | 'decline' | 'cancel'
  readonly content?: Record<string, unknown>
}

export interface AcpNewSessionOptions {
  readonly systemPromptAppend?: string
  readonly additionalDirectories?: readonly string[]
}

export interface AcpStartOptions {
  readonly runtime: SubprocessRuntimeLike
  readonly config: Pick<AntigravityConfig, 'binaryPath' | 'sandbox' | 'autoApproveTools' | 'requestTimeoutMs' | 'stopGraceMs'>
  readonly cwd: string
  readonly env?: Record<string, string>
  readonly signal?: AbortSignal
  readonly onUpdate: (params: Record<string, unknown>) => void
  readonly onPermission: (params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>
  readonly onElicitation?: (params: AcpElicitationRequest) => Promise<AcpElicitationResponse> | AcpElicitationResponse
  readonly onExit: () => void
  /** Resolved permission plan; takes precedence over the legacy sandbox/autoApprove fields. */
  readonly permission?: { readonly sandbox: boolean; readonly autoApproveTools: boolean }
}

/**
 * Build CLI arguments for the unmodified official `agy acp` subprocess.
 * Compliance: never passes system-prompt override flags or strips native agy tools.
 */
export function acpArguments(
  config: Pick<AntigravityConfig, 'sandbox' | 'autoApproveTools'>,
  permission?: { readonly sandbox: boolean; readonly autoApproveTools: boolean },
): string[] {
  const sandbox = permission?.sandbox ?? config.sandbox
  const autoApprove = permission?.autoApproveTools ?? config.autoApproveTools
  const args = ['acp']
  if (sandbox) args.push('--sandbox')
  if (autoApprove) args.push('--dangerously-skip-permissions')
  return args
}

/** Build `_meta.antigravity` payload for `session/new` and `session/resume`. */
export function buildAntigravitySessionMeta(options?: AcpNewSessionOptions): Record<string, unknown> | undefined {
  const agyMeta: Record<string, unknown> = {}
  if (options?.systemPromptAppend && options.systemPromptAppend.trim().length > 0) {
    // Verified Phase 0 contract: top-level `systemPrompt` is silently ignored by agy 1.5.25;
    // `_meta.antigravity.systemPrompt.append` is strictly append-only and 100% effective.
    agyMeta.systemPrompt = { append: options.systemPromptAppend }
  }
  if (options?.additionalDirectories && options.additionalDirectories.length > 0) {
    agyMeta.additionalDirectories = [...options.additionalDirectories]
  }
  if (Object.keys(agyMeta).length === 0) return undefined
  return { antigravity: agyMeta }
}

/** One official `agy acp` subprocess and its single JSON-RPC NDJSON ACP connection. */
export class AcpProcess {
  private readonly child: SubprocessLike
  private readonly connection: {
    close(): void
    agent: {
      request(method: string, params?: unknown): Promise<unknown>
      notify(method: string, params?: unknown): Promise<void>
    }
  }
  private readonly config: Pick<AntigravityConfig, 'requestTimeoutMs' | 'stopGraceMs'>
  private readonly onExit: () => void
  private disposal: Promise<void> | undefined
  private stderrChunks: Buffer[] = []
  private stderrBytes = 0
  initializeResult: Record<string, unknown> | undefined

  private constructor(
    child: SubprocessLike,
    connection: AcpProcess['connection'],
    config: Pick<AntigravityConfig, 'requestTimeoutMs' | 'stopGraceMs'>,
    onExit: () => void,
  ) {
    this.child = child
    this.connection = connection
    this.config = config
    this.onExit = onExit
    void child.done.then(
      () => {
        connection.close()
        this.onExit()
      },
      () => {
        connection.close()
        this.onExit()
      },
    )
  }

  get recentStderr(): string {
    return Buffer.concat(this.stderrChunks).toString('utf8').trim()
  }

  private captureStderr(stream: NodeJS.ReadableStream | null | undefined): void {
    if (!stream) return
    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      this.stderrChunks.push(buf)
      this.stderrBytes += buf.byteLength
      while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 1) {
        const dropped = this.stderrChunks.shift()!
        this.stderrBytes -= dropped.byteLength
      }
    })
  }

  static async start(options: AcpStartOptions): Promise<AcpProcess> {
    options.signal?.throwIfAborted()
    const executable = await options.runtime.resolveExecutable(options.config.binaryPath)
    // The subprocess service may not support cancellation while resolving PATH.
    // Do not launch a child if the owner cancelled (or timed out) in the meantime.
    options.signal?.throwIfAborted()
    const args = acpArguments(options.config, options.permission)
    const child = options.runtime.spawn({
      argv: [executable, ...args],
      cwd: options.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: options.config.stopGraceMs,
      ...(options.env ? { env: options.env } : {}),
    })
    if (!child.stdin || !child.stdout) {
      child.terminate()
      await child.waitForExit()
      throw new AntigravityError('ACP_STDIO_UNAVAILABLE', 'Antigravity did not expose ACP standard streams.')
    }

    let connection: AcpProcess['connection'] | undefined
    try {
      const app = client({ name: PLUGIN_ID })
        .onNotification(methods.client.session.update, ({ params }) => {
          options.onUpdate(params as unknown as Record<string, unknown>)
        })
        .onRequest(methods.client.session.requestPermission, ({ params }) =>
          options.onPermission(params as unknown as Record<string, unknown>) as never,
        )
        .onRequest(methods.client.elicitation.create, async ({ params }) => {
          if (options.onElicitation) {
            return (await options.onElicitation(params as unknown as AcpElicitationRequest)) as never
          }
          return { action: 'decline' } as never
        })

      connection = app.connect(
        ndJsonStream(
          Writable.toWeb(child.stdin as unknown as Writable),
          Readable.toWeb(child.stdout as unknown as Readable) as ReadableStream<Uint8Array>,
        ),
      ) as unknown as AcpProcess['connection']

      const proc = new AcpProcess(child, connection, options.config, options.onExit)
      proc.captureStderr(child.stderr)
      proc.initializeResult = (await proc.request(
        methods.agent.initialize,
        {
          protocolVersion: 1,
          clientInfo: { name: PLUGIN_ID, version: PACKAGE_VERSION },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {}, url: {} },
          },
        },
        options.config.requestTimeoutMs,
        options.signal,
      )) as Record<string, unknown>
      options.signal?.throwIfAborted()
      return proc
    } catch (error) {
      connection?.close()
      child.stdin.end()
      try {
        const exited = await child.waitForExit(AbortSignal.timeout(options.config.stopGraceMs)).catch(() => false)
        if (!exited) {
          child.terminate()
          await child.waitForExit()
        }
      } finally {
        child.stderr?.removeAllListeners?.()
      }
      throw error
    }
  }

  private async request<T = unknown>(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted()
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const rpcPromise = this.connection.agent.request(method, params) as Promise<T>
    // Attach silent catch so losing a race never triggers unhandledRejection.
    rpcPromise.catch(() => {})

    const interruption = new Promise<never>((_, reject) => {
      if (timeoutMs) {
        timer = setTimeout(
          () => reject(new AntigravityError('ACP_TIMEOUT', `Antigravity ACP request "${method}" timed out.`)),
          timeoutMs,
        )
      }
      if (signal) {
        onAbort = () => reject(new AntigravityError('ACP_CANCELLED', `Antigravity ACP request "${method}" was cancelled.`))
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      }
    })
    try {
      return await Promise.race([rpcPromise, interruption])
    } catch (error) {
      if (error instanceof Error && !(error instanceof RequestError) && error.message === 'ACP connection closed') {
        throw new AntigravityError('ACP_DISCONNECTED', 'Antigravity closed its ACP transport.', { cause: error })
      }
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }
  }

  get promptCapabilities(): { image: boolean; audio: boolean; embeddedContext: boolean } {
    const caps = (this.initializeResult?.agentCapabilities as Record<string, unknown> | undefined)
      ?.promptCapabilities as Record<string, unknown> | undefined
    return {
      image: caps?.image === true,
      audio: caps?.audio === true,
      embeddedContext: caps?.embeddedContext === true,
    }
  }

  get sessionCapabilities(): { fork: boolean; list: boolean; load: boolean; resume: boolean } {
    const agentCaps = this.initializeResult?.agentCapabilities as Record<string, unknown> | undefined
    const sessionCaps = agentCaps?.sessionCapabilities as Record<string, unknown> | undefined
    return {
      fork: sessionCaps?.fork !== undefined && sessionCaps?.fork !== false,
      list: sessionCaps?.list !== undefined && sessionCaps?.list !== false,
      load: agentCaps?.loadSession === true || (sessionCaps?.load !== undefined && sessionCaps?.load !== false),
      resume: sessionCaps?.resume !== undefined && sessionCaps?.resume !== false,
    }
  }

  newSession(
    cwd: string,
    mcpServers: readonly AcpMcpServerSpec[] = [],
    options?: AcpNewSessionOptions,
    signal?: AbortSignal,
  ): Promise<AcpSessionResponse> {
    const _meta = buildAntigravitySessionMeta(options)
    return this.request<AcpSessionResponse>(
      methods.agent.session.new,
      {
        cwd,
        mcpServers,
        ...(_meta ? { _meta } : {}),
      },
      this.config.requestTimeoutMs,
      signal,
    )
  }

  resumeSession(
    sessionId: string,
    cwd: string,
    mcpServers: readonly AcpMcpServerSpec[] = [],
    options?: AcpNewSessionOptions,
    signal?: AbortSignal,
  ): Promise<AcpResumeResponse> {
    const _meta = buildAntigravitySessionMeta(options)
    return this.request<AcpResumeResponse>(
      methods.agent.session.resume,
      {
        sessionId,
        cwd,
        mcpServers,
        ...(_meta ? { _meta } : {}),
      },
      this.config.requestTimeoutMs,
      signal,
    )
  }

  loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: readonly AcpMcpServerSpec[] = [],
  ): Promise<AcpSessionResponse> {
    return this.request<AcpSessionResponse>(
      methods.agent.session.load,
      { sessionId, cwd, mcpServers },
      this.config.requestTimeoutMs,
    )
  }

  listSessions(cwd?: string, cursor?: string): Promise<AcpListSessionsResponse> {
    return this.request<AcpListSessionsResponse>(
      methods.agent.session.list,
      {
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
      },
      this.config.requestTimeoutMs,
    )
  }

  forkSession(
    sessionId: string,
    cwd: string,
    mcpServers: readonly AcpMcpServerSpec[] = [],
  ): Promise<AcpSessionResponse> {
    const forkMethod = (methods.agent.session as Record<string, string>).fork ?? 'session/fork'
    return this.request<AcpSessionResponse>(
      forkMethod,
      { sessionId, cwd, mcpServers },
      this.config.requestTimeoutMs,
    )
  }

  setConfigOption(sessionId: string, configId: string, value: string, signal?: AbortSignal): Promise<{ configOptions?: AcpConfigOption[] }> {
    return this.request<{ configOptions?: AcpConfigOption[] }>(
      methods.agent.session.setConfigOption,
      { sessionId, configId, value },
      this.config.requestTimeoutMs,
      signal,
    )
  }

  setMode(sessionId: string, modeId: AcpMode): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      methods.agent.session.setMode,
      { sessionId, modeId },
      this.config.requestTimeoutMs,
    )
  }

  prompt(
    sessionId: string,
    input: string | readonly AcpPromptBlock[],
    signal?: AbortSignal,
  ): Promise<AcpPromptResponse> {
    const prompt = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    return this.request<AcpPromptResponse>(
      methods.agent.session.prompt,
      { sessionId, prompt },
      undefined,
      signal,
    )
  }

  async cancel(sessionId: string): Promise<void> {
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId })
  }

  async dispose(): Promise<void> {
    this.disposal ??= (async () => {
      this.connection.close()
      this.child.stdin?.end()
      let exited = false
      try {
        exited = await this.child.waitForExit(AbortSignal.timeout(this.config.stopGraceMs))
      } catch {
        exited = false
      } finally {
        if (!exited) {
          this.child.terminate()
          await this.child.waitForExit()
        }
        this.child.stderr?.removeAllListeners?.()
      }
    })()
    return this.disposal
  }
}
