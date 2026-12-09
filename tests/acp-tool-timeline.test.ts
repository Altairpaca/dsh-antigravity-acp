import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventMapper, todoListFromPlan, type SessionLogTarget } from '../src/host/event-mapper.ts'
import { PLUGIN_RECORD_TYPES as types } from '../src/shared/constants.ts'
import type { AntigravityToolCallRecord } from '../src/shared/types.ts'

function capture(showToolUpdates = true) {
  const log: AntigravityToolCallRecord[] = []
  const session: SessionLogTarget = { append(type, data) {
    if (type === types.toolCall) log.push(data as AntigravityToolCallRecord)
  } }
  const mapper = new EventMapper({ session, turn: 12, step: 4, showToolUpdates })
  return { mapper, log }
}
const text = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const start = (toolCallId: string, data: Record<string, unknown> = {}) => ({ sessionUpdate: 'tool_call', toolCallId, ...data })
const update = (toolCallId: string, data: Record<string, unknown> = {}) => ({ sessionUpdate: 'tool_call_update', toolCallId, ...data })

test('ACP dispatch order is stable under reverse settlement; progress does not split commentary', () => {
  const { mapper, log } = capture()
  const chunks = [
    ...mapper.update(text('I’ll check the working tree.')),
    ...mapper.update(start('shell', { name: 'run_command', kind: 'execute', rawInput: { command: 'pwd' } })),
    ...mapper.update(start('mcp', { name: 'mcp__docs__list', mcpServer: 'docs', kind: 'other' })),
    ...mapper.update(text('While they run, ')),
    ...mapper.update(update('mcp', { status: 'completed', rawOutput: { content: [{ type: 'text', text: 'Two items' }] } })),
    ...mapper.update(text('here is the context.')),
    ...mapper.update(update('shell', { rawOutput: { stdout: '/tmp/project\n', stderr: 'notice\n' } })),
    ...mapper.update(update('shell', { status: 'completed', rawOutput: { exitCode: 4 } })),
    ...mapper.update(update('shell', { status: 'in_progress' })),
    ...mapper.end(),
  ]
  assert.deepEqual(chunks.flatMap(c => c.type === 'block-end' && c.block.type === 'text' ? [c.block.text] : []), [
    'I’ll check the working tree.', 'While they run, here is the context.',
  ])
  assert.deepEqual(log.map(r => [r.toolCallId, r.beforeBlock]), [
    ['shell', 1], ['mcp', 1], ['mcp', 1], ['shell', 1], ['shell', 1], ['shell', 1],
  ])
  assert.equal(log[2]?.mcpServer, 'docs')
  assert.equal(log[2]?.output, 'Two items')
  assert.deepEqual(log.at(-1)?.input, { command: 'pwd' })
  assert.equal(log.at(-1)?.output, '/tmp/project\nnotice\n')
  assert.equal(log.at(-1)?.exitCode, 4)
  assert.equal(log.at(-1)?.status, 'completed')
  assert.ok(log.every(r => r.turn === 12 && r.step === 4))
})

test('an observed completion can be the first record; replacing or truncating content is explicit', () => {
  const { mapper, log } = capture()
  mapper.update(update('resume', {
    status: 'completed', name: 'run_code', rawInput: { code: 'print(1)' },
    content: [{ type: 'diff', path: '/tmp/a', newText: 'one' }, { type: 'text', text: 'x'.repeat(18_000) }],
    locations: [{ path: '/tmp/a', line: 1 }],
  }))
  mapper.update(update('resume', { content: [], locations: [], name: null }))
  mapper.update(start('', { title: 'Invalid ID' }))
  assert.equal(log.length, 2)
  assert.equal(log[0]?.status, 'completed')
  assert.equal(log[0]?.outputTruncated, true)
  assert.ok((log[0]?.output?.length ?? Infinity) < 18_000)
  assert.equal(log[1]?.toolName, 'run_code')
  assert.equal(log[1]?.output, undefined)
  assert.equal(log[1]?.diff, undefined)
  assert.deepEqual(log[1]?.locations, [])
})

test('hidden tool notifications do not split assistant text or write logs', () => {
  const { mapper, log } = capture(false)
  const chunks = [
    ...mapper.update(text('one ')), ...mapper.update(start('hidden')), ...mapper.update(text('two')), ...mapper.end(),
  ]
  assert.equal(log.length, 0)
  assert.deepEqual(chunks.flatMap(c => c.type === 'block-end' && c.block.type === 'text' ? [c.block.text] : []), ['one two'])
})

test('the ACP plan is mirrored into DSH’s native todo list, including clearing it', () => {
  const written: Array<{ todos: Array<{ content: string, status: string }> }> = []
  const session: SessionLogTarget = { append(type, data) {
    if (type === 'todo/write') written.push(data as { todos: Array<{ content: string, status: string }> })
  } }
  const mapper = new EventMapper({ session, turn: 1, step: 1 })
  const plan = (entries: Array<{ content: string, status: string }>) => ({
    sessionUpdate: 'plan', entries,
  })
  mapper.update(plan([
    { content: 'Read the spec', status: 'completed' },
    { content: 'Write the code', status: 'in_progress' },
    { content: 'Run the tests', status: 'pending' },
  ]))
  assert.deepEqual(written.at(-1)?.todos, [
    { content: 'Read the spec', status: 'completed' },
    { content: 'Write the code', status: 'in_progress' },
    { content: 'Run the tests', status: 'pending' },
  ])
  // A repeated identical plan is not re-emitted (fingerprint guard).
  mapper.update(plan([
    { content: 'Read the spec', status: 'completed' },
    { content: 'Write the code', status: 'in_progress' },
    { content: 'Run the tests', status: 'pending' },
  ]))
  assert.equal(written.length, 1)
  // An emptied plan must CLEAR the native list: todo/write is last-write-wins,
  // so skipping the empty write would leave the previous plan on screen.
  mapper.update(plan([]))
  assert.deepEqual(written.at(-1)?.todos, [])
})

test('plan entries keep AGY’s wording even when two steps share a title', () => {
  // Native todo rows are keyed by `content` and reject duplicates outright;
  // dropping a step would silently lose work AGY reported.
  assert.deepEqual(todoListFromPlan([
    { content: 'Fix the build', status: 'pending' },
    { content: 'Fix the build', status: 'in_progress' },
    { content: 'Ship it', status: 'pending' },
  ]), [
    { content: 'Fix the build', status: 'pending' },
    { content: 'Fix the build (2)', status: 'in_progress' },
    { content: 'Ship it', status: 'pending' },
  ])
})
