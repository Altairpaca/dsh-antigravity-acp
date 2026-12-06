import { LOCALE_NS, PLUGIN_NAME, PLUGIN_RECORD_TYPES } from '../shared/constants.ts'
import type {
  AntigravityCommandRecord,
  AntigravityPlanRecord,
  AntigravitySubagentRecord,
  AntigravityToolCallRecord,
} from '../shared/types.ts'
import { PreSessionPanel } from './pre-session-panel.tsx'
import { SettingsSection, type ConfigForms, type Sessions } from './settings.tsx'
import { installStyles } from './styles.ts'
import { dictionaries, type Translate } from './ui-copy.ts'
import {
  CommandCard,
  FailedReasoningCard,
  PlanCard,
  SubagentCard,
  ToolCallCard,
} from './timeline-cards.tsx'

export const name = PLUGIN_NAME
export const inject = ['slots', 'locale'] as const

interface ClientContextLike {
  locale?: {
    register(ns: string, dicts: Record<string, Record<string, string>>): () => void
    bind(ns: string): Translate
  }
  slots?: {
    register(options: Record<string, unknown>, Component: unknown): () => void
    inject?(key: string, fn: () => () => void): () => void
  }
  uiConversation?: {
    events: {
      register(def: Record<string, unknown>): () => void
    }
  }
  get?(service: 'configForms'): ConfigForms | undefined
  get?(service: 'sessions'): Sessions | undefined
  inject?(services: string[], fn: (subCtx: ClientContextLike) => void): void
  effect?(fn: () => () => void): void
}

// Use a new namespace so a hot reload from the old build can replace it even
// though the old build did not release its dictionary.
const uiLocale = `${LOCALE_NS}.ui`

export function apply(ctx: ClientContextLike): void {
  const effect = (fn: () => () => void) => {
    if (ctx.effect) ctx.effect(fn)
    else fn()
  }
  effect(installStyles)
  if (ctx.locale) effect(() => ctx.locale!.register(uiLocale, dictionaries))

  const registerSlot = (name: string, options: Record<string, unknown>, component: unknown) => {
    if (!ctx.slots) return
    const slots = ctx.slots
    const register = () => slots.register({ name, locale: uiLocale, ...options }, component)
    if (slots.inject) slots.inject(name, register)
    else effect(register)
  }

  const registerChatSlots = () => {
    registerSlot('conversation.chat.node',
      { key: 'antigravity/tool-call' }, ToolCallCard)
    registerSlot('conversation.chat.node', { key: 'antigravity/plan' }, PlanCard)
    registerSlot('conversation.chat.node', { key: 'antigravity/subagent' }, SubagentCard)
    registerSlot('conversation.chat.node', { key: 'antigravity/command' }, CommandCard)
    registerSlot('conversation.chat.node', { key: 'antigravity/failed-reasoning' }, FailedReasoningCard)
  }

  registerSlot('settings.section', {
    id: 'antigravity', order: 60, label: () => ctx.locale?.bind(uiLocale)('title') ?? dictionaries.en.title,
    inject: () => ({ configForms: ctx.get?.('configForms'), sessions: ctx.get?.('sessions') }),
  }, SettingsSection)

  const registerConversationEvents = (target: ClientContextLike) => {
    const events = target.uiConversation?.events
    if (!events) return

    events.register({
      kind: 'antigravity/tool-call',
      target: 'chat',
      match: (event: { type: string; data?: AntigravityToolCallRecord }) => {
        if (event.type !== PLUGIN_RECORD_TYPES.toolCall || !event.data?.toolCallId) return null
        return { id: `agy-tool:${event.data.toolCallId}`, role: 'update' }
      },
      start: (_ctx: unknown, match: { event: { data: AntigravityToolCallRecord } }) => match.event.data,
      update: (
        _ctx: { state: AntigravityToolCallRecord },
        match: { event: { data: AntigravityToolCallRecord } },
      ) => ({ ..._ctx.state, ...match.event.data }),
      buildViewNode: (nodeCtx: { id: string; state: AntigravityToolCallRecord }) => ({
        id: nodeCtx.id,
        kind: 'antigravity/tool-call',
        data: nodeCtx.state,
      }),
    })

    events.register({
      kind: 'antigravity/plan',
      target: 'chat',
      match: (event: { type: string; seq?: number; data?: AntigravityPlanRecord }) => {
        if (event.type !== PLUGIN_RECORD_TYPES.plan || !event.data) return null
        return { id: `agy-plan:${event.data.turn ?? 0}`, role: 'update' }
      },
      start: (_ctx: unknown, match: { event: { data: AntigravityPlanRecord } }) => match.event.data,
      update: (_ctx: unknown, match: { event: { data: AntigravityPlanRecord } }) => match.event.data,
      buildViewNode: (nodeCtx: { id: string; state: AntigravityPlanRecord }) => ({
        id: nodeCtx.id,
        kind: 'antigravity/plan',
        data: nodeCtx.state,
      }),
    })

    events.register({
      kind: 'antigravity/subagent',
      target: 'chat',
      match: (event: { type: string; data?: AntigravitySubagentRecord }) => {
        if (event.type !== PLUGIN_RECORD_TYPES.subagent || !event.data?.runId) return null
        return { id: `agy-subagent:${event.data.runId}`, role: 'update' }
      },
      start: (_ctx: unknown, match: { event: { data: AntigravitySubagentRecord } }) => match.event.data,
      update: (
        nodeCtx: { state: AntigravitySubagentRecord },
        match: { event: { data: AntigravitySubagentRecord } },
      ) => ({ ...nodeCtx.state, ...match.event.data }),
      buildViewNode: (nodeCtx: { id: string; state: AntigravitySubagentRecord }) => ({
        id: nodeCtx.id,
        kind: 'antigravity/subagent',
        data: nodeCtx.state,
      }),
    })

    events.register({
      kind: 'antigravity/command',
      target: 'chat',
      match: (event: { type: string; seq?: number; data?: AntigravityCommandRecord }) => {
        if (event.type !== PLUGIN_RECORD_TYPES.command || !event.data) return null
        return { id: `agy-cmd:${event.data.turn}:${event.data.command}`, role: 'update' }
      },
      start: (_ctx: unknown, match: { event: { data: AntigravityCommandRecord } }) => match.event.data,
      update: (
        nodeCtx: { state: AntigravityCommandRecord },
        match: { event: { data: AntigravityCommandRecord } },
      ) => ({ ...nodeCtx.state, ...match.event.data }),
      buildViewNode: (nodeCtx: { id: string; state: AntigravityCommandRecord }) => ({
        id: nodeCtx.id,
        kind: 'antigravity/command',
        data: nodeCtx.state,
      }),
    })
  }

  registerChatSlots()
  // Access the optional service only inside its Cordis injection scope.
  // Reading a missing direct accessor on the root throws before the settings slot can activate.
  if (ctx.inject) ctx.inject(['uiConversation'], registerConversationEvents)
  else registerConversationEvents(ctx)
}

export {
  ToolCallCard,
  PlanCard,
  SubagentCard,
  CommandCard,
  FailedReasoningCard,
  PreSessionPanel,
  SettingsSection,
}
