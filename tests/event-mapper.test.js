import assert from 'node:assert/strict'
import test from 'node:test'
import { EventMapper } from '../src/host/event-mapper.js'
import { MarkdownFileLinkRewriter, rewriteFileUri, rewriteMarkdownFileLinks } from '../src/host/file-links.js'

function streamByChunks(chunks) {
  const rewriter = new MarkdownFileLinkRewriter()
  let out = ''
  for (const chunk of chunks) out += rewriter.push(chunk)
  return `${out}${rewriter.flush()}`
}

test('rewriteFileUri normalizes POSIX, localhost, Windows, UNC and line ranges', () => {
  assert.equal(
    rewriteFileUri('file:///Users/river/code/dsh-antigravity-native/src/host/acp-process.js#L143-159'),
    '/Users/river/code/dsh-antigravity-native/src/host/acp-process.js#L143-L159',
  )
  assert.equal(
    rewriteFileUri('file://localhost/Users/river/a%20b/file.js#l12-l20'),
    '/Users/river/a%20b/file.js#L12-L20',
  )
  assert.equal(
    rewriteFileUri('file:///C:/work/repo/main.ts#L9'),
    'C:/work/repo/main.ts#L9',
  )
  assert.equal(
    rewriteFileUri('file://fileserver/share/dir/file.txt#L4-8'),
    '//fileserver/share/dir/file.txt#L4-L8',
  )
  assert.equal(rewriteFileUri('https://example.com/a.js'), null)
  assert.equal(rewriteFileUri('/Users/river/a.js'), null)
})

test('rewrites inline links, images, autolinks, reference definitions and angle-bracketed links', () => {
  const input = [
    'Inspect [src/host/acp-process.js:143-159](file:///Users/river/code/dsh-antigravity-native/src/host/acp-process.js#L143-159).',
    'Image ![shot](file:///Users/river/My%20Pics/shot.png) and [titled](<file:///Users/river/My Pics/a.js#L10-20> "open").',
    'Parens [fn](file:///Users/river/foo(1)/bar.js#L2) and autolink <file:///Users/river/auto.js#L5-9>.',
    'Also [web](https://example.com) and [rel](./local.js) and ref [see][r1].',
    '',
    '[r1]: file:///Users/river/ref.js#L3-4',
    '[r2]: <file:///Users/river/My Docs/r2.js#L7>',
  ].join('\n')

  const expected = [
    'Inspect [src/host/acp-process.js:143-159](/Users/river/code/dsh-antigravity-native/src/host/acp-process.js#L143-L159).',
    'Image ![shot](/Users/river/My%20Pics/shot.png) and [titled](/Users/river/My%20Pics/a.js#L10-L20 "open").',
    'Parens [fn](/Users/river/foo(1)/bar.js#L2) and autolink [/Users/river/auto.js#L5-L9](/Users/river/auto.js#L5-L9).',
    'Also [web](https://example.com) and [rel](./local.js) and ref [see][r1].',
    '',
    '[r1]: /Users/river/ref.js#L3-L4',
    '[r2]: /Users/river/My%20Docs/r2.js#L7',
  ].join('\n')

  assert.equal(rewriteMarkdownFileLinks(input), expected)
  assert.equal(streamByChunks([...input]), expected)
})

test('preserves fenced code blocks, inline code spans, escaped syntax and bare prose URIs', () => {
  const input = [
    'Inline `[a](file:///Users/a.js)` and ``[b](file:///Users/b.js)`` and \\<file:///Users/esc.js>.',
    'Bare prose file:///Users/plain.js stays unchanged.',
    '',
    '```markdown',
    '[code](file:///Users/in-fence.js#L1-2)',
    '<file:///Users/in-fence-auto.js>',
    '[r]: file:///Users/in-fence-ref.js',
    '```',
    '',
    '````md',
    '```',
    '[nested](file:///Users/nested.js)',
    '```',
    '````',
    '',
    '~~~txt',
    '[tilde](file:///Users/tilde.js)',
    '~~~',
    '',
    'After fences [ok](file:///Users/after.js#L8-10).',
  ].join('\n')

  const expected = input.replace(
    'After fences [ok](file:///Users/after.js#L8-10).',
    'After fences [ok](/Users/after.js#L8-L10).',
  )

  assert.equal(rewriteMarkdownFileLinks(input), expected)
  assert.equal(streamByChunks([...input]), expected)
})

test('resets unclosed inline backtick at blank lines so following links rewrite', () => {
  const input = 'Stray `backtick here.\n\nNext paragraph [file](file:///Users/next.js#L1).'
  const expected = 'Stray `backtick here.\n\nNext paragraph [file](/Users/next.js#L1).'
  assert.equal(rewriteMarkdownFileLinks(input), expected)
  assert.equal(streamByChunks([...input]), expected)
})

test('EventMapper streams rewritten chunks, tracks hasText while buffered, and flushes before block-end', () => {
  const mapper = new EventMapper()
  const events = []

  events.push(...mapper.update({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Checking [a](' },
  }))
  events.push(...mapper.update({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'file:///Users/river/thought.js#L4-6)' },
  }))

  // Send only '[' first so rewriter buffers it before any text delta is emitted
  events.push(...mapper.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '[' },
  }))
  assert.equal(mapper.hasText, true)

  events.push(...mapper.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'main.js](file:///Users/river/main.js#L1-2)' },
  }))
  events.push(...mapper.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: ' and <file:///Users/river/end.js' },
  }))

  // Buffer holds unclosed autolink tail; hasText remains true
  assert.equal(mapper.hasText, true)
  events.push(...mapper.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '>' },
  }))
  events.push(...mapper.end())

  const byIndex = new Map()
  for (const event of events) {
    if (event.type === 'block-start') {
      byIndex.set(event.index, { type: event.blockType, text: '' })
    } else if (event.type === 'text-delta' || event.type === 'reasoning-delta') {
      assert.notEqual(event.text, '')
      byIndex.get(event.index).text += event.text
    } else if (event.type === 'block-end') {
      assert.equal(byIndex.get(event.index).text, event.block.text)
    }
  }

  assert.equal(byIndex.get(0).type, 'reasoning')
  assert.equal(byIndex.get(0).text, 'Checking [a](/Users/river/thought.js#L4-L6)')
  assert.equal(byIndex.get(1).type, 'text')
  assert.equal(byIndex.get(1).text, '[main.js](/Users/river/main.js#L1-L2) and [/Users/river/end.js](/Users/river/end.js)')
})

test('EventMapper flushes dangling trailing bracket on end_turn without empty response error', () => {
  const mapper = new EventMapper()
  const updates = mapper.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '[' },
  })
  assert.deepEqual(updates, [{ type: 'block-start', index: 0, blockType: 'text' }])
  assert.equal(mapper.hasText, true)

  const ended = mapper.end()
  assert.deepEqual(ended, [
    { type: 'text-delta', index: 0, text: '[' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '[' } },
  ])
})

test('EventMapper formats tool_call, tool_call_update, locations, and plans into reasoning without setting hasText', () => {
  const mapper = new EventMapper()
  const events = []

  events.push(...mapper.update({
    sessionUpdate: 'tool_call',
    toolCallId: 't1',
    kind: 'read',
    name: 'read_file',
    title: 'Read acp-process.js',
    status: 'in_progress',
    locations: [{ path: 'file:///Users/river/src/acp-process.js', line: 12 }],
  }))
  assert.equal(mapper.hasText, false)

  // Identical in_progress update does not duplicate lines; updated title does
  assert.deepEqual(mapper.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    status: 'in_progress',
  }), [])
  events.push(...mapper.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    title: 'Read acp-process.js (lines 1-50)',
    status: 'in_progress',
  }))

  // Terminal completion + duplicate completion ignored
  events.push(...mapper.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    status: 'completed',
    rawOutput: { exit_code: 2 },
  }))
  assert.deepEqual(mapper.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    status: 'completed',
  }), [])

  // Failed tool call includes concise error summary
  events.push(...mapper.update({
    sessionUpdate: 'tool_call',
    toolCallId: 't2',
    kind: 'execute',
    name: 'run_command',
    title: 'npm test',
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: 'ENOENT:\nmissing script' } }],
  }))

  // Plan deduplication and plan_update
  const planEntries = [
    { content: 'Check mapper', priority: 'high', status: 'completed' },
    { content: 'Run tests', priority: 'medium', status: 'in_progress' },
  ]
  events.push(...mapper.update({ sessionUpdate: 'plan', entries: planEntries }))
  assert.deepEqual(mapper.update({ sessionUpdate: 'plan', entries: planEntries }), [])
  events.push(...mapper.update({
    sessionUpdate: 'plan_update',
    plan: { type: 'markdown', markdown: 'All tasks done.' },
  }))

  // Followed by thought and answer text
  events.push(...mapper.update({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Ready to reply.' },
  }))
  events.push(...mapper.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Done.' },
  }))
  assert.equal(mapper.hasText, true)
  events.push(...mapper.end())

  const reasoningEnd = events.find(event => event.type === 'block-end' && event.block.type === 'reasoning')
  const textEnd = events.find(event => event.type === 'block-end' && event.block.type === 'text')
  assert.equal(textEnd.block.text, 'Done.')
  assert.equal(reasoningEnd.block.text, [
    '▸ [read · read_file] Read acp-process.js',
    '- [/Users/river/src/acp-process.js:12](/Users/river/src/acp-process.js#L12)',
    '',
    '▸ [read · read_file] Read acp-process.js (lines 1-50)',
    '',
    '✓ [read · read_file] Read acp-process.js (lines 1-50) (exit 2)',
    '',
    '✗ [execute · run_command] npm test — ENOENT: missing script',
    '',
    'Plan (1/2):',
    '- [x] Check mapper',
    '- [~] Run tests',
    '',
    'Plan:',
    'All tasks done.',
    '',
    'Ready to reply.',
  ].join('\n'))
})

test('EventMapper ignores tool and plan updates when showToolUpdates is false', () => {
  const mapper = new EventMapper({ showToolUpdates: false })
  assert.deepEqual(mapper.update({
    sessionUpdate: 'tool_call',
    toolCallId: 't1',
    kind: 'execute',
    name: 'run_command',
    title: 'ls',
    status: 'in_progress',
  }), [])
  assert.deepEqual(mapper.update({
    sessionUpdate: 'plan',
    entries: [{ content: 'Step 1', priority: 'high', status: 'pending' }],
  }), [])
  const thought = mapper.update({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Thinking only.' },
  })
  assert.equal(thought.length, 2)
  assert.equal(mapper.end().length, 1)
})
