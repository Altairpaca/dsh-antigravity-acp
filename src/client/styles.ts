import { PLUGIN_ID } from '../shared/constants.ts'

const STYLE_TAG_ID = `${PLUGIN_ID}/styles`

const CSS_TEXT = `
.agy-card {
  border: 1px solid var(--dsw-border, rgba(128, 128, 128, 0.22));
  border-radius: 10px;
  background: var(--dsw-surface-secondary, rgba(128, 128, 128, 0.06));
  margin: 6px 0;
  overflow: hidden;
  font-size: 13px;
  color: var(--dsw-text-primary, inherit);
}
.agy-card-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  cursor: pointer;
  user-select: none;
  background: transparent;
  border: 0;
  width: 100%;
  text-align: left;
  color: inherit;
  font: inherit;
}
.agy-card-header:hover {
  background: var(--dsw-surface-hover, rgba(128, 128, 128, 0.08));
}
.agy-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
  text-transform: uppercase;
  letter-spacing: 0.02em;
}
.agy-badge-running { background: rgba(101, 142, 255, 0.16); color: #658eff; }
.agy-badge-completed { background: rgba(46, 160, 67, 0.16); color: #2ea043; }
.agy-badge-failed { background: rgba(248, 81, 73, 0.16); color: #f85149; }
.agy-badge-pending { background: rgba(139, 148, 158, 0.18); color: var(--dsw-text-secondary, #8b949e); }
.agy-card-title {
  flex: 1;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agy-card-meta {
  font-size: 11px;
  color: var(--dsw-text-secondary, #8b949e);
}
.agy-card-body {
  border-top: 1px solid var(--dsw-border, rgba(128, 128, 128, 0.16));
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.agy-locations {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.agy-loc-pill {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--dsw-surface-tertiary, rgba(128, 128, 128, 0.12));
}
.agy-diff {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.45;
  border-radius: 6px;
  overflow-x: auto;
  border: 1px solid var(--dsw-border, rgba(128, 128, 128, 0.16));
}
.agy-diff-del {
  background: rgba(248, 81, 73, 0.12);
  color: #f85149;
  padding: 2px 8px;
  white-space: pre-wrap;
}
.agy-diff-add {
  background: rgba(46, 160, 67, 0.12);
  color: #2ea043;
  padding: 2px 8px;
  white-space: pre-wrap;
}
.agy-pre {
  margin: 0;
  padding: 8px;
  border-radius: 6px;
  background: var(--dsw-surface-tertiary, rgba(0, 0, 0, 0.08));
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow: auto;
}
.agy-progress-track {
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-surface-tertiary, rgba(128, 128, 128, 0.18));
  overflow: hidden;
}
.agy-progress-bar {
  height: 100%;
  background: #658eff;
  transition: width 180ms ease;
}
.agy-plan-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.agy-plan-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.agy-panel {
  border: 1px solid var(--dsw-border, rgba(128, 128, 128, 0.22));
  border-radius: 10px;
  padding: 12px;
  margin: 8px 0;
  background: var(--dsw-surface-secondary, rgba(128, 128, 128, 0.05));
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.agy-panel-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.agy-checkbox-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.agy-checkbox-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
}

.agy-settings {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 720px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 1.5;
}
.agy-settings :is(h2, h3, p, dl, ul, fieldset) { margin: 0; }
.agy-settings h2 { font-size: 20px; font-weight: 600; }
.agy-settings h3 { font-size: 14px; font-weight: 600; }
.agy-settings small, .agy-settings .agy-muted { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.agy-settings-stack { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.agy-settings [hidden] { display: none; }
.agy-settings-tabs {
  display: flex;
  gap: clamp(8px, 2vw, 18px);
  padding: 2px 3px;
  overflow: auto;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.agy-settings button[role='tab'] {
  flex: 0 0 auto;
  min-height: 32px;
  padding: 4px 3px;
  white-space: nowrap;
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
}
.agy-settings button[role='tab'][aria-selected='true'] { border-bottom-color: currentColor; color: var(--dsw-alias-label-primary); font-weight: 600; }
.agy-settings-box {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 12px);
  min-width: 0;
  padding: 12px;
  overflow-wrap: anywhere;
}
.agy-settings-row, .agy-settings-field { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.agy-settings-heading, .agy-settings-field { justify-content: space-between; }
.agy-settings-field > span { min-width: 0; }
.agy-settings-field small, .agy-settings-tool-list small { display: block; }
.agy-settings-field > input { flex: 1 1 11em; max-width: 18em; }
.agy-settings :is(button:not([role='tab']), select, input:not([type='checkbox'])) {
  box-sizing: border-box;
  min-height: 32px;
  min-width: 0;
  max-width: 100%;
  padding: 3px 9px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1);
  color: inherit;
  font: inherit;
}
.agy-settings :is(button, summary) { cursor: pointer; }
.agy-settings button:hover:not(:disabled), .agy-settings summary:hover { background: var(--dsw-alias-interactive-bg-hover); }
.agy-settings :disabled { color: var(--dsw-alias-label-dimmed); cursor: not-allowed; }
.agy-settings :focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.agy-settings [role='alert'] { color: var(--dsw-alias-state-error-primary); }
.agy-settings-badge {
  align-self: flex-start;
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 3px 8px;
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12px;
}
.agy-settings-badge[data-state='ready'] { color: var(--dsw-alias-state-success-primary); }
.agy-settings-badge[data-state='stale'] { color: var(--dsw-alias-state-warn-label); }
.agy-settings-badge[data-state='unavailable'] { color: var(--dsw-alias-state-error-primary); }
.agy-settings-facts { display: flex; flex-direction: column; gap: 4px; }
.agy-settings-facts div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 12px; }
.agy-settings-facts dt { color: var(--dsw-alias-label-secondary); }
.agy-settings-facts dd { margin: 0; }
.agy-settings details[open] > summary { margin-bottom: 8px; }
.agy-settings-tools { display: flex; flex-direction: column; gap: 10px; }
.agy-settings-check { display: flex; align-items: flex-start; gap: 8px; }
.agy-settings-check input { flex: none; margin: .28em 0 0; accent-color: var(--dsw-alias-brand-primary); }
.agy-settings-tool-list { list-style: none; padding: 0 3px; max-height: 14rem; overflow: auto; }
.agy-settings-tool-list li { padding: 5px 0; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.agy-settings-models code { color: var(--dsw-alias-label-secondary); }
.agy-settings .agy-pre { background: var(--dsw-alias-bg-module-platform); }
.agy-settings h4 { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.agy-settings-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  min-width: 0;
}
.agy-settings-effect {
  flex: none;
  display: inline-block;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 11px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-module-platform);
  white-space: nowrap;
}
.agy-settings-effect[data-effect='next-conversation'] { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.agy-settings-effect[data-effect='next-turn'] { border-color: var(--dsw-alias-state-warn-label); color: var(--dsw-alias-state-warn-label); }
.agy-settings-effect[data-effect='catalog'] { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
.agy-settings-field { min-width: 0; }
.agy-settings-field > span { display: flex; flex-direction: column; gap: 2px; }
.agy-settings-field-checkbox { align-items: flex-start; }
.agy-settings-field-checkbox .agy-settings-check { flex: 1 1 15em; }
.agy-settings-composite { gap: 10px; }
.agy-settings-choice-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
.agy-settings-choice { min-width: 0; padding: 3px 0; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.agy-settings-choice:last-child { border-bottom: 0; }
.agy-settings-choice code, .agy-settings-chip code, .agy-settings-role-row code { color: var(--dsw-alias-label-secondary); font-size: 12px; overflow-wrap: anywhere; }
.agy-settings-choice .agy-settings-check span { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; min-width: 0; }
.agy-settings-choice small, .agy-settings-stale small { color: var(--dsw-alias-state-warn-label); }
.agy-settings-stale { opacity: 0.85; }
.agy-settings-route-groups { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.agy-settings-route-group { border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm, 8px); padding: 6px 10px 8px; margin: 0; min-width: 0; }
.agy-settings-route-group legend { padding: 0 4px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.agy-settings-chips { list-style: none; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 6px; }
.agy-settings-chip { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 2px 4px 2px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; font-size: 12px; }
.agy-settings-chip button, .agy-settings-role-row button { min-height: 24px; padding: 1px 6px; font-size: 12px; }
.agy-settings-list-editor { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.agy-settings-role-map { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.agy-settings-role-rows { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
.agy-settings-role-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.agy-settings-role-row input { flex: 1 1 12em; }
.agy-settings-override { margin-top: 4px; }
.agy-settings-override legend { padding: 0 4px; font-size: 13px; font-weight: 600; }
.agy-settings-map { list-style: disc; padding-left: 18px; display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.agy-settings-warning { color: var(--dsw-alias-state-warn-label); }
.agy-settings-advanced > summary { font-weight: 600; }
.agy-settings-advanced { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
@media (max-width: 560px) {
  .agy-settings-field > input, .agy-settings-field > select { flex: 1 1 100%; max-width: 100%; }
  .agy-settings-heading { align-items: flex-start; }
}
`

export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_ID
  tag.dataset.pluginCss = STYLE_TAG_ID
  tag.textContent = CSS_TEXT
  document.head.appendChild(tag)
  return () => tag.remove()
}
