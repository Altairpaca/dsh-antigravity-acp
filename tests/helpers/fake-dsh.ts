import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { SubprocessLike, SubprocessRuntimeLike } from '../../src/host/acp-process.ts'

export const MOCK_ACP_SERVER_PATH = fileURLToPath(new URL('../mock-acp-server.ts', import.meta.url))

/**
 * Local subprocess runtime that spawns `node tests/mock-acp-server.ts` whenever
 * `binaryPath` is `'mock-agy'` (or any path ending with `mock-acp-server.ts`).
 */
export function createMockSubprocessRuntime(extraEnv: Record<string, string> = {}): SubprocessRuntimeLike & {
  spawnCount: number
  lastArgv: string[]
} {
  const runtime = {
    spawnCount: 0,
    lastArgv: [] as string[],
    async resolveExecutable(binaryPath: string): Promise<string> {
      if (binaryPath === 'mock-agy' || binaryPath === 'agy') return process.execPath
      return binaryPath
    },
    spawn(spec: {
      argv: string[]
      cwd: string
      stdio: { stdin: 'pipe'; stdout: 'pipe'; stderr: 'pipe' }
      graceMs?: number
      env?: Record<string, string>
    }): SubprocessLike {
      runtime.spawnCount += 1
      runtime.lastArgv = [...spec.argv]
      const [, ...restArgs] = spec.argv
      const child = spawn(process.execPath, [MOCK_ACP_SERVER_PATH, ...restArgs], {
        cwd: spec.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...extraEnv, ...spec.env },
      })
      let exited = false
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolve => {
        child.once('exit', (exitCode, signal) => {
          exited = true
          resolve({ exitCode, signal })
        })
      })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate() {
          if (!exited) child.kill('SIGTERM')
        },
        async waitForExit(signal?: AbortSignal): Promise<boolean> {
          if (exited) return true
          if (!signal) {
            await done
            return true
          }
          return new Promise<boolean>(resolve => {
            const onAbort = () => resolve(false)
            signal.addEventListener('abort', onAbort, { once: true })
            void done.then(() => {
              signal.removeEventListener('abort', onAbort)
              resolve(true)
            })
          })
        },
      }
    },
  }
  return runtime
}

export interface FakeSessionEvent {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly data: unknown
  readonly ignorable?: true
  readonly surfaceOp?: unknown
}

export class FakeSession {
  readonly id: string
  readonly events: FakeSessionEvent[] = []
  private nextSeq = 1

  constructor(id: string) {
    this.id = id
  }

  get seq(): number {
    return this.nextSeq - 1
  }

  append(type: string, data: unknown, opts?: { surfaceOp?: unknown; ignorable?: true }): FakeSessionEvent {
    const event: FakeSessionEvent = {
      seq: this.nextSeq++,
      time: Date.now(),
      type,
      data,
      ...(opts?.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}),
      ...(opts?.ignorable || type.startsWith('plugin:') ? { ignorable: true as const } : {}),
    }
    this.events.push(event)
    return event
  }

  snapshotEvents(): readonly FakeSessionEvent[] {
    return [...this.events]
  }
}

export class FakeEmitter {
  private listeners = new Map<string, Set<(...args: any[]) => any>>()

  on(event: string, listener: (...args: any[]) => any): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
    }
  }

  emit(event: string, ...args: any[]): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const fn of [...set]) {
      fn(...args)
    }
  }

  effect(fn: () => (() => void) | void): () => void {
    const cleanup = fn()
    return () => {
      cleanup?.()
    }
  }
}

export class FakeInbox {
  nextTurn: any[] = []
  nextStep: any[] = []
  private readonly agent: FakeAgent

  constructor(agent: FakeAgent) {
    this.agent = agent
  }

  append(target: 'next-turn' | 'next-step', message: any): void {
    if (target === 'next-turn') this.nextTurn.push(message)
    else this.nextStep.push(message)
    this.agent.ctx.emit('agent/inbox/inserted', { agent: this.agent, message })
  }

  remove(messageId: string): boolean {
    for (const list of [this.nextStep, this.nextTurn]) {
      const idx = list.findIndex(m => m.id === messageId)
      if (idx !== -1) {
        list.splice(idx, 1)
        return true
      }
    }
    return false
  }
}

export class FakeAgent {
  readonly id: string
  readonly session: FakeSession
  readonly ctx = new FakeEmitter()
  readonly inbox: FakeInbox
  readonly model: {
    current: () => { provider: string; model: string; reasoningEffort?: string }
    select: (sel: { provider: string; model: string; reasoningEffort?: string }) => void
  }
  status: 'idle' | 'running' = 'idle'
  private selection: { provider: string; model: string; reasoningEffort?: string }

  constructor(id: string, selection = { provider: 'antigravity', model: 'gemini-3-pro' }) {
    this.id = id
    this.session = new FakeSession(id)
    this.inbox = new FakeInbox(this)
    this.selection = { ...selection }
    this.model = {
      current: () => ({ ...this.selection }),
      select: sel => {
        this.selection = { ...sel }
        this.ctx.emit('session/event', { type: 'model/selection', data: sel })
      },
    }
  }

  steer(message: any): void {
    this.inbox.append('next-step', message)
  }
}

/** Minimal structural face of DSH's optional `ctx.permissionPresets` service. */
export interface FakePermissionPresets {
  current(session: unknown): string
  resolve(name: string): { sandbox: string; approval: string }
}

/** Minimal structural face of DSH's `ctx.llm` directory used by `GET /models`. */
export interface FakeLlm {
  listProviders?(): Array<{ id: string; name: string }>
  listModels?(provider: string): Promise<Array<{ id: string; name?: string }>>
}

export interface FakeToolsRegistry {
  definitions(): any[]
  register(definition: any): () => void
  get(name: string): any
}

export function createFakeContext(options: {
  cwd?: string
  runtime?: SubprocessRuntimeLike
  webServerHost?: string
  approvalOutcome?: 'allowed-once' | 'rejected' | 'unavailable'
  /** Either DSH's real answer batch (`[{id, selected[], custom?}]`) or a legacy `{id: value}` record. */
  userQuestionAnswer?: unknown
  /** Installed as `ctx.permissionPresets` (DSH permission-sync tests). */
  permissionPresets?: FakePermissionPresets
  /** Installed as `ctx.llm` (settings `GET /models` tests). */
  llm?: FakeLlm
  /** Installs a minimal `ctx.tools` registry backed by the returned `get('tools')` value. */
  tools?: boolean
} = {}) {
  const cwdMap = new Map<string, string>()
  const defaultCwd = options.cwd ?? process.cwd()
  const agentsMap = new Map<string, FakeAgent>()
  const emitter = new FakeEmitter()
  const runtime = options.runtime ?? createMockSubprocessRuntime()
  const registeredCommands = new Map<string, any>()
  const registeredSubagentProviders = new Map<string, any>()
  const services = new Map<string, unknown>()

  const approval = {
    requests: [] as any[],
    async request(req: any) {
      approval.requests.push(req)
      return options.approvalOutcome ?? 'allowed-once'
    },
  }

  const userQuestions = {
    requests: [] as any[],
    async ask(req: any) {
      userQuestions.requests.push(req)
      return {
        // Mirror DSH's real `AskUserQuestionAnswer`: an ordered batch, one item per question.
        answers: options.userQuestionAnswer ?? [
          { id: 'env', selected: ['staging'] },
          { id: 'confirm', selected: ['true'] },
        ],
      }
    },
  }

  const commands = {
    register(def: any) {
      registeredCommands.set(def.name, def)
      return () => {
        registeredCommands.delete(def.name)
      }
    },
    find(_agent: any, name: string) {
      return registeredCommands.get(name)
    },
    list() {
      return [...registeredCommands.values()]
    },
  }

  const subagents = {
    registerProvider(provider: any) {
      registeredSubagentProviders.set(provider.name, provider)
      return () => {
        registeredSubagentProviders.delete(provider.name)
      }
    },
    providers: registeredSubagentProviders,
    activations: [] as any[],
    disposeCount: 0,
    /** Replace the canned result handed to the caller of `startActivation`. */
    resultOverride: undefined as
      | { output?: any[]; stopReason?: string; diagnostic?: string }
      | undefined,
    async startActivation(spec: any) {
      subagents.activations.push(spec)
      const index = subagents.activations.length
      const childId = `sub_run_${index}`
      const result = subagents.resultOverride ?? {
        output: [{ type: 'text', text: `Subagent result for ${spec.role ?? 'default'}: ${JSON.stringify(spec.prompt)}` }],
        stopReason: 'completed',
      }
      return {
        // @deepseek-ai/dsh-subagent@0.2.2-rc.5 publishes `{ childId, name, result, dispose }`
        // (no `id`). Stay faithful to that receipt shape so host contract
        // mismatches surface here instead of in production.
        childId,
        name: `agent-${index}`,
        result: Promise.resolve(result),
        dispose: async () => {
          subagents.disposeCount += 1
        },
      }
    },
    async sendMessage(_sender: any, targetId: string, content: any) {
      return {
        targetId,
        output: [{ type: 'text', text: `Reply from ${targetId}: ${JSON.stringify(content)}` }],
        stopReason: 'completed',
      }
    },
    async listDescendants() {
      return []
    },
  }

  const registeredTools = new Map<string, any>()
  const tools: FakeToolsRegistry = {
    definitions() {
      return [...registeredTools.values()]
    },
    register(definition: any) {
      registeredTools.set(definition.name, definition)
      return () => {
        registeredTools.delete(definition.name)
      }
    },
    get(name: string) {
      return registeredTools.get(name)
    },
  }

  const webServer = options.webServerHost ? { host: options.webServerHost } : undefined
  if (webServer) services.set('webServer', webServer)
  services.set('approval', approval)
  services.set('userQuestions', userQuestions)
  services.set('commands', commands)
  services.set('subagents', subagents)
  if (options.permissionPresets) services.set('permissionPresets', options.permissionPresets)
  if (options.llm) services.set('llm', options.llm)
  if (options.tools) services.set('tools', tools)

  const ctx = {
    subprocess: runtime,
    workingDirectory: {
      get(session: { id: string }) {
        return cwdMap.get(session.id) ?? defaultCwd
      },
      set(sessionId: string, dir: string) {
        cwdMap.set(sessionId, dir)
      },
    },
    agents: {
      get(id: string) {
        return agentsMap.get(id)
      },
      register(agent: FakeAgent) {
        agentsMap.set(agent.id, agent)
        emitter.emit('agent/created', { agent, source: 'fresh' })
      },
      list() {
        return [...agentsMap.values()]
      },
    },
    approval,
    userQuestions,
    commands,
    subagents,
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    get(name: string) {
      return services.get(name)
    },
    setService(name: string, value: unknown) {
      services.set(name, value)
    },
    on: emitter.on.bind(emitter),
    emit: emitter.emit.bind(emitter),
    effect: emitter.effect.bind(emitter),
  }

  return ctx
}
