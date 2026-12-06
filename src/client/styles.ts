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
`

export function ensureStylesInjected(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`)) return
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_ID
  tag.dataset.pluginCss = STYLE_TAG_ID
  tag.textContent = CSS_TEXT
  document.head.appendChild(tag)
}
