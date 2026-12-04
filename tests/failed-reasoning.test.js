import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')

const slot = 'conversation.chat.node'
const location = { kind: 'step' }
const chunk = value => ({ type: 'chunk', time: 4, chunk: value })
const finish = kind => chunk({ type: 'finish', reason: { kind } })
const reasoning = (index, ...texts) => ({ type: 'reasoning-chunks', index, time0: 4, dt: texts.slice(1).map(() => 0), texts })

function fixture() {
  const definitions = []
  const slots = []
  const childScope = {
    uiConversation: { events: { register: def => definitions.push(def) } },
    slots: {
      inject(name, callback) { assert.equal(name, slot); callback() },
      register(binding, View) { slots.push({ binding, View }) },
    },
  }
  const React = { createElement: (tag, props, ...children) => ({ tag, props, children }) }
  let factory
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: entry => { factory = entry.factory } } } })
  factory(() => React).apply({
    configForms: { get: () => ({}) },
    locale: { bind: () => key => key === 'failedReasoning' ? 'Antigravity 中断前的思考' : key },
    effect: () => {},
    inject: (services, init) => {
      if (services.includes('uiConversation')) {
        assert.deepEqual([...services], ['uiConversation'])
        init(childScope)
      }
    },
  })
  const [route, attempt] = definitions
  assert.equal(definitions.length, 2)
  const [renderer] = slots
  assert.equal(slots.length, 1)
  assert.equal(renderer.binding.name, slot)
  assert.equal(renderer.binding.key, attempt.kind)
  function row(events, stream) {
    const event = { type: 'assistant/attempt', seq: 20, data: { stream } }
    const matched = attempt.match[event.type](event)
    const start = { event, location }
    const context = { start, key: `${attempt.kind}:${matched.id}`, id: matched.id }
    const previous = kind => {
      assert.equal(kind, route.kind)
      const head = events.filter(header => header.seq < event.seq).at(-1)
      if (head) return { state: route.start({}, { event: head }) }
    }
    return attempt.buildViewNode({ ...context, state: attempt.start(context, start, { previous }) })
  }
  return { row, View: renderer.View }
}

const header = (seq, provider) => ({ type: 'request/header', seq, data: { header: { config: { provider } } } })

test('render attributed failed reasoning as one collapsed process row', () => {
  const { row, View } = fixture()
  const node = row([header(1, 'antigravity-native')], [
    reasoning(0, 'first ', 'draft'),
    { type: 'text-chunks', index: 1, texts: ['model answer'] },
    { type: 'tool-call-chunks', index: 2, args: ['tool arguments'] },
    chunk({ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'first final' } }),
    reasoning(0, 'late delta'),
    reasoning(3, ' <img src=x>'),
    chunk({ type: 'reasoning-delta', index: 3, text: ' in reasoning' }),
    reasoning(4, '\n'),
    finish('error'),
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(node)), {
    key: 'antigravity-native/failed-reasoning:20',
    kind: 'antigravity-native/failed-reasoning', id: '20', target: 'chat',
    anchorSeq: 20, location, visibility: 'visible', groupTree: 'process',
    data: { blocks: ['first final', ' <img src=x> in reasoning'] },
  })
  const rendered = View({ node, locale: 'zh' })
  assert.equal(rendered.tag, 'details')
  assert.equal(rendered.children[0].children[0], 'Antigravity 中断前的思考')
  assert.equal(rendered.children[1][1].children[0], ' <img src=x> in reasoning')
})

test('require a preceding Antigravity request header and failure finish', () => {
  const { row } = fixture()
  const failed = [reasoning(0, 'partial'), finish('aborted')]
  assert.equal(row([], failed), null)
  assert.equal(row([header(22, 'antigravity-native')], failed), null)
  assert.equal(row([header(2, 'antigravity-native'), header(19, 'other')], failed), null)
  const route = [header(2, 'antigravity-native')]
  assert.equal(row(route, [reasoning(0, 'partial'), finish('stop')]), null)
  assert.equal(row(route, [reasoning(0, 'partial')]), null)
  assert.equal(row(route, [reasoning(0, ' \n '), finish('error')]), null)
  assert.deepEqual([...row(route, failed).data.blocks], ['partial'])
})
