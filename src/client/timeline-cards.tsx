import React, { useState } from 'react'
import type {
  AntigravityCommandRecord,
  AntigravityPlanRecord,
  AntigravitySubagentRecord,
  AntigravityToolCallRecord,
} from '../shared/types.ts'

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

export function ToolCallCard({ node }: ChatNodeComponentProps<AntigravityToolCallRecord>) {
  const data = node.data
  const [expanded, setExpanded] = useState(
    data.status === 'failed' || Boolean(data.diff),
  )

  return (
    <div className="agy-card" data-agy-card="tool-call" data-status={data.status}>
      <button
        type="button"
        className="agy-card-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
      >
        <span className={statusBadgeClass(data.status)}>{data.status}</span>
        <span className="agy-card-title">{data.title}</span>
        <span className="agy-card-meta">{data.kind}</span>
        <span className="agy-card-meta">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="agy-card-body">
          {data.locations && data.locations.length > 0 && (
            <div className="agy-locations">
              {data.locations.map((loc, idx) => (
                <span key={`${loc.path}:${loc.line ?? idx}`} className="agy-loc-pill">
                  {loc.line ? `${loc.path}:${loc.line}` : loc.path}
                </span>
              ))}
            </div>
          )}
          {data.diff && (
            <div className="agy-diff">
              {data.diff.path && <div className="agy-loc-pill">{data.diff.path}</div>}
              {data.diff.oldText !== undefined && (
                <div className="agy-diff-del">- {data.diff.oldText}</div>
              )}
              {data.diff.newText !== undefined && (
                <div className="agy-diff-add">+ {data.diff.newText}</div>
              )}
              {data.diff.unified && <pre className="agy-pre">{data.diff.unified}</pre>}
            </div>
          )}
          {data.output && <pre className="agy-pre">{data.output}</pre>}
          {data.error && <pre className="agy-pre">{data.error}</pre>}
          {data.exitCode !== undefined && (
            <div className="agy-card-meta">Exit code: {data.exitCode}</div>
          )}
        </div>
      )}
    </div>
  )
}

export function PlanCard({ node }: ChatNodeComponentProps<AntigravityPlanRecord>) {
  const data = node.data
  const total = data.entries.length
  const completed = data.entries.filter(e => e.status === 'completed').length
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0
  const [expanded, setExpanded] = useState(true)

  return (
    <div className="agy-card" data-agy-card="plan">
      <button
        type="button"
        className="agy-card-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
      >
        <span className="agy-badge agy-badge-running">PLAN</span>
        <span className="agy-card-title">
          Execution Plan ({completed}/{total})
        </span>
        <span className="agy-card-meta">{pct}%</span>
        <span className="agy-card-meta">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="agy-card-body">
          <div className="agy-progress-track">
            <div className="agy-progress-bar" style={{ width: `${pct}%` }} />
          </div>
          <ul className="agy-plan-list">
            {data.entries.map((entry, idx) => {
              const icon = entry.status === 'completed' ? '✓' : entry.status === 'in_progress' ? '●' : '○'
              return (
                <li key={entry.id ?? idx} className="agy-plan-item">
                  <span>{icon}</span>
                  <span>{entry.content}</span>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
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
