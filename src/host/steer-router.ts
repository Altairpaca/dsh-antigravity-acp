import type { BindingStoreLike } from './binding-store.ts'
import {
  agentMessagePrompt,
  buildPromptBlocks,
  hasActiveImages,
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
    append(type: 'user/message', data: DshMessageLike, opts: { surfaceOp: 'append' }): unknown
  }
  readonly inbox: {
    readonly nextStep: readonly DshMessageLike[]
    remove(messageId: string): boolean
  }
  readonly ctx: {
    effect(fn: () => (() => void) | void): () => void
    on(event: string, listener: (...args: any[]) => any): () => void
  }
}

type SteerSession = Pick<NativeAcpSession, 'promptCapabilities' | 'steerTurnToken' | 'steer'>

export interface SteerRouterDeps {
  readonly ctx: {
    on(event: string, listener: (...args: any[]) => any): () => void
    get?(service: string): unknown
    agents?: { list?(): readonly SteerAgentLike[] }
    logger?: { warn?(msg: string): void }
  }
  readonly getActiveSession: (sessionId: string) => SteerSession | undefined
  readonly recordForwardedMessage: (sessionId: string, messageKey: string, signature: string) => void
  readonly store: BindingStoreLike
  /** Whether the adapter accepts DSH agent messages in addition to human messages. */
  readonly forwardAgentMessages?: boolean | (() => boolean)
}

/**
 * Attempt direct handoff of a next-step input to the ACP turn already running.
 * DSH retains its original, durable queue entry until the handoff is attempted:
 * an idle/boundary turn, failed preparation or explicit local refusal therefore
 * needs no requeue. After attempting the ACP request, never replay it based on
 * its eventual result: AGY may already have acted even if the transport fails.
 */
export function installSteerRouter(deps: SteerRouterDeps): () => void {
  const attached = new Map<string, () => void>()
  const forwardAgentMessages = () => typeof deps.forwardAgentMessages === 'function'
    ? deps.forwardAgentMessages()
    : deps.forwardAgentMessages === true
  const warn = (message: string) => deps.ctx.logger?.warn?.(`antigravity steer-router: ${message}`)

  const persistForwarded = (sessionId: string, messageKey: string, signature: string) => {
    void deps.store.update(sessionId, binding => {
      if (!binding || binding.forwardedMessageIds.includes(messageKey)) return undefined
      return {
        ...binding,
        forwardedMessageIds: [...binding.forwardedMessageIds, messageKey],
        lastUserSignature: signature,
      }
    }).catch(error => warn(`could not persist a dispatched steer for ${sessionId}: ${String(error)}`))
  }

  const attachAgent = (agent: SteerAgentLike) => {
    if (attached.has(agent.id)) return
    const disposeEffect = agent.ctx.effect(() => {
      const lifetime = new AbortController()
      const offInserted = agent.ctx.on(
        'agent/inbox/inserted',
        (payload: { agent: SteerAgentLike; message: DshMessageLike }) => {
          if (lifetime.signal.aborted || payload.agent.id !== agent.id) return
          const { message } = payload
          const id = message.id
          if (typeof id !== 'string' || !id.trim() || !isForwardableMessage(message, forwardAgentMessages())) return

          // The rc.5 event does not say which list was changed. Only intercept
          // next-step messages, never an explicitly queued next-turn follow-up.
          const pending = agent.inbox.nextStep.find(item => item.id === id)
          const session = deps.getActiveSession(agent.id)
          const turn = session?.steerTurnToken
          if (!pending || !session || !turn) return

          const forward = async () => {
            const prompt = agentMessagePrompt(pending)
            if (hasActiveImages([prompt]) && !session.promptCapabilities.image) return
            const attachments = deps.ctx.get?.('attachments') as AttachmentsServiceLike | undefined
            const blocks = await buildPromptBlocks([prompt], {
              attachments,
              supportsEmbeddedContext: session.promptCapabilities.embeddedContext,
              signal: lifetime.signal,
            })
            if (lifetime.signal.aborted || !blocks.length || deps.getActiveSession(agent.id) !== session || session.steerTurnToken !== turn) return
            // Leave later messages to DSH if an earlier forwardable input is
            // still queued. The identity check also catches claim/cancel/edit.
            const forwardAgent = forwardAgentMessages()
            const first = agent.inbox.nextStep.find(item => isForwardableMessage(item, forwardAgent))
            if (first !== pending) return

            const messageKey = messageStableId(pending, 0)
            const signature = messageSignature(pending)
            // No await between the final queue check, ACP dispatch and commit.
            // Only a definitive local refusal (`false`) leaves input pending.
            try {
              if (!session.steer(blocks, turn)) return
            } catch (error) {
              // No safe way to infer non-delivery from an unexpected throw at
              // the dispatch boundary. Fail closed rather than risking replay.
              warn(`steer delivery is uncertain for ${agent.id}; will not replay: ${String(error)}`)
            }

            deps.recordForwardedMessage(agent.id, messageKey, signature)
            persistForwarded(agent.id, messageKey, signature)
            if (agent.inbox.remove(id)) {
              agent.session.append('user/message', pending, { surfaceOp: 'append' })
            } else {
              warn(`dispatched steer for ${agent.id} was no longer pending; duplicate dispatch is disabled`)
            }
          }
          void forward().catch(error => {
            if (!lifetime.signal.aborted) warn(`could not prepare or commit a steer for ${agent.id}: ${String(error)}`)
          })
        },
      )

      return () => {
        offInserted()
        lifetime.abort()
        attached.delete(agent.id)
      }
    })
    attached.set(agent.id, disposeEffect)
  }

  for (const existing of deps.ctx.agents?.list?.() ?? []) attachAgent(existing)
  const offCreated = deps.ctx.on('agent/created', ({ agent }: { agent: SteerAgentLike }) => attachAgent(agent))

  return () => {
    offCreated()
    for (const detach of attached.values()) detach()
    attached.clear()
  }
}
