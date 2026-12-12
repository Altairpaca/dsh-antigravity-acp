import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, resolveConfig } from '../src/host/config.ts'
import {
  EventMapper,
  isUpdateStepsTool,
  planEntriesFromSteps,
  type SessionLogTarget,
} from '../src/host/event-mapper.ts'
import { PLUGIN_RECORD_TYPES as records, PROVIDER_ID } from '../src/shared/constants.ts'
import type { AntigravityPlanRecord, AntigravityToolCallRecord } from '../src/shared/types.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

type TodoWrite = { todos: Array<{ content: string, status: string }> }
type Step = { status: string, title: string }

/**
 * agy reports its step list through the ACP tool `update_steps`
 * (`{steps: [{status, title}]}`, whole-list replacement) rather than through ACP
 * `plan`. These tests pin the translation into DSH's native `todo/write` list:
 * one record per real change, never a generic "Run update_steps" tool row and
 * never a second plan card beside the native panel.
 */
function capture(options: { showToolUpdates?: boolean, turn?: number, step?: number } = {}) {
  const written: Array<{ type: string, data: unknown }> = []
  const session: SessionLogTarget = { append(type, data) { written.push({ type, data }) } }
  const mapper = new EventMapper({
    session,
    turn: options.turn ?? 1,
    step: options.step ?? 1,
    ...(options.showToolUpdates === undefined ? {} : { showToolUpdates: options.showToolUpdates }),
  })
  const todos = () => written.filter(row => row.type === 'todo/write').map(row => (row.data as TodoWrite).todos)
  const plans = () => written.filter(row => row.type === records.plan).map(row => row.data as AntigravityPlanRecord)
  const tools = () => written.filter(row => row.type === records.toolCall).map(row => row.data as AntigravityToolCallRecord)
  return { mapper, written, todos, plans, tools }
}

const text = (value: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
const stepsCall = (toolCallId: string, steps: readonly Step[], extra: Record<string, unknown> = {}) => ({
  sessionUpdate: 'tool_call',
  toolCallId,
  name: 'update_steps',
  title: 'Run update_steps',
  kind: 'other',
  status: 'in_progress',
  rawInput: { steps },
  ...extra,
})
const stepsEcho = (toolCallId: string, extra: Record<string, unknown> = {}) => ({
  sessionUpdate: 'tool_call_update',
  toolCallId,
  ...extra,
})

describe('agy update_steps → native todo/write', () => {
  it('maps done/in_progress/pending onto the native list and writes no tool row', () => {
    const captureRun = capture()
    captureRun.mapper.update(stepsCall('call-1', [
      { status: 'done', title: 'Read the ACP logs' },
      { status: 'in_progress', title: 'Write the native todo mirror' },
      { status: 'pending', title: 'Run typecheck and tests' },
    ]))
    assert.deepEqual(captureRun.todos(), [[
      { content: 'Read the ACP logs', status: 'completed' },
      { content: 'Write the native todo mirror', status: 'in_progress' },
      { content: 'Run typecheck and tests', status: 'pending' },
    ]])
    // ONE surface: the native todo list. A private plan record would render as
    // a second copy of the same steps in the transcript.
    assert.deepEqual(captureRun.plans(), [])
    // The transcript must not claim a tool ran: this call only announced steps.
    assert.deepEqual(captureRun.tools(), [])
  })

  it('ignores the completed echo of the same toolCallId, with or without a repeated payload', () => {
    const captureRun = capture()
    const steps: Step[] = [
      { status: 'done', title: 'Read the ACP logs' },
      { status: 'in_progress', title: 'Write the native todo mirror' },
    ]
    captureRun.mapper.update(stepsCall('call-1', steps))
    // Real agy resends the same whole list on the `completed` update...
    captureRun.mapper.update(stepsEcho('call-1', { status: 'completed', rawInput: { steps } }))
    // ...and sometimes carries no payload at all (only the call id and status).
    captureRun.mapper.update(stepsEcho('call-1', { status: 'completed' }))
    assert.equal(captureRun.todos().length, 1)
    assert.equal(captureRun.plans().length, 0)
    assert.deepEqual(captureRun.tools(), [])
  })

  it('replaces the whole list as steps progress, including the in_progress row', () => {
    const captureRun = capture()
    const initial: Step[] = [
      { status: 'done', title: 'Read the ACP logs' },
      { status: 'in_progress', title: 'Map update_steps to plan entries' },
      { status: 'pending', title: 'Write the native todo mirror' },
      { status: 'pending', title: 'Run typecheck and tests' },
    ]
    captureRun.mapper.update(stepsCall('call-1', initial))
    const progressed: Step[] = [
      { status: 'done', title: 'Read the ACP logs' },
      { status: 'done', title: 'Map update_steps to plan entries' },
      { status: 'in_progress', title: 'Write the native todo mirror' },
      { status: 'pending', title: 'Run typecheck and tests' },
    ]
    captureRun.mapper.update(stepsCall('call-2', progressed))
    assert.equal(captureRun.todos().length, 2)
    // Last write wins and the ENTIRE list is the new one, not a merge.
    assert.deepEqual(captureRun.todos().at(-1), [
      { content: 'Read the ACP logs', status: 'completed' },
      { content: 'Map update_steps to plan entries', status: 'completed' },
      { content: 'Write the native todo mirror', status: 'in_progress' },
      { content: 'Run typecheck and tests', status: 'pending' },
    ])
    assert.deepEqual(captureRun.tools(), [])
  })

  it('disambiguates duplicate titles instead of dropping a step or throwing', () => {
    const captureRun = capture()
    captureRun.mapper.update(stepsCall('call-1', [
      { status: 'done', title: 'Fix the build' },
      { status: 'in_progress', title: 'Fix the build' },
      { status: 'pending', title: 'Ship it' },
    ]))
    assert.deepEqual(captureRun.todos()[0], [
      { content: 'Fix the build', status: 'completed' },
      { content: 'Fix the build (2)', status: 'in_progress' },
      { content: 'Ship it', status: 'pending' },
    ])
  })

  it('survives malformed payloads without clearing the list, and clears on a real empty list', () => {
    const captureRun = capture()
    captureRun.mapper.update(stepsCall('call-1', [{ status: 'in_progress', title: 'Keep me' }]))
    assert.equal(captureRun.todos().length, 1)

    const malformed = [
      { sessionUpdate: 'tool_call', toolCallId: 'bad-1', name: 'update_steps' }, // no input at all
      { sessionUpdate: 'tool_call', toolCallId: 'bad-2', name: 'update_steps', rawInput: {} }, // no steps key
      { sessionUpdate: 'tool_call', toolCallId: 'bad-3', name: 'update_steps', rawInput: { steps: 'nope' } },
      { sessionUpdate: 'tool_call', toolCallId: 'bad-4', name: 'update_steps', rawInput: { steps: [null, 42, {}, { status: 'done' }] } },
      { sessionUpdate: 'tool_call', toolCallId: 'bad-5', name: 'update_steps', rawInput: 7 },
      { sessionUpdate: 'tool_call', toolCallId: 'bad-6', name: 'update_steps', rawInput: '{not json' },
    ]
    for (const update of malformed) captureRun.mapper.update(update)
    // A bad payload is "no information", never "the plan is empty".
    assert.equal(captureRun.todos().length, 1)
    assert.deepEqual(captureRun.tools(), [])

    // A serialised payload (some ACP agents send a JSON string) is still applied.
    captureRun.mapper.update({
      sessionUpdate: 'tool_call',
      toolCallId: 'string-input',
      name: 'update_steps',
      rawInput: JSON.stringify({ steps: [{ status: 'done', title: 'Parsed from a string' }] }),
    })
    assert.deepEqual(captureRun.todos().at(-1), [{ content: 'Parsed from a string', status: 'completed' }])

    // An explicitly empty list is real state: clear the native list.
    captureRun.mapper.update(stepsCall('call-empty', []))
    assert.deepEqual(captureRun.todos().at(-1), [])
    assert.equal(captureRun.todos().length, 3)
  })

  it('maps unknown / interrupted statuses to pending rather than losing the step', () => {
    assert.deepEqual(planEntriesFromSteps({ steps: [
      { status: 'cancelled', title: 'Cancelled step' },
      { status: 'skipped', title: 'Skipped step' },
      { status: 'PENDING', title: 'Upper case pending' },
      { status: 'in-progress', title: 'Hyphenated progress' },
    ] }), [
      { content: 'Cancelled step', status: 'pending' },
      { content: 'Skipped step', status: 'pending' },
      { content: 'Upper case pending', status: 'pending' },
      { content: 'Hyphenated progress', status: 'in_progress' },
    ])
    assert.equal(planEntriesFromSteps({ steps: [] })?.length, 0)
    assert.equal(planEntriesFromSteps({}), undefined)
  })

  it('recognises wire-name variants and leaves unrelated tools alone', () => {
    assert.equal(isUpdateStepsTool('update_steps'), true)
    assert.equal(isUpdateStepsTool('UPDATE-STEPS'), true)
    assert.equal(isUpdateStepsTool('mcp__antigravity__update_steps'), true)
    assert.equal(isUpdateStepsTool(undefined, 'Run update_steps'), true)
    assert.equal(isUpdateStepsTool('run_command'), false)
    assert.equal(isUpdateStepsTool('mcp__docs__list'), false)
    // A named tool keeps its identity even when its title mentions update_steps.
    assert.equal(isUpdateStepsTool('run_command', 'Run update_steps'), false)
    assert.equal(isUpdateStepsTool(undefined, 'Run command update_steps now'), false)

    const captureRun = capture()
    captureRun.mapper.update({
      sessionUpdate: 'tool_call', toolCallId: 'shell', name: 'run_command',
      status: 'in_progress', rawInput: { command: 'pwd' },
    })
    assert.equal(captureRun.tools().length, 1)
    assert.deepEqual(captureRun.todos(), [])
  })

  it('shares one fingerprint with the ACP plan path so the two never flicker', () => {
    const captureRun = capture()
    const plan = (entries: Array<{ content: string, status: string }>) => ({
      sessionUpdate: 'plan', entries,
    })
    captureRun.mapper.update(plan([
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'in_progress' },
    ]))
    assert.equal(captureRun.todos().length, 1)
    // The same content arriving as update_steps right after the plan is a no-op.
    captureRun.mapper.update(stepsCall('call-1', [
      { status: 'done', title: 'A' },
      { status: 'in_progress', title: 'B' },
    ]))
    assert.equal(captureRun.todos().length, 1)

    captureRun.mapper.update(plan([
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'completed' },
      { content: 'C', status: 'in_progress' },
    ]))
    assert.equal(captureRun.todos().length, 2)

    // Whatever arrives later wins, whichever path it came from.
    captureRun.mapper.update(stepsCall('call-2', [
      { status: 'done', title: 'A' },
      { status: 'done', title: 'B' },
      { status: 'done', title: 'C' },
    ]))
    assert.equal(captureRun.todos().length, 3)
    assert.deepEqual(captureRun.todos().at(-1), [
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'completed' },
      { content: 'C', status: 'completed' },
    ])
  })

  it('rebuilds the list on a new turn (the mapper is recreated per prompt)', () => {
    const steps: Step[] = [{ status: 'done', title: 'A' }, { status: 'pending', title: 'B' }]
    const first = capture({ turn: 1 })
    first.mapper.update(stepsCall('call-1', steps))
    assert.equal(first.todos().length, 1)

    // Native todos reset on turn/start, so turn 1's fingerprint must not carry
    // over and suppress turn 2's first (identical) step list.
    const second = capture({ turn: 2 })
    second.mapper.update(stepsCall('call-2', steps))
    assert.equal(second.todos().length, 1)
    assert.deepEqual(second.todos()[0], first.todos()[0])
  })

  it('keeps the plan + native todo even when tool rows are hidden', () => {
    const captureRun = capture({ showToolUpdates: false })
    captureRun.mapper.update(stepsCall('call-1', [{ status: 'in_progress', title: 'A' }]))
    assert.deepEqual(captureRun.todos(), [[{ content: 'A', status: 'in_progress' }]])
    assert.deepEqual(captureRun.tools(), [])
  })

  it('closes in-flight text only when the step list actually changes', () => {
    const captureRun = capture()
    const chunks = [
      ...captureRun.mapper.update(text('first ')),
      ...captureRun.mapper.update(stepsCall('call-1', [{ status: 'in_progress', title: 'A' }])),
      ...captureRun.mapper.update(text('second ')),
      // The completed echo repeats the same list: it must not split the text.
      ...captureRun.mapper.update(stepsEcho('call-1', {
        status: 'completed', rawInput: { steps: [{ status: 'in_progress', title: 'A' }] },
      })),
      ...captureRun.mapper.update(text('third')),
      ...captureRun.mapper.end(),
    ]
    const texts = chunks.flatMap(chunk =>
      chunk.type === 'block-end' && chunk.block.type === 'text' ? [chunk.block.text] : [])
    assert.deepEqual(texts, ['first ', 'second third'])
  })
})

describe('agy update_steps over the real ACP transport', () => {
  it('mirrors the step list into the native todo list only, and never writes a tool row', async () => {
    // Imported here, not at module load: the unit tests above must stay runnable
    // even while another Host module is being edited (a broken import chain in
    // the adapter would otherwise take the whole file down).
    const { AntigravityAdapter } = await import('../src/host/adapter.ts')
    const runtime = createMockSubprocessRuntime()
    const ctx = createFakeContext({ runtime })
    const store = new MemoryBindingStore()
    const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
    const adapter = new AntigravityAdapter(config, ctx as any, store)
    const agent = new FakeAgent('sess-update-steps')
    ctx.agents.register(agent)

    try {
      for await (const _chunk of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-3-pro',
        sessionId: agent.id as any,
        messages: [{ id: 'm1', role: 'user', content: '[UPDATE_STEPS] sync my steps' }] as any,
      })) {
        // drain: the durable commits are flushed by consuming the stream
      }

      const events = agent.session.events
      const todoWrites = events.filter(event => event.type === 'todo/write')
        .map(event => (event.data as TodoWrite).todos)
      // Three real changes: initial list, progressed list, explicit empty list.
      // The two `completed` echoes (one with a repeated payload) add nothing.
      assert.equal(todoWrites.length, 3)
      assert.deepEqual(todoWrites[0]?.map(todo => todo.status),
        ['completed', 'completed', 'in_progress', 'pending', 'pending', 'pending'])
      assert.deepEqual(todoWrites[1]?.map(todo => todo.status),
        ['completed', 'completed', 'completed', 'in_progress', 'pending', 'pending'])
      assert.deepEqual(todoWrites[2], [])
      assert.deepEqual(todoWrites[0]?.map(todo => todo.content), [
        'Read the ACP logs',
        'Map update_steps to plan entries',
        'Write the native todo mirror',
        'Add regression tests',
        'Run typecheck and tests',
        'Ship the release',
      ])

      // The durable plan record is gone on purpose: the native todo list is the
      // single plan surface, so the transcript must not show a second copy.
      assert.deepEqual(events.filter(event => event.type === records.plan), [])

      // The whole point: no generic "Run update_steps" tool card in the timeline.
      const toolRows = events.filter(event => event.type === records.toolCall)
        .map(event => event.data as AntigravityToolCallRecord)
      assert.deepEqual(toolRows.filter(row => String(row.toolName ?? '').includes('update_steps')), [])
    } finally {
      await adapter.dispose()
    }
  })
})
