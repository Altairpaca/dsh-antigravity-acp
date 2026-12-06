import React, { useEffect, useState } from 'react'
import { ACP_MODES, type AcpMode } from '../shared/constants.ts'
import type { McpGatewaySelection, McpGatewayToolInfo, PromptAppendPreview } from '../shared/types.ts'

export interface PreSessionPanelProps {
  readonly sessionId?: string
  readonly t?: (key: string) => string
}

/**
 * Pre-session Antigravity configuration panel mounted on `conversation.hero.options`:
 * 1. MCP Gateway tool selection (defaults to `@restregular/dsh-memory` read-only tools;
 *    write operations default OFF and display an explicit DSH approval requirement badge).
 * 2. Live preview of `_meta.antigravity.systemPrompt.append` (showing included vs excluded sections).
 * 3. Initial ACP mode selector (`default` | `accept-edits` | `plan`).
 */
export function PreSessionPanel({ sessionId }: PreSessionPanelProps) {
  const [tools, setTools] = useState<McpGatewayToolInfo[]>([])
  const [selection, setSelection] = useState<McpGatewaySelection>({
    enabledTools: [],
    allowWriteTools: false,
    enabledPlugins: ['dsh-memory'],
  })
  const [preview, setPreview] = useState<PromptAppendPreview | null>(null)
  const [showPreview, setShowPreview] = useState(false)
  const [mode, setMode] = useState<AcpMode>('default')
  const [status, setStatus] = useState<string>('')

  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''

  useEffect(() => {
    let active = true
    void Promise.all([
      fetch(`/plugins/antigravity/mcp-tools${qs}`).then(r => (r.ok ? r.json() : null)),
      fetch(`/plugins/antigravity/prompt-preview${qs}`).then(r => (r.ok ? r.json() : null)),
    ])
      .then(([toolData, previewData]) => {
        if (!active) return
        if (toolData?.tools) {
          setTools(toolData.tools)
          setSelection(toolData.selection)
        }
        if (previewData) {
          setPreview(previewData)
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [qs])

  const persistSelection = async (next: McpGatewaySelection) => {
    setSelection(next)
    if (!sessionId) return
    try {
      await fetch('/plugins/antigravity/mcp-selection', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, ...next }),
      })
      const refreshed = await fetch(`/plugins/antigravity/prompt-preview${qs}`).then(r => (r.ok ? r.json() : null))
      if (refreshed) setPreview(refreshed)
      setStatus('Saved')
    } catch {
      setStatus('Save failed')
    }
  }

  const toggleTool = (tool: McpGatewayToolInfo) => {
    const enabled = new Set(selection.enabledTools)
    if (enabled.has(tool.name)) enabled.delete(tool.name)
    else enabled.add(tool.name)
    void persistSelection({ ...selection, enabledTools: [...enabled] })
  }

  const toggleWriteOps = (allow: boolean) => {
    const filteredTools = allow
      ? selection.enabledTools
      : selection.enabledTools.filter(name => tools.find(t => t.name === name)?.access !== 'write')
    void persistSelection({
      ...selection,
      allowWriteTools: allow,
      enabledTools: filteredTools,
    })
  }

  const changeMode = async (nextMode: AcpMode) => {
    setMode(nextMode)
    if (!sessionId) return
    await fetch('/plugins/antigravity/mode', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, mode: nextMode }),
    }).catch(() => {})
  }

  return (
    <div className="agy-panel" data-agy-panel="pre-session">
      <div className="agy-panel-row">
        <strong>Antigravity Pre-Session Passthrough</strong>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
          <span>Mode:</span>
          <select value={mode} onChange={e => void changeMode(e.target.value as AcpMode)}>
            {ACP_MODES.map(m => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
      </div>

      {tools.length > 0 && (
        <div>
          <div className="agy-panel-row" style={{ marginBottom: 6 }}>
            <span className="agy-card-meta">MCP Gateway Tools (read-only by default)</span>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={selection.allowWriteTools}
                onChange={e => toggleWriteOps(e.target.checked)}
              />
              <span>Allow write tools (DSH approval required)</span>
            </label>
          </div>
          <div className="agy-checkbox-list">
            {tools
              .filter(t => t.access === 'read' || selection.allowWriteTools)
              .map(tool => (
                <label key={tool.name} className="agy-checkbox-item">
                  <input
                    type="checkbox"
                    checked={selection.enabledTools.includes(tool.name)}
                    onChange={() => toggleTool(tool)}
                  />
                  <span>
                    <strong>{tool.name}</strong>{' '}
                    <span className="agy-badge agy-badge-pending">{tool.source}</span>{' '}
                    {tool.access === 'write' && (
                      <span className="agy-badge agy-badge-failed">write · approval</span>
                    )}
                    {tool.description ? ` — ${tool.description}` : ''}
                  </span>
                </label>
              ))}
          </div>
        </div>
      )}

      {preview && (
        <div>
          <button
            type="button"
            className="agy-card-header"
            style={{ padding: '4px 0' }}
            onClick={() => setShowPreview(v => !v)}
          >
            <span className="agy-card-title">
              System Prompt Append Preview ({preview.totalChars} chars
              {preview.presetId ? ` · preset: ${preview.presetId}` : ''})
            </span>
            <span className="agy-card-meta">{showPreview ? '▾' : '▸'}</span>
          </button>
          {showPreview && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {preview.sections.map(sec => (
                <div key={sec.name} style={{ fontSize: 11 }}>
                  <span className={sec.included ? 'agy-badge agy-badge-completed' : 'agy-badge agy-badge-pending'}>
                    {sec.included ? 'included' : 'filtered'}
                  </span>{' '}
                  <strong>{sec.name}</strong> ({sec.reason})
                </div>
              ))}
              <pre className="agy-pre">{preview.appendText || '(No appendable sections)'}</pre>
            </div>
          )}
        </div>
      )}

      {status && <div className="agy-card-meta">{status}</div>}
    </div>
  )
}
