import { PROVIDER_ID } from '../shared/constants.ts'
import { createLlmError } from './errors.ts'

export type ModelFamily = 'antigravity' | 'dsh'

export function isAntigravityProvider(provider: string | undefined): boolean {
  return provider === PROVIDER_ID || provider === 'antigravity-native'
}

export function familyOf(provider: string | undefined): ModelFamily {
  return isAntigravityProvider(provider) ? 'antigravity' : 'dsh'
}

export interface GuardAgentLike {
  readonly id: string
  readonly model: {
    current(): { provider?: string; model?: string; reasoningEffort?: string } | undefined
    select?(selection: { provider: string; model: string; reasoningEffort?: string }): void
  }
  readonly ctx: {
    effect(fn: () => (() => void) | void): () => void
    on(event: string, listener: (...args: any[]) => any): () => void
  }
}

export interface GuardContextLike {
  on(event: string, listener: (...args: any[]) => any): () => void
  agentDefaultModel?: {
    saveSelection?(selection: { provider: string; model: string; reasoningEffort?: string }): Promise<void> | void
  }
}

/**
 * Locks a DSH Session to either the Antigravity ACP family or standard DSH LLM
 * providers once the first turn begins, preventing accidental mid-session mixing.
 */
export function installModelFamilyGuard(ctx: GuardContextLike): () => void {
  const lockedFamily = new Map<string, ModelFamily>()
  const lastValid = new Map<string, { provider: string; model: string; reasoningEffort?: string }>()

  const off = ctx.on('agent/created', ({ agent }: { agent: GuardAgentLike }) => {
    const initial = agent.model.current()
    if (initial?.provider && initial.model) {
      lastValid.set(agent.id, {
        provider: initial.provider,
        model: initial.model,
        ...(initial.reasoningEffort ? { reasoningEffort: initial.reasoningEffort } : {}),
      })
    }

    agent.ctx.effect(() => {
      // DSH 0.3.0 dispatches `session/event` as (session, event).
      const offEvent = agent.ctx.on('session/event', (_session: unknown, event: { type: string; data?: any }) => {
        if (event.type === 'model/selection' && event.data?.provider && event.data?.model) {
          const locked = lockedFamily.get(agent.id)
          const nextFamily = familyOf(event.data.provider)
          if (locked && locked !== nextFamily) {
            const restore = lastValid.get(agent.id)
            if (restore) {
              agent.model.select?.(restore)
              void ctx.agentDefaultModel?.saveSelection?.(restore)
            }
            return
          }
          lastValid.set(agent.id, {
            provider: event.data.provider,
            model: event.data.model,
            ...(event.data.reasoningEffort ? { reasoningEffort: event.data.reasoningEffort } : {}),
          })
        }
      })

      const offPreStep = agent.ctx.on(
        'agent/pre-step',
        async (payload: { modelSelection?: { provider?: string; model?: string } }, next?: () => Promise<unknown>) => {
          const provider = payload.modelSelection?.provider ?? agent.model.current()?.provider
          if (provider) {
            const currentFamily = familyOf(provider)
            const locked = lockedFamily.get(agent.id)
            if (!locked) {
              lockedFamily.set(agent.id, currentFamily)
            } else if (locked !== currentFamily) {
              throw createLlmError(
                `This Session is locked to the "${locked}" model family and cannot switch to "${currentFamily}". Start a new Session instead.`,
                'ACP_MODEL_FAMILY_LOCKED',
              )
            }
          }
          return next ? await next() : { kind: 'proceed' }
        },
      )

      const offDisposed = agent.ctx.on('agent/disposed', () => {
        lockedFamily.delete(agent.id)
        lastValid.delete(agent.id)
      })

      return () => {
        offEvent()
        offPreStep()
        offDisposed()
      }
    })
  })

  return () => {
    off()
    lockedFamily.clear()
    lastValid.clear()
  }
}
