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
