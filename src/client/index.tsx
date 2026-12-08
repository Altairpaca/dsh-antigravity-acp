import React from 'react'
import type { ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { LOCALE_NS, PLUGIN_ID, PLUGIN_NAME } from '../shared/constants.ts'
import { timelineDefinitions } from './timeline-definitions.ts'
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
      register(def: ConversationNodeDefinitionInput): () => void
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

function AntigravityNavGlyph({ size = 16 }: { size?: number }) {
  return React.createElement('svg', {
    width: size,
    height: size,
    viewBox: '0 0 36 36',
    fill: 'none',
    'aria-hidden': true,
    style: { flex: 'none' },
  },
  React.createElement('rect', { x: 4, y: 6, width: 28, height: 22, rx: 6, stroke: 'currentColor', strokeWidth: 2.2 }),
  React.createElement('path', { d: 'M12 20L18 11L24 20', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  React.createElement('path', { d: 'M14.5 17H21.5', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' }),
  React.createElement('path', { d: 'M13 28L10 31.5V28', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
}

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
  registerSlot('settings.section.icon', { id: 'antigravity' }, AntigravityNavGlyph)
  registerSlot('plugins.bundle.config', {
    key: PLUGIN_ID,
    inject: () => ({ configForms: ctx.get?.('configForms'), sessions: ctx.get?.('sessions'), embedded: true }),
  }, SettingsSection)

  const registerConversationEvents = (target: ClientContextLike) => {
    const events = target.uiConversation?.events
    if (!events) return

    for (const definition of timelineDefinitions) {
      const register = () => events.register(definition)
      if (target.effect) target.effect(register)
      else register()
    }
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
