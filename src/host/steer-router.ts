import type { BindingStoreLike } from './binding-store.ts'
import {
  agentMessagePrompt,
  buildPromptBlocks,
  isForwardableMessage,
  messageSignature,
  messageStableId,
  type AttachmentsServiceLike,
  type DshMessageLike,
} from './model-utils.ts'
import type { NativeAcpSession } from './native-session.ts'

export interface SteerAgentLike {
  readonly id: string
  readonly session: {
    append(type: string, data: unknown, opts?: Record<string, unknown>): unknown
    deriveMessages?(): readonly DshMessageLike[]
  }
  readonly inbox: {
    remove(messageId: string): boolean
  }
  readonly ctx: {
    effect(fn: () => (() => void) | void): () => void
    on(event: string, listener: (...args: any[]) => any): () => void
  }
}

export interface SteerRouterDeps {
  readonly ctx: {
    on(event: string, listener: (...args: any[]) => any): () => void
    get?(service: string): unknown
    agents?: { list?(): readonly SteerAgentLike[] }
    logger?: { warn?(msg: string): void }
  }
  readonly getActiveSession: (sessionId: string) => NativeAcpSession | undefined
  readonly recordForwardedMessage: (sessionId: string, messageKey: string, signature: string) => void
  readonly store: BindingStoreLike
  /** Forward DSH agent/team messages as plain user prompts (opt-in profile setting). */
  readonly forwardAgentMessages?: boolean | (() => boolean)
}

/**
 * Lossless Mid-Turn Steer Router:
 * Listens to `agent/inbox/inserted` on every agent's scoped context (both
 * existing agents and newly created ones). When a human steer message arrives
 * while a `NativeAcpSession` has an in-flight prompt:
 * 1. Immediately removes the message from `agent.inbox` (preventing duplicate step).
 * 2. Appends `user/message` to `agent.session` with `{ surfaceOp: 'append' }`.
 * 3. Synchronously records the forwarded `messageId` watermark (memory + BindingStore).
 * 4. Dispatches a concurrent `session/prompt` (Prompt B) directly onto the live
 *    `NativeAcpSession`, merging seamlessly into the active DSH `stream()`.
 */
export function installSteerRouter(deps: SteerRouterDeps): () => void {
  const attached = new Set<string>()
  const disposers: Array<() => void> = []

  const attachAgent = (agent: SteerAgentLike) => {
    if (attached.has(agent.id)) return
    attached.add(agent.id)
    const disposeEffect = agent.ctx.effect(() => {
      const offInserted = agent.ctx.on(
        'agent/inbox/inserted',
        (payload: { agent?: SteerAgentLike; message?: DshMessageLike }) => {
          const targetAgent = payload?.agent ?? agent
          const message = payload?.message
          const forwardAgent = typeof deps.forwardAgentMessages === 'function'
            ? deps.forwardAgentMessages()
            : deps.forwardAgentMessages === true
          if (!message || !isForwardableMessage(message, forwardAgent)) return

          const activeSession = deps.getActiveSession(targetAgent.id)
          if (!activeSession || !activeSession.isPromptActive) return

          // 1) Bypass-consume from inbox so DSH agent-loop does not schedule a duplicate step
          if (typeof message.id === 'string' && message.id.length > 0) {
            const removed = targetAgent.inbox.remove(message.id)
            if (!removed) return
          }

          // 2) Persist user/message to the DSH session surface immediately
          targetAgent.session.append('user/message', message, { surfaceOp: 'append' })

          // 3) Compute & synchronously advance the forwarded messageId watermark
          const existingCount = targetAgent.session.deriveMessages?.().filter(m => isForwardableMessage(m, forwardAgent)).length ?? 0
          const messageKey = messageStableId(message, Math.max(0, existingCount - 1))
          const signature = messageSignature(message)
          deps.recordForwardedMessage(targetAgent.id, messageKey, signature)

          void deps.store.get(targetAgent.id).then(binding => {
            if (!binding) return
            if (binding.forwardedMessageIds.includes(messageKey)) return
            return deps.store.patch(targetAgent.id, {
              forwardedMessageIds: [...binding.forwardedMessageIds, messageKey],
              lastUserSignature: signature,
            })
          }).catch(() => {})

          // 4) Build ACP blocks and dispatch concurrent session/prompt (Prompt B)
          const attachments = deps.ctx.get?.('attachments') as AttachmentsServiceLike | undefined
          void buildPromptBlocks([agentMessagePrompt(message)], {
            attachments,
            supportsEmbeddedContext: activeSession.promptCapabilities.embeddedContext,
          })
            .then(blocks => {
              if (!blocks.length) return
              const accepted = activeSession.steer(blocks)
              if (!accepted) {
                deps.ctx.logger?.warn?.(
                  `antigravity steer-router: active session ${targetAgent.id} settled before steer dispatch.`,
                )
              }
            })
            .catch(error => {
              deps.ctx.logger?.warn?.(
                `antigravity steer-router: failed to build steer prompt blocks: ${String(error)}`,
              )
            })
        },
      )

      return () => {
        offInserted()
        attached.delete(agent.id)
      }
    })
    disposers.push(disposeEffect)
  }

  for (const existing of deps.ctx.agents?.list?.() ?? []) {
    attachAgent(existing)
  }
  const offCreated = deps.ctx.on('agent/created', ({ agent }: { agent: SteerAgentLike }) => attachAgent(agent))

  return () => {
    offCreated()
    for (const d of disposers) d()
    attached.clear()
  }
}
