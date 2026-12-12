import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildElicitationContent,
  planElicitationQuestions,
  type ElicitationFormRequest,
} from '../src/host/elicitation.ts'

/**
 * The form `agy acp` 1.5.27 actually sends for its `ask_question` tool,
 * captured from a live session (`agy acp`, one prompt asking for 3 questions).
 * Keeping the capture verbatim is the point: the old mapping passed its tests
 * while the real payload produced 6 questions, no options and no answers.
 */
const AGY_ASK_FORM: ElicitationFormRequest = {
  message: 'The agent has 3 questions.',
  mode: 'form',
  requestedSchema: {
    type: 'object',
    properties: {
      q1: {
        type: 'string',
        title: '这个仓库计划使用什么技术栈？',
        oneOf: [
          { const: '1', title: '(Recommended) TypeScript / Node.js' },
          { const: '2', title: 'Python' },
          { const: '3', title: 'Go' },
          { const: '4', title: 'Rust' },
        ],
      },
      q1_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: 这个仓库计划使用什么技术栈？',
      },
      q2: {
        type: 'string',
        title: '是否需要同时编写测试？',
        oneOf: [
          { const: '1', title: '(Recommended) 是，编写单元测试' },
          { const: '2', title: '是，编写单元测试与集成测试' },
          { const: '3', title: '暂不编写测试' },
        ],
      },
      q2_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: 是否需要同时编写测试？',
      },
      q3: {
        type: 'string',
        title: '确认需求后，是否现在就开始修改代码？',
        oneOf: [
          { const: '1', title: '(Recommended) 先给出方案，确认后再动手改代码' },
          { const: '2', title: '回答后立即开始修改代码' },
          { const: '3', title: '仅做分析/设计，暂不修改代码' },
        ],
      },
      q3_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: 确认需求后，是否现在就开始修改代码？',
      },
    },
  },
}

describe('elicitation → DSH questions', () => {
  it('asks exactly the 3 questions agy asked, with the options it offered', () => {
    const plan = planElicitationQuestions(AGY_ASK_FORM)

    assert.deepEqual(plan.questions.map(question => question.id), ['q1', 'q2', 'q3'])
    assert.deepEqual(plan.questions.map(question => question.options?.length), [4, 3, 3])
    assert.deepEqual(
      plan.questions[0]!.options!.map(option => option.label),
      ['(Recommended) TypeScript / Node.js', 'Python', 'Go', 'Rust'],
    )
    // The form message is a count sentence, not a question: it must never be
    // asked back and must not be repeated as per-question context either.
    for (const question of plan.questions) {
      assert.ok(!question.question.includes('The agent has 3 questions'), question.question)
      assert.equal(question.detail, undefined)
    }
    // `q*_other` companions are transport for free text, not questions.
    assert.deepEqual(plan.notes, [])
    // Every question carries choices; none degrades to a bare text box.
    assert.deepEqual([...plan.freeFormOnly], [])
  })

  it('encodes answers back into the schema: const values, custom → *_other, skips absent', () => {
    const plan = planElicitationQuestions(AGY_ASK_FORM)
    const { content, issues } = buildElicitationContent(plan, [
      { id: 'q1', selected: ['Python'] },
      { id: 'q2', selected: [], custom: '只写冒烟测试' },
      { id: 'q3', selected: [] },
    ])

    // Labels are what the UI shows; agy only understands its `const` values.
    assert.deepEqual(content, { q1: '2', q2_other: '只写冒烟测试' })
    assert.deepEqual(issues, [])
  })

  it('sends a selected option plus free text when the user picked one and typed more', () => {
    const plan = planElicitationQuestions(AGY_ASK_FORM)
    const { content } = buildElicitationContent(plan, [
      { id: 'q1', selected: ['Go'], custom: '其实 Go 1.23' },
      { id: 'q2', selected: ['暂不编写测试'] },
      { id: 'q3', selected: ['回答后立即开始修改代码'] },
    ])
    assert.deepEqual(content, { q1: '3', q1_other: '其实 Go 1.23', q2: '3', q3: '2' })
  })

  it('drops keys agy never sent and reports the ones it cannot represent', () => {
    const plan = planElicitationQuestions(AGY_ASK_FORM)
    const { content, issues } = buildElicitationContent(plan, [
      { id: 'q1', selected: ['Kotlin'] },
      { id: 'nope', selected: ['x'] },
      { id: 'q2', selected: [], custom: '自由回答' },
    ])
    assert.deepEqual(content, { q1: 'Kotlin', q2_other: '自由回答' })
    assert.equal(issues.length, 2)
    assert.ok(issues.some(issue => issue.includes('"Kotlin"') && issue.includes('not an offered option')))
    assert.ok(issues.some(issue => issue.includes('unknown question "nope"')))
  })

  it('keeps a legacy `{id: value}` answer record working', () => {
    const plan = planElicitationQuestions({
      message: 'Please select deployment environment',
      requestedSchema: {
        type: 'object',
        properties: {
          env: { type: 'string', enum: ['staging', 'production'], description: 'Target environment' },
          confirm: { type: 'boolean', description: 'Confirm action' },
        },
      },
    })
    assert.deepEqual(plan.questions.map(question => question.id), ['env', 'confirm'])
    assert.deepEqual(plan.questions[0]!.options!.map(option => option.label), ['staging', 'production'])

    const { content, issues } = buildElicitationContent(plan, { env: 'production', confirm: 'true' })
    assert.deepEqual(content, { env: 'production', confirm: true })
    assert.deepEqual(issues, [])
  })

  it('keeps duplicate option labels distinguishable in both directions', () => {
    const plan = planElicitationQuestions({
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: {
          pick: {
            type: 'string',
            title: 'Which one?',
            oneOf: [{ const: 'a', title: 'Same' }, { const: 'b', title: 'Same' }],
          },
        },
      },
    })
    assert.deepEqual(plan.questions[0]!.options!.map(option => option.label), ['Same', 'Same (2)'])
    assert.deepEqual(
      buildElicitationContent(plan, [{ id: 'pick', selected: ['Same (2)'] }]).content,
      { pick: 'b' },
    )
  })

  it('supports multi-select properties', () => {
    const plan = planElicitationQuestions({
      message: 'Pick any',
      requestedSchema: {
        type: 'object',
        properties: {
          tags: {
            type: 'array',
            title: 'Which tags?',
            items: { oneOf: [{ const: 'x', title: 'X' }, { const: 'y', title: 'Y' }] },
          },
        },
      },
    })
    assert.equal(plan.questions[0]!.multiSelect, true)
    assert.deepEqual(
      buildElicitationContent(plan, [{ id: 'tags', selected: ['X', 'Y'] }]).content,
      { tags: ['x', 'y'] },
    )
  })

  it('falls back to one free-text question for a schema-less form', () => {
    const plan = planElicitationQuestions({ message: 'Approve connecting to example.com?' })
    assert.equal(plan.questions.length, 1)
    assert.equal(plan.questions[0]!.question, 'Approve connecting to example.com?')
    assert.deepEqual([...plan.freeFormOnly], ['response'])
    const { content } = buildElicitationContent(plan, { response: 'yes' })
    assert.deepEqual(content, { response: 'yes' })
  })
})
