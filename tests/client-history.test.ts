import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition, ConversationViewNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { timelineDefinitions } from '../src/client/timeline-definitions.ts'
import { PLUGIN_RECORD_TYPES as records } from '../src/shared/constants.ts'
import { loadConversationRuntime } from './helpers/conversation-runtime.ts'

function makeAssembler() {
  const { ConversationEventRegistry, ConversationNodeAssembler } = loadConversationRuntime()
  const registry = new ConversationEventRegistry({ effect: (attach: () => () => void) => attach() } as never)
  for (const definition of timelineDefinitions) registry.register(definition)
  // An unrelated native assistant row checks that tool records never prevent a
  // normal transcript from publishing. Its data intentionally carries reasoning.
  registry.register({
    kind: 'assistant-probe', target: 'chat',
    match: event => event.type === 'assistant/message' ? { id: String(event.seq), role: 'start' } : null,
    start: (_, { event }) => event.data,
    update: ctx => ctx.state,
    buildViewNode: ctx => !ctx.start ? null : {
      key: ctx.key, kind: ctx.kind, id: ctx.id, target: 'chat', data: ctx.state,
      location: ctx.start.location, anchorSeq: ctx.start.event.seq, visibility: 'visible',
    } satisfies ChatConversationViewNode,
  } satisfies ConversationNodeDefinition)
  const assembler = new ConversationNodeAssembler(registry, { entries: () => [{
    target: 'chat', create: () => {
      const byKey = new Map<string, ConversationViewNode>()
      const apply = (nodes: readonly ConversationViewNode[]) => {
        for (const node of nodes) byKey.set(node.key, node)
        return [...byKey.values()].sort((a, b) =>
          (a as ChatConversationViewNode).anchorSeq - (b as ChatConversationViewNode).anchorSeq)
      }
      return { empty: [], replace: ({ nodes }) => { byKey.clear(); return apply(nodes) }, apply: ({ upserts }) => apply(upserts) }
    },
  }] })
  return { assembler, nodes: () => assembler.snapshot('chat') as readonly ChatConversationViewNode[] }
}

type Entry = Parameters<ReturnType<typeof makeAssembler>['assembler']['append']>[0]
function row(seq: number, type: string, data: unknown): Entry {
  return { kind: 'event', event: {
    type, seq, time: seq, data,
    ...(type.startsWith('plugin:') ? { ignorable: true } : {}),
    ...(type === 'assistant/message' ? { surfaceOp: 'append' } : {}),
  } } as unknown as Entry
}

const coords = { turn: 2, step: 1 }
const beforeTool = [
  row(0, 'turn/start', { turn: 1 }),
  row(1, 'step/start', { turn: 1, step: 1 }),
  row(2, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'hello' }] } }),
  row(3, 'step/end', { turn: 1, step: 1 }),
  row(4, 'turn/end', { turn: 1 }),
  row(5, 'turn/start', { turn: 2 }),
  row(6, 'step/start', coords),
]
const toolStart = row(7, records.toolCall, { ...coords, toolCallId: 'id-1', title: 'Read file', beforeBlock: 1, status: 'in_progress' })
const toolEnd = row(8, records.toolCall, { ...coords, toolCallId: 'id-1', title: 'Read file', beforeBlock: 1, status: 'completed', output: 'ok' })
const blocks = [{ type: 'reasoning', text: 'summary' }, { type: 'text', text: 'done' }]
const assistant = row(9, 'assistant/message', { ...coords, message: { content: blocks } })
const afterTool = [row(10, 'step/end', coords), row(11, 'turn/end', { turn: 2 })]

test('DSH Chat publishes both turns across live AGY tool updates and complete reopen', () => {
  const live = makeAssembler()
  live.assembler.replaceWindow(beforeTool, false)
  live.assembler.activateTarget('chat')
  assert.deepEqual(Array.from(live.nodes(), n => n.anchorSeq), [2])
  live.assembler.append(toolStart)
  live.assembler.flush()
  const running = live.nodes()[1]!
  assert.equal(running.anchorSeq, 7)
  assert.equal(running.location.kind, 'step')
  assert.equal((running as ChatConversationViewNode & { beforeAssistantBlock?: number }).beforeAssistantBlock, 1)
  assert.equal((running.data as { status: string }).status, 'in_progress')
  for (const event of [toolEnd, assistant, ...afterTool]) {
    live.assembler.append(event)
    live.assembler.flush()
  }
  const reopened = makeAssembler()
  reopened.assembler.replaceWindow([...beforeTool, toolStart, toolEnd, assistant, ...afterTool], false)
  reopened.assembler.activateTarget('chat')
  const summarize = (nodes: readonly ChatConversationViewNode[]) => Array.from(nodes, n => [n.key, n.anchorSeq, n.data])
  assert.deepEqual(summarize(live.nodes()), summarize(reopened.nodes()))
  assert.deepEqual(Array.from(reopened.nodes(), n => n.anchorSeq), [2, 7, 9])
  assert.equal(reopened.nodes()[1]?.key, running.key)
  assert.equal((reopened.nodes()[1]?.data as { status: string }).status, 'completed')
  assert.deepEqual((reopened.nodes()[2]?.data as { message: { content: unknown } }).message.content, blocks)
})

test('a page beginning with a completion renders before the earlier tool record is paged in', () => {
  const paged = makeAssembler()
  paged.assembler.replaceWindow([toolEnd, assistant, ...afterTool], true)
  paged.assembler.activateTarget('chat')
  const completion = paged.nodes()[0]!
  assert.equal(completion.anchorSeq, 8)
  assert.equal((completion.data as { status: string }).status, 'completed')
  paged.assembler.prepend([...beforeTool, toolStart], false)
  paged.assembler.flush()
  const tool = paged.nodes()[1]!
  assert.equal(tool.anchorSeq, 7)
  assert.equal(tool.key, completion.key)
  assert.equal((tool.data as { status: string }).status, 'completed')
})
