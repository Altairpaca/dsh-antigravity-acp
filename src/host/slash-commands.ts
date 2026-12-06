import { ACP_MODES, type AcpMode } from '../shared/constants.ts'
import type { AcpAvailableCommand } from '../shared/types.ts'
import type { NativeAcpSession } from './native-session.ts'

/**
 * DSH built-in command names that must NEVER be shadowed directly.
 * Native agy equivalents remain reachable through `/agy-<name>` (e.g. `/agy-compact`, `/agy-plan`).
 */
export const RESERVED_DSH_COMMANDS = new Set<string>([
  'help',
  'clear',
  'compact',
  'plan',
  'status',
  'model',
  'new',
  'exit',
  'quit',
  'context',
  'memory',
  'review',
  'skills',
  'tools',
  'settings',
  'sessions',
  'fork',
])

export interface CommandRuntimeLike {
  register(def: {
    name: string
    description: string
    input?: { hint: string }
    handler: (invocation: {
      agent: { id: string }
      rawInput: string
      signal?: AbortSignal
    }) => Promise<{ kind: 'success'; text?: string } | { kind: 'error'; text: string }>
  }): () => void
  find?(agent: unknown, name: string): unknown
}

export interface SlashCommandBridgeDeps {
  readonly commands?: CommandRuntimeLike
  readonly getSession: (sessionId: string) => NativeAcpSession | undefined
  readonly setMode: (sessionId: string, mode: AcpMode) => Promise<void>
  readonly listAcpSessions: (sessionId: string) => Promise<readonly { sessionId: string; title?: string; cwd?: string }[]>
  readonly forkAcpSession: (sessionId: string) => Promise<{ agySessionId: string }>
}

/**
 * Bridges ACP `available_commands_update` commands + ACP control commands into
 * DSH `ctx.commands` without colliding with DSH built-in slash commands.
 */
export class SlashCommandBridge {
  private readonly deps: SlashCommandBridgeDeps
  private readonly disposers = new Map<string, () => void>()
  private readonly registeredNames = new Set<string>()
  private controlDisposers: Array<() => void> = []

  constructor(deps: SlashCommandBridgeDeps) {
    this.deps = deps
    this.registerControlCommands()
  }

  get registeredCommandNames(): readonly string[] {
    return [...this.registeredNames]
  }

  private registerControlCommands(): void {
    const commands = this.deps.commands
    if (!commands) return

    this.controlDisposers.push(
      commands.register({
        name: 'agy-mode',
        description: 'Switch Antigravity ACP mode (default | accept-edits | plan)',
        input: { hint: '<default|accept-edits|plan>' },
        handler: async ({ agent, rawInput }) => {
          const target = rawInput.trim() as AcpMode
          if (!ACP_MODES.includes(target)) {
            return { kind: 'error', text: `Unsupported mode "${rawInput}". Choose one of: ${ACP_MODES.join(', ')}.` }
          }
          await this.deps.setMode(agent.id, target)
          return { kind: 'success', text: `Antigravity mode switched to "${target}".` }
        },
      }),
    )
    this.registeredNames.add('agy-mode')

    this.controlDisposers.push(
      commands.register({
        name: 'agy-sessions',
        description: 'List Antigravity ACP sessions in the current workspace',
        handler: async ({ agent }) => {
          const list = await this.deps.listAcpSessions(agent.id)
          if (!list.length) return { kind: 'success', text: 'No Antigravity ACP sessions found.' }
          const lines = list.map(s => `- ${s.sessionId}${s.title ? ` — ${s.title}` : ''}`)
          return { kind: 'success', text: lines.join('\n') }
        },
      }),
    )
    this.registeredNames.add('agy-sessions')

    this.controlDisposers.push(
      commands.register({
        name: 'agy-fork',
        description: 'Fork the active Antigravity ACP session into a new branch',
        handler: async ({ agent }) => {
          const forked = await this.deps.forkAcpSession(agent.id)
          return { kind: 'success', text: `Forked Antigravity session: ${forked.agySessionId}` }
        },
      }),
    )
    this.registeredNames.add('agy-fork')
  }

  /**
   * Synchronize native ACP slash commands received from `available_commands_update`.
   * - Always registers safe namespaced `/agy-<name>`.
   * - Registers bare `/<name>` ONLY when it does not collide with reserved DSH commands
   *   or already-registered DSH commands.
   */
  syncAvailableCommands(available: readonly AcpAvailableCommand[]): void {
    const commands = this.deps.commands
    if (!commands) return

    for (const cmd of available) {
      const normalized = cmd.name.toLowerCase().replace(/[^a-z0-9_-]/g, '')
      if (!normalized || !/^[a-z]/.test(normalized)) continue

      const namesToRegister: string[] = [`agy-${normalized}`]
      const collides =
        RESERVED_DSH_COMMANDS.has(normalized)
        || (commands.find?.(undefined, normalized) !== undefined && !this.disposers.has(normalized))
      if (!collides) {
        namesToRegister.push(normalized)
      }

      for (const regName of namesToRegister) {
        if (this.disposers.has(regName)) continue
        const dispose = commands.register({
          name: regName,
          description: cmd.description
            ? `[Antigravity /${normalized}] ${cmd.description}`
            : `Run native Antigravity command /${normalized}`,
          ...(cmd.inputHint ? { input: { hint: cmd.inputHint } } : {}),
          handler: async ({ agent, rawInput, signal }) => {
            const session = this.deps.getSession(agent.id)
            if (!session) {
              return {
                kind: 'error',
                text: `No active Antigravity session is bound to this chat. Send a message first or switch to an Antigravity model.`,
              }
            }
            const promptLine = rawInput.trim() ? `/${normalized} ${rawInput.trim()}` : `/${normalized}`
            const textParts: string[] = []
            for await (const chunk of session.prompt(promptLine, signal)) {
              if (chunk.type === 'text-delta') textParts.push(chunk.text)
              if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
                return { kind: 'error', text: chunk.reason.failure.message }
              }
            }
            return {
              kind: 'success',
              text: textParts.join('').trim() || `✓ /${normalized} completed.`,
            }
          },
        })
        this.disposers.set(regName, dispose)
        this.registeredNames.add(regName)
      }
    }
  }

  dispose(): void {
    for (const d of this.disposers.values()) d()
    this.disposers.clear()
    for (const d of this.controlDisposers) d()
    this.controlDisposers = []
    this.registeredNames.clear()
  }
}
