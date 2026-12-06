import React, { useState } from 'react'
import { ACP_MODES, type AcpMode } from '../shared/constants.ts'
import type { McpGatewaySelection } from '../shared/types.ts'
import { decodeMode, decodePreview, decodeToolCatalog, isMode, isSelection, post, record, useResource, type ModeState } from './requests.ts'
import { modeLabels, type TextKey, type Translate } from './ui-copy.ts'

type SaveStatus = 'idle' | 'saving' | 'saved' | 'failed'

export function LoadState({ failed, retry, t }: { failed?: boolean; retry: () => void; t: Translate }) {
  return failed ? <div className="agy-settings-row">
    <span role="alert">{t('loadFailed')}</span>
    <button type="button" onClick={retry}>{t('retry')}</button>
  </div> : <p role="status">{t('loading')}</p>
}

export function SaveFeedback({ status, success, dirty, t }: { status: SaveStatus; success: TextKey; dirty: boolean; t: Translate }) {
  if (status === 'failed') return <span role="alert">{t('saveFailed')}</span>
  return <span role="status">{status === 'saved' ? t(success) : status === 'saving' ? t('saving') : dirty ? t('unsaved') : ''}</span>
}

export function ModeOptions({ t }: { t: Translate }) {
  return <>{ACP_MODES.map(value => <option key={value} value={value}>{t(modeLabels[value])}</option>)}</>
}

function SessionMode({ state, blank, t, commit }: { state: ModeState; blank: boolean; t: Translate; commit: (next: ModeState) => void }) {
  const [draft, setDraft] = useState<AcpMode>()
  const [status, setStatus] = useState<SaveStatus>('idle')
  const editable = blank && state.state === 'draft' && state.canSetMode
  const dirty = draft !== undefined && draft !== state.requestedMode
  const save = async () => {
    if (!editable || !draft || !dirty || status === 'saving') return
    setStatus('saving')
    try {
      const result = decodeMode(await post('mode', { sessionId: state.sessionId, mode: draft }))
      if (result.ok !== true || result.sessionId !== state.sessionId || result.state !== 'draft' || result.requestedMode !== draft) {
        throw new Error('Missing startup mode receipt')
      }
      commit(result)
      setDraft(undefined)
      setStatus('saved')
    } catch {
      setStatus('failed')
    }
  }
  return <div className="agy-settings-box">
    <dl className="agy-settings-facts">
      <div><dt>{t('modeRequested')}</dt><dd>{state.requestedMode ? t(modeLabels[state.requestedMode]) : t('noModeOverride')}</dd></div>
      <div><dt>{t('modeApplied')}</dt><dd>{state.appliedMode ? t(modeLabels[state.appliedMode]) : t('modeNotConfirmed')}</dd></div>
    </dl>
    {editable && <div className="agy-settings-row">
      <label className="agy-settings-row">
        <span>{t('mode')}</span>
        <select value={draft ?? state.requestedMode ?? ''} disabled={status === 'saving'} onChange={event => {
          if (isMode(event.target.value)) setDraft(event.target.value)
          setStatus('idle')
        }}>
          <option value="" disabled>{t('noModeOverride')}</option>
          <ModeOptions t={t} />
        </select>
      </label>
      <button type="button" disabled={!dirty || status === 'saving'} onClick={() => void save()}>{t('applyMode')}</button>
      <SaveFeedback status={status} success="modeSaved" dirty={dirty} t={t} />
    </div>}
  </div>
}

function GatewayTools({ sessionId, draftVerified, t, saved }: { sessionId: string; draftVerified: boolean; t: Translate; saved: () => void }) {
  const { data: catalog, failed, retry } = useResource(`mcp-tools?sessionId=${encodeURIComponent(sessionId)}`, decodeToolCatalog)
  const [draft, setDraft] = useState<McpGatewaySelection>()
  const [committed, setCommitted] = useState<McpGatewaySelection>()
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<SaveStatus>('idle')
  if (!catalog || catalog.sessionId !== sessionId) return <LoadState failed={failed || !!catalog} retry={retry} t={t} />

  const selection = draft ?? committed ?? catalog.selection
  const editable = draftVerified && catalog.canEdit
  const writeNames = new Set(catalog.tools.filter(tool => tool.access === 'write').map(tool => tool.name))
  const selected = new Set(selection.enabledTools)
  const search = query.trim().toLowerCase()
  const visibleTools = catalog.tools
    .filter(tool => (tool.access === 'read' || (catalog.canWrite && selection.allowWriteTools))
      && `${tool.name} ${tool.source}`.toLowerCase().includes(search))
    .sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name))
  const changeSelection = (next: McpGatewaySelection) => {
    setDraft(next)
    setStatus('idle')
  }
  const save = async () => {
    if (!editable || !draft || status === 'saving') return
    setStatus('saving')
    const allowWriteTools = catalog.canWrite && draft.allowWriteTools
    const enabledTools = draft.enabledTools.filter(name => allowWriteTools || !writeNames.has(name))
    try {
      const result = await post('mcp-selection', { sessionId, enabledTools, allowWriteTools })
      const selection = record(result) && result.ok === true ? result.selection : undefined
      if (!isSelection(selection)
        || selection.allowWriteTools !== allowWriteTools || selection.enabledTools.length !== enabledTools.length
        || enabledTools.some(tool => !selection.enabledTools.includes(tool))) throw new Error('Missing selection receipt')
      setCommitted(selection)
      setDraft(undefined)
      setStatus('saved')
      saved()
    } catch {
      setStatus('failed')
    }
  }

  return <fieldset disabled={status === 'saving'} className="agy-settings-box agy-settings-tools" aria-label={t('tools')}>
    <p className="agy-muted">{editable ? t('toolsHint') : t('sessionReadOnly')}</p>
    {editable && catalog.canWrite && writeNames.size > 0 && <label className="agy-settings-check">
      <input type="checkbox" checked={selection.allowWriteTools} onChange={event => {
        const allowWriteTools = event.target.checked
        changeSelection({ ...selection, allowWriteTools,
          enabledTools: allowWriteTools ? selection.enabledTools : selection.enabledTools.filter(name => !writeNames.has(name)),
        })
      }} /> {t('allowWrite')}
    </label>}
    {catalog.tools.length > 0 ? <>
      <input type="search" value={query} aria-label={t('searchTools')} placeholder={t('searchTools')} onChange={event => setQuery(event.target.value)} />
      <ul className="agy-settings-tool-list">
        {visibleTools.map(tool => <li key={tool.name}>
          <label className="agy-settings-check" title={tool.description || undefined}>
            <input type="checkbox" disabled={!editable} checked={selected.has(tool.name)} onChange={event => {
              const enabledTools = new Set(selection.enabledTools)
              if (event.target.checked) enabledTools.add(tool.name)
              else enabledTools.delete(tool.name)
              changeSelection({ ...selection, enabledTools: [...enabledTools] })
            }} />
            <span><strong>{tool.name}</strong><small>{tool.source}{tool.requiresApproval && ` · ${t('writeApproval')}`}</small></span>
          </label>
        </li>)}
      </ul>
      {visibleTools.length === 0 && <p>{t(search ? 'noMatchingTools' : 'noTools')}</p>}
    </> : <p>{t('noTools')}</p>}
    <div className="agy-settings-row">
      <span>{t('selectedTools', { count: (committed ?? catalog.selection).enabledTools.length })}</span>
      {editable && <button type="button" disabled={!draft} onClick={() => void save()}>{t('saveTools')}</button>}
      <SaveFeedback status={status} success="toolsSaved" dirty={!!draft} t={t} />
    </div>
  </fieldset>
}

function PromptPreview({ sessionId, t }: { sessionId: string; t: Translate }) {
  const { data: preview, failed, retry } = useResource(`prompt-preview?sessionId=${encodeURIComponent(sessionId)}`, decodePreview)
  if (!preview) return <LoadState failed={failed} retry={retry} t={t} />
  return <div className="agy-settings-box">
    <p className="agy-muted">{t('previewHint')}{preview.presetId && ` · ${preview.presetId}`}</p>
    <pre className="agy-pre" tabIndex={0} aria-label={t('promptPreview')}>{preview.appendText || t('emptyPreview')}</pre>
    {preview.sections.length > 0 && <ul>
      {preview.sections.map((section, index) => <li key={`${section.name}-${index}`}>
        {t(section.included ? 'included' : 'filtered')} · {section.name}
      </li>)}
    </ul>}
  </div>
}

/** Only mounted for the selected AGY session, with the session ID as React key. */
export function PreSessionPanel({ sessionId, blank, t }: { sessionId: string; blank: boolean; t: Translate }) {
  const { data, failed, retry } = useResource(`mode?sessionId=${encodeURIComponent(sessionId)}`, decodeMode)
  const [receipt, setReceipt] = useState<ModeState>()
  const [showTools, setShowTools] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  const [previewRevision, setPreviewRevision] = useState(0)
  if (!data || data.sessionId !== sessionId) return <LoadState failed={failed || !!data} retry={retry} t={t} />
  if (data.state === 'unavailable') return <div className="agy-settings-row">
    <p>{t('sessionUnavailable')}</p><button type="button" onClick={retry}>{t('retry')}</button>
  </div>

  // A startup receipt must never mask a running-state readback.
  const draftVerified = blank && data.state === 'draft'
  const mode = draftVerified ? receipt ?? data : data
  return <div className="agy-settings-stack" data-agy-panel="current-session">
    <p className="agy-muted">{t(draftVerified ? (mode.canSetMode ? 'draftScope' : 'sessionReadOnly') : 'runningScope')}</p>
    <SessionMode state={mode} blank={blank} t={t} commit={setReceipt} />
    <details onToggle={event => setShowTools(event.currentTarget.open)}>
      <summary>{t('tools')}</summary>
      {showTools && <GatewayTools sessionId={sessionId} draftVerified={draftVerified} t={t} saved={() => setPreviewRevision(n => n + 1)} />}
    </details>
    <details onToggle={event => setShowPreview(event.currentTarget.open)}>
      <summary>{t('promptPreview')}</summary>
      {showPreview && <PromptPreview key={previewRevision} sessionId={sessionId} t={t} />}
    </details>
  </div>
}
