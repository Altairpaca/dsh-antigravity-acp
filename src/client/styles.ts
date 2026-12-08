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
/* ACP-local version of the platform's compact 24 px tool row. */
.agy-tool, .agy-tool-body, .agy-tool-io { min-width: 0; }
.agy-tool-row {
  position: relative;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  width: 100%;
  height: 24px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 24px;
  text-align: start;
  overflow: hidden;
}
button.agy-tool-row { cursor: pointer; }
button.agy-tool-row:is(:hover, :focus-visible) { color: var(--dsw-alias-label-secondary); }
.agy-tool-leading {
  position: relative;
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 16px;
  height: 16px;
  margin-inline-end: 6px;
}
.agy-tool-leading svg, .agy-tool-chevron {
  width: 14px;
  height: 14px;
  stroke: currentColor;
  stroke-width: 1.2;
  stroke-linecap: round;
  stroke-linejoin: round;
  fill: none;
}
.agy-tool-chevron { flex: none; margin-inline-start: auto; }
.agy-tool-row[data-active='true'] :is(.agy-tool-title, .agy-tool-summary) { animation: agy-tool-pulse 1.7s ease-in-out infinite; }
@keyframes agy-tool-pulse { 50% { opacity: .55; } }
@media (prefers-reduced-motion: reduce) {
  .agy-tool-row[data-active='true'] :is(.agy-tool-title, .agy-tool-summary) { animation: none; }
}
.agy-tool .agy-tool-title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agy-tool-state {
  flex: none;
  margin-left: 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  white-space: nowrap;
}
.agy-tool-row:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
.agy-tool-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
@media (prefers-reduced-motion: reduce) {
  .agy-tool-live-label {
    position: static;
    flex: none;
    width: auto;
    height: auto;
    margin: 0 0 0 6px;
    clip-path: none;
    font-size: 11px;
  }
}
.agy-tool-separator {
  flex: none;
  width: 2px;
  height: 2px;
  border-radius: 50%;
  margin: 0 8px;
  background: var(--dsw-alias-label-caption);
}
.agy-tool-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: inherit;
}
.agy-tool[data-state='error'] :is(.agy-tool-title, .agy-tool-summary),
.agy-tool-io-section[data-error] { color: var(--dsw-alias-state-error-primary); }
.agy-tool[data-state='stopped'] :is(.agy-tool-title, .agy-tool-summary) { color: var(--dsw-alias-state-warn-label); }
.agy-tool-exit {
  flex: none;
  margin-left: 6px;
  padding: 0 6px;
  border-radius: 999px;
  color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
}
.agy-tool-body {
  display: grid;
  gap: 6px;
  padding: 2px 0 6px;
}
.agy-tool-body > * { min-width: 0; }
.agy-tool-locations {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  list-style: none;
  margin: 0;
  padding: 0;
}
.agy-tool-path, .agy-tool-note {
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
  font-size: 12px;
}
.agy-tool-path { font-family: ui-monospace, monospace; }
.agy-tool-diff { display: grid; gap: 4px; }
.agy-tool-diff > * { min-width: 0; }
.agy-tool-io, .agy-tool-surface {
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform);
}
.agy-tool-surface-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 26px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.agy-tool-surface-bar > span { overflow-wrap: anywhere; }
.agy-tool-surface pre, .agy-tool-io-section pre {
  margin: 0;
  overflow: auto;
  font: 12px/1.5 ui-monospace, monospace;
}
.agy-tool-surface-bar .agy-tool-command { min-width: 0; max-height: 8rem; }
.agy-tool-surface > pre {
  max-height: 18rem;
  border-top: 1px solid var(--dsw-alias-border-l2);
  padding: 6px 0;
}
.agy-tool-surface [data-ansi-color='1'], .agy-tool-source [data-change='remove'] { color: var(--dsw-alias-state-error-primary); }
.agy-tool-surface [data-ansi-color='2'], .agy-tool-source [data-change='add'] { color: var(--dsw-alias-state-success-primary); }
.agy-tool-surface [data-ansi-color='3'] { color: var(--dsw-alias-state-warn-label); }
.agy-tool-surface [data-ansi-color='4'], .agy-tool-surface [data-ansi-color='6'] { color: var(--dsw-alias-brand-primary); }
.agy-tool-prompt, .agy-tool-output-empty { color: var(--dsw-alias-label-secondary); }
.agy-tool-output-empty { padding: 6px 0; font-size: 12px; }
.agy-tool-copy {
  flex: none;
  padding: 2px 4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  font: inherit;
  color: inherit;
  cursor: pointer;
}
.agy-tool-copy:hover { background: var(--dsw-alias-interactive-bg-hover); }
.agy-tool :is(pre, .agy-tool-copy):focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-alias-brand-primary);
  outline-offset: -2px;
}
.agy-tool-io-section { padding: 6px 0; }
.agy-tool-io-section + .agy-tool-io-section { border-top: 1px solid var(--dsw-alias-border-l2); }
.agy-tool-label {
  display: block;
  margin-bottom: 4px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-weight: 600;
}
.agy-tool-io-section pre {
  margin: 0;
  max-height: 15rem;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 12px/1.5 var(--ds-font-family-code, monospace);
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
.agy-quota-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
}
.agy-quota-groups {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.agy-quota-group {
  border-radius: 10px;
  background: var(--dsw-alias-bg-module-platform);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.agy-quota-group-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.agy-quota-group-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.agy-quota-windows {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}
.agy-quota-window {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.agy-quota-window-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.agy-quota-window-label {
  color: var(--dsw-alias-label-secondary);
}
.agy-quota-window-value {
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.agy-quota-window-value[data-exhausted='true'] {
  color: var(--dsw-alias-state-error-primary);
}
.agy-quota-window-value[data-disabled='true'] {
  color: var(--dsw-alias-label-tertiary);
}
.agy-usage-bar {
  overflow: hidden;
  border-radius: 999px;
  height: 5px;
  background: var(--dsw-alias-border-l2);
}
.agy-usage-fill {
  width: 100%;
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary);
  transform-origin: left center;
  transition: transform 220ms ease;
}
.agy-usage-fill[data-tone='warn'] {
  background: var(--dsw-alias-state-warn-primary, #d97706);
}
.agy-usage-fill[data-tone='danger'] {
  background: var(--dsw-alias-state-error-primary);
}
.agy-usage-fill[data-tone='disabled'] {
  background: var(--dsw-alias-label-tertiary);
  opacity: 0.35;
}
.agy-quota-reset {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
@media (max-width: 560px) {
  .agy-quota-windows { grid-template-columns: minmax(0, 1fr); }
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
