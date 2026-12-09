import { Fragment, useId, useState, type ReactNode } from 'react'
import type { Translate } from './ui-copy.ts'

const glyphs = {
  shell: 'M2 3h12v10H2z M4.5 6l2 2-2 2 M8 10h3.5',
  code: 'M5.5 4.5 2 8l3.5 3.5 M10.5 4.5 14 8l-3.5 3.5 M9.5 3.5l-3 9',
  mcp: 'M5 4.5h6V8a3 3 0 0 1-6 0z M6.5 4.5V2 M9.5 4.5V2 M8 11v3',
  read: 'M4 2.5h5l3 3v8H4z M9 2.5v3h3 M6 8h4 M6 10.5h4',
  edit: 'm3.5 9.5 6.5-6.5 3 3-6.5 6.5L3 13z M8.5 4.5l3 3',
  search: 'M11.25 7a4.25 4.25 0 1 0-8.5 0 4.25 4.25 0 0 0 8.5 0z M10 10l3.5 3.5',
  // Checklist: the same idea the native Team/todo rows use for a task board.
  team: 'M6 3.5h7 M6 8h7 M6 12.5h7 M3 3.5h.01 M3 8h.01 M3 12.5h.01',
  generic: 'M8 2.5 9.5 6.5 13.5 8l-4 1.5L8 13.5l-1.5-4L2.5 8l4-1.5z',
} as const

export function ToolDisclosure({ title, glyph, running, expandable, open, onToggle, summary, children }: {
  title: string
  glyph: keyof typeof glyphs
  running: boolean
  expandable: boolean
  open: boolean
  onToggle: () => void
  summary: ReactNode
  children?: ReactNode
}) {
  const detailsId = useId()
  const header = <>
    <span className="agy-tool-leading" aria-hidden="true">
      <svg data-glyph={glyph} viewBox="0 0 16 16"><path d={glyphs[glyph]} /></svg>
    </span>
    <span className="agy-tool-title">{title}</span>
    {summary}
    {expandable && <svg className="agy-tool-chevron" viewBox="0 0 16 16" aria-hidden="true">
      <path d={open ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4'} />
    </svg>}
  </>
  return <>
    {expandable
      ? <button type="button" className="agy-tool-row" aria-expanded={open} aria-controls={open ? detailsId : undefined}
        data-active={running} onClick={onToggle}>{header}</button>
      : <div className="agy-tool-row" data-active={running}>{header}</div>}
    {open && <div id={detailsId}>{children}</div>}
  </>
}

function CopyButton({ value, label, t }: { value: string; label?: string; t: Translate }) {
  const [result, setResult] = useState<{ value: string; ok: boolean }>()
  async function copy() {
    try {
      await globalThis.navigator.clipboard.writeText(value)
      setResult({ value, ok: true })
    } catch {
      setResult({ value, ok: false })
    }
  }
  return <button type="button" className="agy-tool-copy" onClick={() => void copy()}>
    <span aria-live="polite">{result?.value === value ? t(result.ok ? 'toolCopied' : 'toolCopyFailed') : label ?? t('toolCopy')}</span>
  </button>
}

export function ToolSource({ text, language, diff = false, t }: { text: string; language?: string; diff?: boolean; t: Translate }) {
  const label = diff ? t('toolDiff') : language ?? t('toolCode')
  // Unified diffs are already authoritative; decorate only an existing marker column.
  const source = diff ? text.split(/(?<=\n)/).map((line, index) => {
    const change = /^(?:---|\+\+\+)/.test(line) ? undefined
      : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : undefined
    return <span key={index} data-change={change}>{line}</span>
  }) : text
  return <div className="agy-tool-surface agy-tool-source" data-code="" data-lang={language}>
    <div className="agy-tool-surface-bar"><span>{label}</span><CopyButton value={text} t={t} /></div>
    <pre tabIndex={0} aria-label={label}><code>{source}</code></pre>
  </div>
}

// Decode only recorded SGR foreground colors, not terminal cursor movement or hyperlinks.
// Strip the remaining complete Escape controls from the static transcript, never execute them.
function terminalSegments(text: string): Array<{ text: string; color?: number }> {
  const controls = /\x1b(?:\]([^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\)|\[([0-?]*)([ -\/]*)([@-~])|[@-Z\\-_])/g
  let start = 0
  let color: number | undefined
  const segments: Array<{ text: string; color?: number }> = []
  for (const match of text.matchAll(controls)) {
    if (match.index > start) segments.push({ text: text.slice(start, match.index), color })
    start = match.index + match[0].length
    if (match[3] !== '' || match[4] !== 'm') continue
    const args = (match[2] ?? '').split(';').map(Number)
    for (let index = 0; index < args.length; index++) {
      const code = args[index]
      if (code === 0 || code === 39) color = undefined
      else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) color = code % 10
      else if ([38, 48, 58].includes(code)) index += args[index + 1] === 2 ? 4 : args[index + 1] === 5 ? 2 : 0
    }
  }
  if (start < text.length) segments.push({ text: text.slice(start), color })
  return segments
}

export function ToolTerminal({ command, cwd, output, running, t }: {
  command: string
  cwd?: string
  output?: string
  running: boolean
  t: Translate
}) {
  const segments = output === undefined ? [] : terminalSegments(output)
  const visible = segments.map(segment => segment.text).join('')
  return <div className="agy-tool-surface agy-tool-terminal" data-terminal="" data-running={running}>
    <div className="agy-tool-surface-bar">
      <pre className="agy-tool-command" tabIndex={0} aria-label={t('toolRunCommand')}>
        <span className="agy-tool-prompt" aria-hidden="true">{cwd === undefined ? '$' : `${cwd} $`} </span>
        <code>{command}</code>
      </pre>
      <CopyButton value={command} label={t('toolCopyCommand')} t={t} />
    </div>
    {visible !== '' ? <>
      <div className="agy-tool-surface-bar"><span>{t('toolOutput')}</span>
        <CopyButton value={visible} label={t('toolCopyOutput')} t={t} />
      </div>
      <pre className="agy-tool-terminal-output" tabIndex={0} aria-label={t('toolOutput')}>
        {segments.map((segment, index) => segment.color === undefined ? <Fragment key={index}>{segment.text}</Fragment>
          : <span key={index} data-ansi-color={segment.color}>{segment.text}</span>)}
      </pre>
    </> : !running && <div className="agy-tool-output-empty">
      {output === undefined ? t('toolOutputNotReported') : t('toolNoVisibleOutput')}
    </div>}
  </div>
}
