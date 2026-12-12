import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PLUGIN_RECORD_TYPES } from '../shared/constants.ts'
import type {
  AntigravityCommandRecord,
  AntigravityQuestionRecord,
  AntigravitySubagentRecord,
  AntigravityToolCallRecord,
} from '../shared/types.ts'

type TimelineRecord = { readonly turn: number; readonly step: number }
type ObservedToolActivity = { name: string; title: string; status: 'pending' | 'running' | 'settled'; time: number }
type TimelineNode = ChatConversationViewNode & {
  readonly beforeAssistantBlock?: number
  readonly observedToolActivity?: ObservedToolActivity
}

function timelineDefinition<T extends TimelineRecord>(
  kind: string,
  type: string,
  identity: (record: T) => string | undefined,
  fold: (previous: T, next: T) => T = (previous, next) => ({ ...previous, ...next }),
  beforeAssistantBlock?: (record: T) => number | undefined,
  toolActivity?: (record: T, location: ChatConversationViewNode['location'], time: number) => ObservedToolActivity,
): ConversationNodeDefinitionInput {
  return {
    kind,
    target: 'chat',
    match: {
      [type]: event => {
        if (!event.data || typeof event.data !== 'object') return null
        const record = event.data as T
        if (!Number.isSafeInteger(record.turn) || !Number.isSafeInteger(record.step)) return null
        const id = identity(record)
        // Every full snapshot can open the row, including when a paged history
        // starts at the result. Later matches fold without moving its anchor.
        return id === undefined ? null : { id: `${record.turn}:${id}`, role: 'start' }
      },
    },
    start: (_context, match) => match.event.data,
    update: (context, match) => fold(context.state as T, match.event.data as T),
    buildViewNode(context): TimelineNode | null {
      if (!context.start || context.state === undefined) return null
      const location = context.start.location
      const record = context.state as T
      const index = location.kind === 'step' && location.turn.turn === record.turn && location.step.step === record.step
        ? beforeAssistantBlock?.(record) : undefined
      return {
        key: context.key,
        id: context.id,
        kind,
        target: 'chat',
        anchorSeq: context.start.event.seq,
        location,
        visibility: 'visible',
        ...(index === undefined ? {} : { beforeAssistantBlock: index }),
        ...(toolActivity === undefined ? {} : { observedToolActivity: toolActivity(record, location, context.start.event.time) }),
        data: context.state,
      }
    },
  }
}

function nonempty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export const timelineDefinitions = [
  timelineDefinition<AntigravityToolCallRecord>('antigravity/tool-call', PLUGIN_RECORD_TYPES.toolCall,
    record => nonempty(record.toolCallId) ? `${record.step}:${record.toolCallId}` : undefined,
    // New snapshots represent the entire ACP record. An explicitly replaced
    // collection may now be empty, so do not resurrect stale diff/output.
    (previous, next) => next.beforeBlock === undefined ? { ...previous, ...next } : next,
    record => typeof record.beforeBlock === 'number' && Number.isSafeInteger(record.beforeBlock) && record.beforeBlock >= 0
      ? record.beforeBlock : undefined,
    (record, location, time) => {
      const closed = (location.kind === 'step' && location.step.status === 'closed')
        || ((location.kind === 'step' || location.kind === 'turn') && location.turn.status === 'closed')
      const toolName = record.toolName ?? record.kind ?? ''
      const name = toolName === 'run_command' ? 'bash' : toolName === 'search' ? 'grep' : toolName
      return { name, title: typeof record.title === 'string' ? record.title : name, time,
        status: closed ? 'settled' : record.status === 'in_progress' ? 'running' : record.status === 'pending' ? 'pending' : 'settled' }
    }),
  timelineDefinition<AntigravitySubagentRecord>('antigravity/subagent', PLUGIN_RECORD_TYPES.subagent,
    record => nonempty(record.runId)),
  timelineDefinition<AntigravityCommandRecord>('antigravity/command', PLUGIN_RECORD_TYPES.command,
    record => nonempty(record.command) ? `${record.step}:${record.command}` : undefined),
  // One card per elicitation round trip, anchored at the prompt it happened in.
  timelineDefinition<AntigravityQuestionRecord>('antigravity/question', PLUGIN_RECORD_TYPES.question,
    record => Number.isSafeInteger(record.at) ? `${record.step}:${record.at}` : undefined),
] as const
