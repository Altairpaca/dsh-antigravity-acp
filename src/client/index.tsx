import { LOCALE_NS, PLUGIN_NAME, PLUGIN_RECORD_TYPES } from '../shared/constants.ts'
import type {
  AntigravityCommandRecord,
  AntigravityPlanRecord,
  AntigravitySubagentRecord,
  AntigravityToolCallRecord,
} from '../shared/types.ts'
import { PreSessionPanel } from './pre-session-panel.tsx'
import { SettingsSection } from './settings.tsx'
import { ensureStylesInjected } from './styles.ts'
import {
  CommandCard,
  FailedReasoningCard,
  PlanCard,
  SubagentCard,
  ToolCallCard,
} from './timeline-cards.tsx'

export const name = PLUGIN_NAME
export const inject = ['slots', 'locale'] as const

const DICTIONARIES = {
  en: {
    title: 'Antigravity ACP',
    toolCall: 'Antigravity Tool',
    plan: 'Execution Plan',
    subagent: 'Subagent',
    command: 'Command',
  },
  zh: {
    title: 'Antigravity ACP',
    toolCall: 'Antigravity 工具调用',
    plan: '执行计划',
    subagent: '子代理',
    command: '原生命令',
  },
}

interface ClientContextLike {
  locale?: { register(ns: string, dicts: Record<string, Record<string, string>>): () => void }
  slots?: {
    register(options: Record<string, unknown>, Component: unknown): () => void
    inject?(key: string, fn: () => () => void): () => void
  }
  uiConversation?: {
    events: {
      register(def: Record<string, unknown>): () => void
    }
  }
  configForms?: {
    get?(id: string): unknown
  }
  inject?(services: string[], fn: (subCtx: ClientContextLike) => void): void
  effect?(fn: () => () => void): void
}

export function apply(ctx: ClientContextLike): void {
  ensureStylesInjected()
  ctx.locale?.register(LOCALE_NS, DICTIONARIES)

  const registerChatSlots = (target: ClientContextLike) => {
    target.slots?.register(
      { name: 'conversation.chat.node', key: 'antigravity/tool-call', locale: LOCALE_NS },
      ToolCallCard,
    )
    target.slots?.register(
      { name: 'conversation.chat.node', key: 'antigravity/plan', locale: LOCALE_NS },
      PlanCard,
    )
    target.slots?.register(
      { name: 'conversation.chat.node', key: 'antigravity/subagent', locale: LOCALE_NS },
      SubagentCard,
    )
    target.slots?.register(
      { name: 'conversation.chat.node', key: 'antigravity/command', locale: LOCALE_NS },
      CommandCard,
    )
    target.slots?.register(
      { name: 'conversation.chat.node', key: 'antigravity/failed-reasoning', locale: LOCALE_NS },
      FailedReasoningCard,
    )
    target.slots?.register(
      { name: 'conversation.hero.options', id: 'antigravity-pre-session', order: 50, locale: LOCALE_NS },
      PreSessionPanel,
    )
    target.slots?.register(
      { name: 'settings.section', id: 'antigravity', order: 60, locale: LOCALE_NS },
      SettingsSection,
    )
  }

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

  registerChatSlots(ctx)
  if (ctx.uiConversation) {
    registerConversationEvents(ctx)
  } else {
    ctx.inject?.(['uiConversation'], subCtx => registerConversationEvents(subCtx))
  }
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
