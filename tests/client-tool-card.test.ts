import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test, type TestContext } from 'node:test'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { act, createElement as h, type ComponentProps, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import type { ToolCallCard } from '../src/client/timeline-cards.tsx'
import type { AntigravityToolCallRecord } from '../src/shared/types.ts'

type CardProps = ComponentProps<typeof ToolCallCard>
const require = createRequire(import.meta.url)
const bundle = readFileSync(process.env.AGY_CLIENT_TEST_BUNDLE ?? new URL('../lib/client.js', import.meta.url), 'utf8')
const kind = 'antigravity/tool-call'
const record: AntigravityToolCallRecord = {
  toolCallId: 'call-1', turn: 1, step: 1, updatedAt: 1, title: 'Recorded title', kind: 'other', status: 'completed',
}

async function fixture(testContext: TestContext, language: 'en' | 'zh' = 'en') {
  const dom = new JSDOM('<div id="root"></div>')
  const { document } = dom.window
  const globals = { document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const root = createRoot(document.getElementById('root')!)
  const cleanups: Array<() => void> = []
  testContext.after(async () => {
    await act(async () => root.unmount())
    for (const cleanup of cleanups.reverse()) cleanup()
    dom.window.close()
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const slots = new Map<string, ComponentType<CardProps>>()
  let values: Record<string, string> = {}
  const copied: string[] = []
  let clipboardDenied = false
  vm.runInNewContext(bundle, {
    document,
    navigator: { clipboard: { async writeText(value: string) {
      if (clipboardDenied) throw new Error('clipboard denied')
      copied.push(value)
    } } },
    window: { __ModuleLoader__: { load(entry: { factory: (require: (id: string) => unknown) => { apply: (ctx: object) => void } }) {
      const client = entry.factory(id => {
        assert.ok(!id.startsWith('@deepseek-ai/'), `unexpected runtime client package: ${id}`)
        return require(id)
      })
      client.apply({
        locale: { register(_ns: string, dictionaries: Record<typeof language, Record<string, string>>) {
          values = dictionaries[language]
          return () => { values = {} }
        } },
        slots: { register({ key }: { key?: string }, component: ComponentType<CardProps>) {
          if (key) slots.set(key, component)
          return () => { if (key) slots.delete(key) }
        } },
        effect(register: () => () => void) { cleanups.push(register()) },
      })
    } } },
  })
  const Card = slots.get(kind)
  assert.ok(Card, 'tool card is routed through the conversation node slot')
  const query = (selector: string) => document.querySelector<HTMLElement>(selector)
  function get(selector: string) {
    const element = query(selector)
    assert.ok(element, `missing ${selector}`)
    return element
  }
  return {
    query, get,
    async render(fields: Partial<AntigravityToolCallRecord>, {
      localized = true, location, closed, renderObservedTool,
    }: { localized?: boolean; location?: CardProps['node']['location']; closed?: boolean;
      renderObservedTool?: CardProps['renderObservedTool'] } = {}) {
      const t: CardProps['t'] = localized
        ? (key, params) => (values[key] ?? key).replace(/\{(\w+)\}/g, (_, token: string) => String(params?.[token] ?? `{${token}}`))
        : undefined
      await act(async () => root.render(h(Card, { node: { id: record.toolCallId, kind, location, data: { ...record, ...fields } },
        t, closed, renderObservedTool })))
    },
    row: () => get('.agy-tool-row'),
    rowHeight: () => dom.window.getComputedStyle(get('.agy-tool-row')).height,
    controlledBody: () => document.getElementById(get('.agy-tool-row').getAttribute('aria-controls') ?? ''),
    focused: () => document.activeElement,
    copied,
    denyClipboard() { clipboardDenied = true },
    buttons: (selector: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(selector)),
    async toggle() { await act(async () => get('.agy-tool-row').click()) },
    sections: () => Array.from(document.querySelectorAll('.agy-tool-io-section'), section =>
      [section.querySelector('span')!.textContent, section.querySelector('pre')!.textContent]),
  }
}

test('Bash, TypeScript and MCP receipts go to the native renderer; no native match falls back', async t => {
  const f = await fixture(t)
  const seen: Array<Parameters<NonNullable<CardProps['renderObservedTool']>>[0]> = []
  const renderObservedTool: CardProps['renderObservedTool'] = receipt => {
    seen.push(JSON.parse(JSON.stringify(receipt)))
    return h('span', { 'data-native-row': receipt.toolName })
  }
  await f.render({ toolName: 'run_command', kind: 'execute', input: { CommandLine: 'pwd', cwd: '/tmp' }, output: '/tmp', exitCode: 0 }, { renderObservedTool })
  assert.equal(f.get('[data-native-row]').dataset.nativeRow, 'bash')
  assert.deepEqual(seen[0], { toolName: 'bash', state: 'completed', args: { command: 'pwd', workdir: '/tmp', description: record.title }, output: '/tmp', exitCode: 0 })
  await f.render({ toolName: 'run_code', input: { code: '1 + 2', lang: 'typescript' }, output: '3' }, { renderObservedTool })
  assert.equal(f.get('[data-native-row]').dataset.nativeRow, 'run_code')
  await f.render({ mcpServer: 'docs', toolName: 'list', input: { limit: 5 }, output: '[]' }, { renderObservedTool })
  assert.deepEqual(seen.at(-1), { toolName: 'mcp__docs__list', state: 'completed', args: { limit: 5 }, output: '[]' })
  await f.render({ toolName: 'run_code', input: { code: 'print(1)', lang: 'python' } }, { renderObservedTool })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'code')
  await f.render({ toolName: 'run_command', input: { command: 'pwd' }, output: '/tmp', outputTruncated: true }, { renderObservedTool })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'shell')
  await f.render({ toolName: 'run_command', input: { command: 'pwd' }, output: '/tmp' }, { renderObservedTool })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'shell', 'unknown exits must not use Bash’s native failed state')
  assert.equal(seen.length, 3)
})

test('the DSH Team bridge renders as the NATIVE team_task_* row, not a generic MCP row', async t => {
  const f = await fixture(t)
  const seen: Array<Parameters<NonNullable<CardProps['renderObservedTool']>>[0]> = []
  const renderObservedTool: CardProps['renderObservedTool'] = receipt => {
    seen.push(JSON.parse(JSON.stringify(receipt)))
    return h('span', { 'data-native-row': receipt.toolName })
  }
  const result = JSON.stringify({ id: 'task-1', revision: 2, subject: 'Wire the quota card', status: 'in_progress' })
  // The bridge reports the tool under its own server, and some ACP brokers
  // report only the wire name — both must land on the native Team renderer.
  await f.render({ mcpServer: 'dsh-team-tasks', toolName: 'team_task_get', input: { task_id: 'task-1' }, output: result }, { renderObservedTool })
  assert.equal(f.get('[data-native-row]').dataset.nativeRow, 'team_task_get')
  assert.deepEqual(seen.at(-1), { toolName: 'team_task_get', state: 'completed', args: { task_id: 'task-1' }, output: result })
  await f.render({ toolName: 'mcp__dsh-team-tasks__team_task_update', input: { task_id: 'task-1', expected_revision: 2, action: 'complete' }, output: result }, { renderObservedTool })
  assert.equal(f.get('[data-native-row]').dataset.nativeRow, 'team_task_update')
  await f.render({ mcpServer: 'dsh-team-tasks', toolName: 'team_task_list', output: JSON.stringify({ tasks: [] }) }, { renderObservedTool })
  assert.equal(f.get('[data-native-row]').dataset.nativeRow, 'team_task_list')
  await f.render({ mcpServer: 'dsh-team-tasks', toolName: 'team_task_create', input: { subject: 'x', description: 'y' }, output: result }, { renderObservedTool })
  assert.equal(f.get('[data-native-row]').dataset.nativeRow, 'team_task_create', 'a created task renders as a native task row too')
  // Anything else on that bridge, and the same name on ANOTHER server, stays a
  // normal MCP row: the native renderer would mis-parse a different payload.
  await f.render({ mcpServer: 'dsh-team-tasks', toolName: 'unknown_tool', output: '{}' }, { renderObservedTool })
  assert.equal(f.get('[data-native-row]').dataset.nativeRow, 'mcp__dsh-team-tasks__unknown_tool')
  await f.render({ mcpServer: 'other', toolName: 'team_task_get', output: result }, { renderObservedTool })
  assert.equal(f.get('[data-native-row]').dataset.nativeRow, 'mcp__other__team_task_get')
  // A failed Team call keeps real information instead of a native failed state
  // the adapter cannot prove from the ACP payload.
  await f.render({ mcpServer: 'dsh-team-tasks', toolName: 'team_task_get', status: 'failed', error: 'boom', output: result }, { renderObservedTool })
  assert.ok(!f.query('[data-native-row]'), 'a failed Team call falls back to the recorded card')
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'team')
})

test('open and focused native tool keeps its disclosure when a richer result needs the fallback', async t => {
  const f = await fixture(t)
  const renderObservedTool: CardProps['renderObservedTool'] = (_receipt, disclosure) => h('button', {
    type: 'button', 'data-native-row': '', 'aria-expanded': disclosure.expanded, onClick: disclosure.toggle,
  }, 'Native Bash')
  const tool = { toolName: 'run_command', input: { command: 'pwd' } }
  await f.render({ ...tool, status: 'in_progress' }, { renderObservedTool })
  const native = f.buttons('[data-native-row]')[0]!
  native.focus()
  await act(async () => native.click())
  assert.equal(native.getAttribute('aria-expanded'), 'true')
  await f.render({ ...tool, status: 'completed', output: '/tmp', outputTruncated: true }, { renderObservedTool })
  assert.equal(f.row().getAttribute('aria-expanded'), 'true')
  assert.equal(f.get('.agy-tool-terminal-output').textContent, '/tmp')
  assert.equal(f.focused(), f.row())
})

test('shell row stays collapsed by default and receives only recorded command, working dir, ANSI and exit code', async t => {
  const f = await fixture(t, 'zh')
  const shell = { toolName: 'run_command', kind: 'execute', input: { CommandLine: 'printf hi', cwd: './work', description: 'extra' } }
  await f.render({ ...shell, status: 'in_progress' })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'shell')
  assert.equal(f.row().tagName, 'BUTTON')
  assert.equal(f.rowHeight(), '24px')
  assert.ok(f.query('.agy-tool-chevron'), 'disclosure has a visible affordance without hover')
  assert.equal(f.row().getAttribute('aria-expanded'), 'false')
  assert.equal(f.row().dataset.active, 'true')
  assert.match(f.row().textContent!, /运行命令.*运行中/)
  assert.equal(f.query('[data-terminal]'), null)
  await f.toggle()
  const terminal = () => f.get('[data-terminal]')
  assert.ok(f.controlledBody()?.contains(terminal()), 'expanded button names its actual disclosure target')
  assert.equal(terminal().dataset.running, 'true')
  assert.equal(f.get('.agy-tool-command code').textContent, 'printf hi')
  assert.equal(f.get('.agy-tool-prompt').textContent, './work $ ')
  assert.equal(f.query('.agy-tool-note'), null)
  assert.deepEqual(f.sections(), [['输入', '{\n  "description": "extra"\n}']])
  const copy = f.get('[data-terminal] button')
  copy.focus()
  await f.render({ ...shell, status: 'completed' })
  assert.equal(f.get('.agy-tool-output-empty').textContent, '未报告输出')
  assert.equal(f.focused(), copy, 'settling without output does not replace the focused terminal')
  const recorded = '\u001b[31mactual text\u001b[0m!\u001b[2K\u001b]8;;https://invalid.example\u0007'
  await f.render({ ...shell, output: recorded, exitCode: 7, outputTruncated: true })
  assert.equal(f.row().getAttribute('aria-expanded'), 'true', 'same row retains expansion on settle')
  assert.equal(f.row().dataset.active, 'false')
  assert.equal(f.get('.agy-tool-terminal-output').textContent, 'actual text!')
  assert.equal(f.get('[data-ansi-color="1"]').textContent, 'actual text')
  const [commandCopy, outputCopy] = f.buttons('[data-terminal] button')
  assert.equal(commandCopy?.textContent, '复制命令')
  assert.equal(outputCopy?.textContent, '复制输出')
  await act(async () => { commandCopy?.click(); outputCopy?.click() })
  assert.deepEqual(f.copied, ['printf hi', 'actual text!'])
  f.denyClipboard()
  await act(async () => outputCopy?.click())
  assert.equal(outputCopy?.textContent, '复制失败')
  assert.equal(f.query('a'), null, 'terminal control sequences do not create clickable links')
  assert.match(f.row().textContent!, /退出码：7/)
  assert.equal(f.get('.agy-tool-note').textContent, '输出已截断。')
  await f.toggle()
  assert.equal(f.query('[data-terminal]'), null)
})

test('run_code uses real, unmodified source and an optional language, never output or descriptions as source', async t => {
  const f = await fixture(t)
  const source = 'print("<b>test</b>")\n'
  await f.render({ toolName: 'run_code', kind: 'execute', input: { code: source, language: 'python3' }, output: 'result' })
  assert.match(f.row().textContent!, /^Run code/)
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'code')
  await f.toggle()
  assert.equal(f.get('[data-code] code').textContent, source)
  assert.equal(f.get('[data-code]').dataset.lang, 'python3')
  assert.equal(f.get('[data-code] button').textContent, 'Copy')
  assert.deepEqual(f.sections(), [['OUT', 'result']])
  await f.render({ toolName: 'run_code', input: { code: 'raw source without a language' } })
  assert.equal(f.get('[data-code]').dataset.lang, undefined)
  await f.render({ toolName: 'run_code', input: { description: 'Use python' }, output: source })
  assert.equal(f.query('[data-code]'), null)
  assert.deepEqual(f.sections(), [['IN', '{\n  "description": "Use python"\n}'], ['OUT', source]])
})

test('MCP identity uses explicit server or an exact wire identifier; shell/code-like arguments stay in IN and OUT', async t => {
  const f = await fixture(t)
  await f.render({ mcpServer: 'explicit', toolName: 'mcp__wire_server__read_doc', title: 'Fetch doc', kind: 'execute',
    input: { command: '<img src=x onerror=alert(1)>', code: 'opaque', open: false }, output: '{"result":"ok"}' })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'mcp')
  assert.match(f.row().textContent!, /MCP.*explicit \/ read_doc · Fetch doc/)
  await f.toggle()
  assert.equal(f.query('[data-terminal]'), null)
  assert.equal(f.query('[data-code]'), null)
  assert.equal(f.query('img'), null)
  assert.deepEqual(f.sections(), [['IN', '{\n  "command": "<img src=x onerror=alert(1)>",\n  "code": "opaque",\n  "open": false\n}'], ['OUT', '{"result":"ok"}']])
  await f.render({ title: 'mcp__old_server__tool_name', output: 'recorded' })
  assert.match(f.row().textContent!, /MCP.*old_server \/ tool_name/)
  assert.deepEqual(f.sections(), [['OUT', 'recorded']])
  await f.render({ title: 'mcp__old_server__tool_name', toolName: 'explicit_non_mcp', output: 'recorded' })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'generic', 'an explicit identity beats the legacy title')
})

test('legacy execute classification uses typed fields, not prose, and never guesses shell data', async t => {
  const f = await fixture(t)
  await f.render({ title: 'run_command', kind: 'execute', output: 'captured text', exitCode: 0 })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'shell')
  await f.toggle()
  assert.equal(f.query('[data-terminal]'), null, 'title alone is never a command')
  assert.deepEqual(f.sections(), [['OUT', 'captured text']])
  assert.equal(f.get('.agy-tool-note').textContent, 'Exit code: 0')
  await f.render({ kind: 'execute', input: { commandLine: 'pwd' }, exitCode: 0 })
  assert.equal(f.get('.agy-tool-command code').textContent, 'pwd')
  assert.equal(f.get('.agy-tool-prompt').textContent, '$ ')
  assert.equal(f.get('.agy-tool-output-empty').textContent, 'Output not reported')
  await f.render({ title: 'maybe mcp__a__b or run_code', kind: 'execute', input: { command: 'pwd', code: 'foo' } })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'generic', 'ambiguous typed fields do not pick a specialized view')
  await f.render({ title: 'mcp__missing_delimiter', input: { command: 'pwd' } })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'generic', 'lookalike wire name is not MCP')
})

test('old failed, file and diff data remains inspectable; quiet rows do not invent a disclosure', async t => {
  const f = await fixture(t)
  await f.render({ kind: 'edit', status: 'failed', title: 'Edit file', error: 'denied\nrecorded detail',
    locations: [{ path: 'test.txt', line: 0 }], diff: { path: 'test.txt', oldText: 'before', newText: '' } }, { localized: false })
  assert.equal(f.get('[data-glyph]').dataset.glyph, 'edit')
  assert.equal(f.row().getAttribute('aria-expanded'), 'false')
  assert.match(f.row().textContent!, /Failed.*denied/)
  assert.equal(f.query('.agy-tool-diff'), null)
  await f.toggle()
  assert.equal(f.get('ul[aria-label="File locations"] li').textContent, 'test.txt:0')
  assert.deepEqual(f.sections(), [['Before', 'before'], ['After', ''], ['Error', 'denied\nrecorded detail']])
  await f.render({ diff: { unified: '@@\n-before\n+after' } })
  assert.equal(f.get('[data-code]').dataset.lang, 'diff')
  assert.equal(f.get('[data-code] code').textContent, '@@\n-before\n+after')
  assert.equal(f.get('[data-change="remove"]').textContent, '-before\n')
  assert.equal(f.get('[data-change="add"]').textContent, '+after')
  await f.render({ diff: { path: 'test.txt', oldText: 'only prior content' } })
  assert.equal(f.query('[data-change]'), null, 'missing side must not synthesize a removal')
  assert.deepEqual(f.sections(), [['Before', 'only prior content']])
  await f.render({ status: 'pending' })
  assert.equal(f.row().dataset.active, 'true')
  assert.equal(f.row().tagName, 'DIV')
  assert.equal(f.row().getAttribute('aria-expanded'), null)
  assert.equal(f.query('.agy-tool-body'), null)
  await f.render({ status: 'cancelled' })
  assert.equal(f.get('[data-agy-card]').dataset.state, 'stopped')
  assert.equal(f.row().dataset.active, 'false')
  assert.match(f.row().textContent!, /Cancelled/)
})

test('a closed step or turn does not imply success for unfinished ACP records', async t => {
  const f = await fixture(t, 'zh')
  const data = { get: () => undefined, source: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }) }
  const step = { turn: 1, step: 1, status: 'closed' as const, start: undefined, end: undefined, data }
  const turn = { turn: 1, status: 'open' as const, start: undefined, end: undefined, steps: [step], data }
  await f.render({ status: 'in_progress', output: 'partial' }, { location: { kind: 'step', step, turn } })
  assert.equal(f.row().dataset.active, 'false')
  assert.equal(f.get('[data-agy-card]').dataset.state, 'unreported')
  assert.match(f.row().textContent!, /结果未报告/)
  assert.doesNotMatch(f.row().textContent!, /运行中|已完成/)
  await f.toggle()
  assert.deepEqual(f.sections(), [['输出', 'partial']])
  await f.render({ status: 'pending' }, { closed: true, localized: false })
  assert.match(f.row().textContent!, /Outcome unreported/)
  await f.render({ status: 'pending' }, { location: { kind: 'turn', turn: { ...turn, status: 'closed' } } })
  assert.equal(f.row().dataset.active, 'false')
  await f.render({ status: 'failed' }, { closed: true })
  assert.equal(f.get('[data-agy-card]').dataset.state, 'error')
  assert.equal(f.get('.agy-tool-state').textContent, '失败')
  assert.doesNotMatch(f.row().textContent!, /结果未报告/)
})
