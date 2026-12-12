import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test, type TestContext } from 'node:test'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { act, createElement as h, type ComponentProps, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import type { QuestionCard } from '../src/client/timeline-cards.tsx'
import type { AntigravityQuestionRecord } from '../src/shared/types.ts'

type CardProps = ComponentProps<typeof QuestionCard>
const require = createRequire(import.meta.url)
const bundle = readFileSync(process.env.AGY_CLIENT_TEST_BUNDLE ?? new URL('../lib/client.js', import.meta.url), 'utf8')
const kind = 'antigravity/question'

const record: AntigravityQuestionRecord = {
  turn: 2,
  step: 1,
  at: 1,
  message: 'The agent has 3 questions.',
  questions: [
    { id: 'q1', question: '这个仓库计划使用什么技术栈？', options: ['TypeScript', 'Python', 'Go'], answered: true },
    { id: 'q2', question: '是否需要同时编写测试？', options: ['是', '否'], answered: false },
  ],
  content: { q1: '2' },
  declined: false,
  updatedAt: 1,
}

async function fixture(testContext: TestContext) {
  const dom = new JSDOM('<div id="root"></div>')
  const { document } = dom.window
  const globals = { document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const root = createRoot(document.getElementById('root')!)
  testContext.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const slots = new Map<string, ComponentType<CardProps>>()
  vm.runInNewContext(bundle, {
    document,
    navigator: { clipboard: { async writeText() {} } },
    window: { __ModuleLoader__: { load(entry: { factory: (require: (id: string) => unknown) => { apply: (ctx: object) => void } }) {
      const client = entry.factory(id => require(id))
      client.apply({
        locale: { register() { return () => {} } },
        slots: { register({ key }: { key?: string }, component: ComponentType<CardProps>) {
          if (key) slots.set(key, component)
          return () => { if (key) slots.delete(key) }
        } },
        effect(register: () => () => void) { register() },
      })
    } } },
  })
  const Card = slots.get(kind)
  assert.ok(Card, 'the question round trip is routed through the conversation node slot')
  return {
    query: (selector: string) => document.querySelector<HTMLElement>(selector),
    async render(fields: Partial<AntigravityQuestionRecord>) {
      await act(async () => root.render(h(Card, {
        node: { id: 'q', kind, data: { ...record, ...fields } },
        t: (key: string) => key,
      })))
    },
  }
}

test('the question card shows the questions, the options agy offered, and the ACP content', async t => {
  const f = await fixture(t)
  await f.render({})

  const card = f.query('[data-agy-card="question"]')
  assert.ok(card, 'question card renders')
  assert.equal(card.dataset.status, 'completed')
  // Both questions, with the choice answer marked and the skipped one not.
  assert.match(card.textContent ?? '', /1\/2/)
  assert.match(card.textContent ?? '', /TypeScript · Python · Go/)
  assert.match(card.textContent ?? '', /✓ .*这个仓库计划使用什么技术栈/)
  assert.match(card.textContent ?? '', /○ .*是否需要同时编写测试/)
  // The exact content returned to agy over ACP must be visible, because that is
  // the only thing agy actually consumes.
  assert.match(f.query('.agy-pre-question-content')?.textContent ?? '', /"q1":"2"/)
})

test('a declined round trip says why instead of pretending an empty form was sent', async t => {
  const f = await fixture(t)
  await f.render({ declined: true, reason: 'every question was skipped', content: undefined })
  const card = f.query('[data-agy-card="question"]')
  assert.ok(card)
  assert.equal(card.dataset.status, 'declined')
  assert.match(card.textContent ?? '', /every question was skipped/)
  assert.equal(f.query('.agy-pre-question-content'), null)
})
