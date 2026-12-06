import React, { useState } from 'react'
import { ACP_MODES, type AcpMode } from '../shared/constants.ts'

export interface RiskDialogProps {
  /** Uses `riskKey` instead of React's reserved `key` prop (fixing upstream bug). */
  readonly riskKey: 'autoApproveTools' | 'mcpGatewayAllowWrite' | 'allowNonLocalhost'
  readonly onConfirm: () => void
  readonly onCancel: () => void
}

const RISK_COPY: Record<RiskDialogProps['riskKey'], { title: string; body: string }> = {
  autoApproveTools: {
    title: 'Enable auto-approve for Antigravity tools?',
    body: 'Passes --dangerously-skip-permissions to agy acp so tool calls execute without per-call DSH approval prompts.',
  },
  mcpGatewayAllowWrite: {
    title: 'Allow write tools in MCP Gateway?',
    body: 'Enables privacy-sensitive write tools (such as memory_save / memory_forget). Every write invocation still requires explicit DSH approval confirmation.',
  },
  allowNonLocalhost: {
    title: 'Allow non-localhost DSH deployments?',
    body: 'Enables Antigravity ACP when DSH webServer binds to a non-loopback interface. Ensure your network boundary is trusted.',
  },
}

export function RiskDialog({ riskKey, onConfirm, onCancel }: RiskDialogProps) {
  const copy = RISK_COPY[riskKey]
  return (
    <div className="agy-panel" role="dialog" aria-modal="true" data-risk-dialog={riskKey}>
      <strong>{copy.title}</strong>
      <p style={{ margin: 0, fontSize: 12 }}>{copy.body}</p>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" onClick={onConfirm}>Confirm</button>
      </div>
    </div>
  )
}

export interface SettingsSectionProps {
  readonly form?: {
    getValue?(): Record<string, unknown>
    mutate?(ops: Array<{ op: 'set'; path: string; value: unknown }>): Promise<void>
  }
}

export function SettingsSection({ form }: SettingsSectionProps) {
  const initial = form?.getValue?.() ?? {}
  const [binaryPath, setBinaryPath] = useState(String(initial.binaryPath ?? 'agy'))
  const [defaultMode, setDefaultMode] = useState<AcpMode>((initial.defaultMode as AcpMode) ?? 'default')
  const [sandbox, setSandbox] = useState(initial.sandbox !== false)
  const [autoApproveTools, setAutoApproveTools] = useState(Boolean(initial.autoApproveTools))
  const [enablePromptAppend, setEnablePromptAppend] = useState(initial.enablePromptAppend !== false)
  const [enableMcpGateway, setEnableMcpGateway] = useState(initial.enableMcpGateway !== false)
  const [mcpGatewayAllowWrite, setMcpGatewayAllowWrite] = useState(Boolean(initial.mcpGatewayAllowWrite))
  const [subagentRoute, setSubagentRoute] = useState(String(initial.subagentRoute ?? ''))
  const [confirming, setConfirming] = useState<RiskDialogProps['riskKey'] | null>(null)
  const [saved, setSaved] = useState(false)

  const save = async () => {
    await form?.mutate?.([
      { op: 'set', path: 'binaryPath', value: binaryPath },
      { op: 'set', path: 'defaultMode', value: defaultMode },
      { op: 'set', path: 'sandbox', value: sandbox },
      { op: 'set', path: 'autoApproveTools', value: autoApproveTools },
      { op: 'set', path: 'enablePromptAppend', value: enablePromptAppend },
      { op: 'set', path: 'enableMcpGateway', value: enableMcpGateway },
      { op: 'set', path: 'mcpGatewayAllowWrite', value: mcpGatewayAllowWrite },
      { op: 'set', path: 'subagentRoute', value: subagentRoute },
    ])
    setSaved(true)
  }

  return (
    <div className="agy-panel" data-agy-settings="true">
      <h3 style={{ margin: 0 }}>Antigravity ACP Settings</h3>
      <label className="agy-panel-row">
        <span>agy Binary Path</span>
        <input value={binaryPath} onChange={e => setBinaryPath(e.target.value)} />
      </label>
      <label className="agy-panel-row">
        <span>Default ACP Mode</span>
        <select value={defaultMode} onChange={e => setDefaultMode(e.target.value as AcpMode)}>
          {ACP_MODES.map(m => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
      </label>
      <label className="agy-panel-row">
        <span>Default DSH Subagent Route</span>
        <input
          placeholder="provider/model[@effort]"
          value={subagentRoute}
          onChange={e => setSubagentRoute(e.target.value)}
        />
      </label>
      <label className="agy-checkbox-item">
        <input type="checkbox" checked={sandbox} onChange={e => setSandbox(e.target.checked)} />
        <span>Enable agy --sandbox</span>
      </label>
      <label className="agy-checkbox-item">
        <input
          type="checkbox"
          checked={autoApproveTools}
          onChange={e => {
            if (e.target.checked) setConfirming('autoApproveTools')
            else setAutoApproveTools(false)
          }}
        />
        <span>Auto-approve Antigravity tools (--dangerously-skip-permissions)</span>
      </label>
      <label className="agy-checkbox-item">
        <input
          type="checkbox"
          checked={enablePromptAppend}
          onChange={e => setEnablePromptAppend(e.target.checked)}
        />
        <span>Append preset persona &amp; GenUI fence syntax (_meta.antigravity.systemPrompt.append)</span>
      </label>
      <label className="agy-checkbox-item">
        <input
          type="checkbox"
          checked={enableMcpGateway}
          onChange={e => setEnableMcpGateway(e.target.checked)}
        />
        <span>Enable read-only-by-default MCP Gateway (dsh-memory + optional read-only domain tools)</span>
      </label>
      <label className="agy-checkbox-item">
        <input
          type="checkbox"
          checked={mcpGatewayAllowWrite}
          onChange={e => {
            if (e.target.checked) setConfirming('mcpGatewayAllowWrite')
            else setMcpGatewayAllowWrite(false)
          }}
        />
        <span>Allow MCP Gateway write tools (default OFF; DSH approval required per call)</span>
      </label>

      {confirming && (
        <RiskDialog
          riskKey={confirming}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            if (confirming === 'autoApproveTools') setAutoApproveTools(true)
            if (confirming === 'mcpGatewayAllowWrite') setMcpGatewayAllowWrite(true)
            setConfirming(null)
          }}
        />
      )}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button type="button" onClick={() => void save()}>Save Settings</button>
        {saved && <span className="agy-card-meta">Saved</span>}
      </div>
    </div>
  )
}
