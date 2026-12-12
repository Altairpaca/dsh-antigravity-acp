import React, { useState } from 'react'
import type {
  AntigravityCommandRecord,
  AntigravityQuestionRecord,
  AntigravitySubagentRecord,
} from '../shared/types.ts'

export { ToolCallCard } from './tool-call-card.tsx'

export interface ChatNodeComponentProps<TData = unknown> {
  readonly node: {
    readonly id: string
    readonly kind: string
    readonly data: TData
  }
  readonly t?: (key: string, params?: Record<string, unknown>) => string
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'completed':
      return 'agy-badge agy-badge-completed'
    case 'failed':
    case 'aborted':
    case 'cancelled':
      return 'agy-badge agy-badge-failed'
    case 'in_progress':
    case 'running':
      return 'agy-badge agy-badge-running'
    default:
      return 'agy-badge agy-badge-pending'
  }
}

export function SubagentCard({ node }: ChatNodeComponentProps<AntigravitySubagentRecord>) {
  const data = node.data
  const [expanded, setExpanded] = useState(Boolean(data.summary || data.error))

  return (
    <div className="agy-card" data-agy-card="subagent" data-status={data.status}>
      <button
        type="button"
        className="agy-card-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
      >
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
        <span className="agy-card-title">
          Subagent{data.role ? ` (${data.role})` : ''}: {data.route ?? data.provider ?? data.runId}
        </span>
        {data.mode && <span className="agy-card-meta">{data.mode}</span>}
        <span className="agy-card-meta">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="agy-card-body">
          {data.summary && <pre className="agy-pre">{data.summary}</pre>}
          {data.error && <pre className="agy-pre">{data.error}</pre>}
        </div>
      )}
    </div>
  )
}

export function CommandCard({ node }: ChatNodeComponentProps<AntigravityCommandRecord>) {
  const data = node.data
  return (
    <div className="agy-card" data-agy-card="command" data-status={data.status}>
      <div className="agy-card-header">
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
        <span className="agy-card-title">
          {data.command}
          {data.args ? ` ${data.args}` : ''}
        </span>
        {data.silent && <span className="agy-card-meta">silent</span>}
      </div>
      {(data.summary || data.error) && (
        <div className="agy-card-body">
          {data.summary && <div>{data.summary}</div>}
          {data.error && <pre className="agy-pre">{data.error}</pre>}
        </div>
      )}
    </div>
  )
}

export function FailedReasoningCard({ node }: ChatNodeComponentProps<{ reasoning?: string; error?: string }>) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="agy-card" data-agy-card="failed-reasoning">
      <button
        type="button"
        className="agy-card-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
      >
        <span className="agy-badge agy-badge-failed">INTERRUPTED</span>
        <span className="agy-card-title">Antigravity partial reasoning</span>
        <span className="agy-card-meta">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="agy-card-body">
          {node.data.reasoning && <pre className="agy-pre">{node.data.reasoning}</pre>}
          {node.data.error && <pre className="agy-pre">{node.data.error}</pre>}
        </div>
      )}
    </div>
  )
}

/**
 * One agy `ask_question` round trip. Answers the two questions the raw
 * transcript cannot: which options agy offered, and what DSH actually returned
 * to it over ACP.
 */
export function QuestionCard({ node, t }: ChatNodeComponentProps<AntigravityQuestionRecord>) {
  const data = node.data
  const [expanded, setExpanded] = useState(true)
  const label = (key: string, fallback: string) => t?.(key) ?? fallback
  const total = data.questions.length
  const answered = data.questions.filter(question => question.answered).length
  const offered = data.questions.reduce((sum, question) => sum + question.options.length, 0)
  const declined = data.declined
  return (
    <div className="agy-card" data-agy-card="question" data-status={declined ? 'declined' : 'completed'}>
      <button
        type="button"
        className="agy-card-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
      >
        <span className={declined ? 'agy-badge agy-badge-pending' : 'agy-badge agy-badge-completed'}>
          {declined ? 'DECLINED' : 'QUESTION'}
        </span>
        <span className="agy-card-title">
          {label('questionTitle', 'AGY asked')} {total}
        </span>
        <span className="agy-card-meta">
          {answered}/{total} · {offered} {label('questionOptions', 'options')}
        </span>
        <span className="agy-card-meta">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="agy-card-body">
          {declined && data.reason && (
            <div className="agy-muted">{label('questionDeclined', 'Not returned to agy')}: {data.reason}</div>
          )}
          <ol className="agy-card-list">
            {data.questions.map(question => (
              <li key={question.id} data-question-id={question.id}>
                <div>
                  {question.answered ? '✓ ' : '○ '}
                  {question.question}
                  {question.multiSelect && <span className="agy-card-meta"> (multi)</span>}
                </div>
                {question.options.length > 0 && (
                  <div className="agy-card-meta">{question.options.join(' · ')}</div>
                )}
              </li>
            ))}
          </ol>
          {data.content && (
            <>
              <div className="agy-card-meta">{label('questionContent', 'Content returned to agy over ACP')}</div>
              <pre className="agy-pre agy-pre-question-content">{JSON.stringify(data.content)}</pre>
            </>
          )}
          {data.issues && data.issues.length > 0 && (
            <>
              <div className="agy-card-meta">{label('questionIssues', 'Not representable in the ACP schema')}</div>
              <pre className="agy-pre">{data.issues.join('\n')}</pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}
