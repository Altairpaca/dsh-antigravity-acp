import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ToolDisclosure, ToolSource, ToolTerminal } from './tool-chrome.tsx'
import type { ConversationLocation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { AntigravityToolCallRecord, AntigravityToolDiff } from '../shared/types.ts'
import type { ChatNodeComponentProps } from './timeline-cards.tsx'
import { dictionaries, type TextKey, type Translate } from './ui-copy.ts'

type ToolCallCardProps = ChatNodeComponentProps<AntigravityToolCallRecord> & {
  readonly node: { readonly location?: ConversationLocation }
  readonly closed?: boolean
  readonly useDisclosure?: () => ToolDisclosureState
  readonly renderObservedTool?: (tool: NativeToolReceipt, disclosure: ToolDisclosureState) => ReactNode
}

type ToolDisclosureState = { expanded: boolean; setExpanded(open: boolean): void; toggle(): void }

function useLocalDisclosure(): ToolDisclosureState {
  const [expanded, setExpanded] = useState(false)
  return { expanded, setExpanded, toggle: () => setExpanded(value => !value) }
}

export interface NativeToolReceipt {
  readonly toolName: string
  readonly args: unknown
  readonly state: Exclude<AntigravityToolCallRecord['status'], 'pending'>
  readonly output?: string
  readonly exitCode?: number
  readonly error?: string
}

type Variant = 'bash' | 'code' | 'mcp' | 'team' | 'generic'
type Presentation = {
  variant: Variant
  name?: string
  server?: string
  source?: { text: string; language?: string; keys: string[] }
  shell?: { command: string; cwd?: string; keys: string[] }
}

const english: Translate = (key, values) => dictionaries.en[key].replace(/\{(\w+)\}/g, (token, name: string) =>
  values?.[name] == null ? token : String(values[name]))

function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function inputFields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function inputString(input: Record<string, unknown> | undefined, keys: string[]) {
  for (const key of keys) {
    if (input && Object.hasOwn(input, key)) {
      const text = nonBlank(input[key])
      if (text !== undefined) return { key, text }
    }
  }
}

function namedVariant(name: string | undefined): 'code' | 'bash' | undefined {
  if (name === 'run_code') return 'code'
  if (name === 'run_command' || name === 'bash') return 'bash'
}

function mcpWireName(name: string | undefined) {
  // A full wire identifier, not a title fragment or a substring of another tool name.
  return name === undefined ? null : /^mcp__([a-z0-9][a-z0-9._-]*?)__([a-z0-9_][a-z0-9._-]*)$/i.exec(name)
}

/** The DSH Team board bridge this plugin opens for a live AGY teammate. */
const TEAM_MCP_SERVER = 'dsh-team-tasks'
/**
 * Native `team_task_*` tools the Web client renders with its own Team row.
 * `create` belongs here too: DSH renders it as a task row, and a bridge call it
 * did not recognise would fall back to a generic MCP row for the same action.
 */
const TEAM_TOOLS = new Set(['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'])

/**
 * Recognise a call to the Team bridge as the NATIVE team_task_* tool it stands
 * for, so the row is rendered by DSH's own Team renderer instead of a generic
 * MCP row. The Host already emits the native wire JSON, so only the name and
 * server need reconciling here.
 */
function teamToolName(name: string | undefined, server: string | undefined): string | undefined {
  if (name === undefined) return undefined
  if (server !== undefined && server !== TEAM_MCP_SERVER) return undefined
  return TEAM_TOOLS.has(name) ? name : undefined
}

/**
 * Normalise an ACP tool identifier the same way the Host does: the agent
 * forwards raw wire names, so casing, `mcp__<server>__<tool>` prefixes and
 * hyphen/space differences all describe one tool.
 */
function normalizedToolName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.toLowerCase().split(/__|\/|\./).filter(Boolean).at(-1)?.replace(/[\s-]+/g, '_')
}

/**
 * agy announces its own step list through an ACP tool call named
 * `update_steps` (wire title `Run update_steps`). The Host turns that call into
 * a plan record + native `todo/write`, so a tool-call snapshot for it is either
 * history from an older build or a payload that produced no plan. Rendering it
 * as a tool row tells the user a tool ran when all that happened was a plan
 * update, so the row is suppressed.
 */
function isUpdateStepsRecord(data: AntigravityToolCallRecord): boolean {
  const names = ['update_steps', 'run_update_steps']
  const name = normalizedToolName(data.toolName)
  // The title only identifies the call when there is no programmatic name;
  // a named tool keeps its identity even if its title mentions update_steps.
  return name !== undefined ? names.includes(name) : names.includes(normalizedToolName(data.title) ?? '')
}

function describeTool(data: AntigravityToolCallRecord): Presentation {
  const name = nonBlank(data.toolName)?.trim()
  const declaredServer = nonBlank(data.mcpServer)?.trim()
  const title = nonBlank(data.title)?.trim()
  // New explicit identifiers take precedence over the legacy exact-token title fallback.
  const mcp = mcpWireName(name ?? title)
  // A full `mcp__server__tool` identifier carries both halves; an explicit
  // `mcpServer` wins over the one parsed out of the name.
  const team = teamToolName(mcp?.[2] ?? name, declaredServer ?? mcp?.[1])
  if (team !== undefined) return { variant: 'team', name: team }
  if (declaredServer !== undefined || mcp !== null) {
    return { variant: 'mcp', name: mcp?.[2] ?? name, server: declaredServer ?? mcp?.[1] }
  }
  const input = inputFields(data.input)
  const code = inputString(input, ['code'])
  const command = inputString(input, ['command', 'commandLine', 'CommandLine'])
  const variant = name !== undefined
    ? namedVariant(name)
    : namedVariant(data.kind) ?? namedVariant(title)
      ?? (data.kind === 'execute' && Boolean(command) !== Boolean(code) ? (command ? 'bash' : 'code') : undefined)
  if (variant === 'code' && code !== undefined) {
    const language = inputString(input, ['language', 'lang'])
    return { variant, name, source: { text: code.text, language: language?.text, keys: language ? [code.key, language.key] : [code.key] } }
  }
  if (variant === 'bash' && command !== undefined) {
    const cwd = inputString(input, ['cwd', 'workdir', 'workingDirectory', 'Cwd'])
    return { variant, name, shell: { command: command.text, cwd: cwd?.text, keys: cwd ? [command.key, cwd.key] : [command.key] } }
  }
  return { variant: variant ?? 'generic', name }
}

/** Map only receipts the native view can render faithfully, not names of tools to execute. */
export function nativeToolReceipt(data: AntigravityToolCallRecord): NativeToolReceipt | undefined {
  // agy's step list is plan state, never an observable tool execution.
  if (isUpdateStepsRecord(data)) return undefined
  if (data.status === 'pending' || data.outputTruncated || data.diff || data.locations?.length
    || (data.status === 'in_progress' && (data.output !== undefined || data.error !== undefined))) return undefined
  const { variant, name, server, source, shell } = describeTool(data)
  const input = inputFields(data.input)
  const title = nonBlank(data.title) ?? data.toolCallId
  let toolName: string
  let args: unknown
  if (variant === 'bash' && shell) {
    // rc.5's Bash renderer treats an unknown exit as failure, and cannot display an exit alone.
    if (data.status === 'completed' && (data.output === undefined || !Number.isSafeInteger(data.exitCode)
      || data.error !== undefined)) return undefined
    if (data.status !== 'completed' && data.exitCode !== undefined) return undefined
    if (input && Object.keys(input).some(key => !shell.keys.includes(key) && key !== 'description')) return undefined
    toolName = 'bash'
    args = { command: shell.command, description: nonBlank(input?.description) ?? title,
      ...(shell.cwd === undefined ? {} : { workdir: shell.cwd }) }
  } else if (variant === 'code' && source && /^(typescript|ts)$/i.test(source.language ?? '')) {
    // The installed native Run Code view assumes TypeScript; other languages use the local fallback.
    if (data.exitCode !== undefined || (input && Object.keys(input).some(key => !source.keys.includes(key) && key !== 'description'))) return undefined
    toolName = 'run_code'
    args = { code: source.text, description: nonBlank(input?.description) ?? title }
  } else if (variant === 'team' && name !== undefined && TEAM_TOOLS.has(name)) {
    // The native Team row reads the tool's JSON result; it needs no exit code
    // and no local diff, and a failed call is rendered from its own error.
    if (data.exitCode !== undefined || data.error !== undefined) return undefined
    toolName = name
    args = data.input
  } else if (variant === 'mcp' && server && name && /^[a-z\d][a-z\d._-]*$/i.test(server) && /^[\w.-]+$/.test(name)) {
    if (data.exitCode !== undefined) return undefined
    toolName = `mcp__${server}__${name}`
    args = data.input
  } else return undefined
  return { toolName, args, state: data.status,
    ...(data.output === undefined ? {} : { output: data.output }),
    ...(data.exitCode === undefined ? {} : { exitCode: data.exitCode }),
    ...(data.error === undefined ? {} : { error: data.error }) }
}

function genericGlyph(kind: string): 'read' | 'search' | 'edit' | 'generic' {
  switch (kind) {
    case 'read': return 'read'
    case 'search': return 'search'
    case 'edit': case 'delete': case 'move': return 'edit'
    default: return 'generic'
  }
}

function firstLine(text: string | undefined) {
  return text?.trim().split(/\r?\n/, 1)[0]
}

function inputPreview(input: unknown, representedKeys: string[] | undefined): string | undefined {
  if (input == null || input === '') return undefined
  if (typeof input === 'string') return input
  const fields = inputFields(input)
  if (fields && representedKeys) {
    const rest = Object.entries(fields).filter(([key]) => !representedKeys.includes(key))
    if (rest.length === 0) return undefined
    input = Object.fromEntries(rest)
  }
  // ACP input is JSON. Do not throw in React if a local caller supplies something else.
  try { return JSON.stringify(input, null, 2) }
  catch { return undefined }
}

function RecordedDiff({ diff, t }: { diff: AntigravityToolDiff; t: Translate }) {
  const path = nonBlank(diff.path)
  const unified = nonBlank(diff.unified)
  const before = typeof diff.oldText === 'string' ? diff.oldText : undefined
  const after = typeof diff.newText === 'string' ? diff.newText : undefined
  // Before/after is recorded material, not evidence of an addition/deletion when a side is absent.
  return <div className="agy-tool-diff">
    {path && <div className="agy-tool-path">{path}</div>}
    {unified !== undefined && <ToolSource text={unified} language="diff" diff t={t} />}
    {(before !== undefined || after !== undefined) && <div className="agy-tool-io">
      {before !== undefined && <IOSection label={t('toolBefore')} text={before} />}
      {after !== undefined && <IOSection label={t('toolAfter')} text={after} />}
    </div>}
  </div>
}

function IOSection({ label, text, error }: { label: string; text: string; error?: boolean }) {
  return <div className="agy-tool-io-section" data-error={error || undefined}>
    <span className="agy-tool-label">{label}</span>
    <pre tabIndex={0} aria-label={label}>{text}</pre>
  </div>
}

function hasClosedBoundary(location: ConversationLocation | undefined): boolean {
  return (location?.kind === 'step' && location.step.status === 'closed')
    || ((location?.kind === 'step' || location?.kind === 'turn') && location.turn.status === 'closed')
}

export function ToolCallCard({ node, t: translate, closed, useDisclosure = useLocalDisclosure, renderObservedTool }: ToolCallCardProps) {
  const t: Translate = translate ?? english
  const disclosure = useDisclosure()
  const { expanded, toggle } = disclosure
  const rowRef = useRef<HTMLDivElement>(null)
  const lastFocused = useRef<HTMLElement | null>(null)
  const data = node.data
  const { variant, name, server, source, shell } = describeTool(data)
  const pending = data.status === 'pending'
  const inProgress = data.status === 'in_progress'
  // A closed DSH boundary stops animation but proves nothing about the ACP outcome.
  const unreported = (pending || inProgress) && (closed === true || hasClosedBoundary(node.location))
  const receipt = renderObservedTool === undefined || unreported ? undefined : nativeToolReceipt(data)
  const native = receipt === undefined ? undefined : renderObservedTool?.(receipt, disclosure)
  const mapped = native != null
  useLayoutEffect(() => {
    const root = rowRef.current
    const previous = lastFocused.current
    if (root && previous && !previous.isConnected && root.ownerDocument.activeElement === root.ownerDocument.body) {
      root.querySelector<HTMLElement>('button, [role="button"]')?.focus({ preventScroll: true })
    }
  }, [mapped])
  // A step-list call is not an execution: the Host already folded it into the
  // plan card and native todo list, so this row must not render at all. The
  // guard sits after the hooks so hook order never depends on the payload.
  if (isUpdateStepsRecord(data)) return null
  const active = inProgress && !unreported
  const stopped = data.status === 'cancelled'
  const output = typeof data.output === 'string' ? data.output : undefined
  const exitCode = Number.isInteger(data.exitCode) ? data.exitCode : undefined
  const failed = data.status === 'failed' || (data.status === 'completed' && exitCode !== undefined && exitCode !== 0)
  const state = unreported ? 'unreported' : active ? 'running' : pending ? 'pending' : stopped ? 'stopped' : failed ? 'error' : 'settled'
  const stateKey: TextKey | undefined = state === 'running' ? 'toolRunning'
    : state === 'pending' ? 'toolPending' : state === 'stopped' ? 'toolCancelled'
      : state === 'error' ? 'toolFailed' : undefined
  const stateLabel = stateKey && t(stateKey)
  const titleRaw = nonBlank(data.title)
  const title = variant === 'code' ? t('toolRunCode') : variant === 'bash' ? t('toolRunCommand')
    : variant === 'mcp' ? t('toolMcp') : variant === 'team' ? name ?? t('toolCall') : titleRaw ?? name ?? t('toolCall')
  const identity = variant === 'mcp' ? [server, name].filter(Boolean).join(' / ') : name
  const locations = data.locations?.filter(loc => nonBlank(loc.path) !== undefined) ?? []
  const locationText = (loc: (typeof locations)[number]) => loc.line === undefined ? loc.path : `${loc.path}:${loc.line}`
  const firstLocation = locations[0] === undefined ? undefined : locationText(locations[0])
  const error = nonBlank(data.error)
  const failureSummary = failed && !(variant === 'bash' && exitCode) ? firstLine(error) : undefined
  const description = (titleRaw === title || titleRaw === name || mcpWireName(titleRaw) || namedVariant(titleRaw)) ? undefined : firstLine(titleRaw)
  const summary = variant === 'mcp'
    ? [identity, failureSummary ?? description].filter(Boolean).join(' · ')
    : failureSummary ?? description ?? firstLine(shell?.command) ?? firstLocation ?? (identity !== title ? identity : undefined)
  const showExit = variant === 'bash' && failed && exitCode !== undefined && exitCode !== 0
  const glyph = variant === 'bash' ? 'shell' : variant === 'generic' ? genericGlyph(data.kind) : variant
  const terminal = shell !== undefined
  const showState = stopped || (failed && !failureSummary && !showExit)
  const diff = data.diff
  const hasDiff = diff !== undefined && (nonBlank(diff.path) !== undefined || nonBlank(diff.unified) !== undefined
    || typeof diff.oldText === 'string' || typeof diff.newText === 'string')
  const truncated = data.outputTruncated === true
  const expandable = source !== undefined || terminal || (data.input != null && data.input !== '')
    || Boolean(output) || error !== undefined || locations.length > 0 || hasDiff || truncated || exitCode !== undefined
  const open = expanded && expandable
  const input = open ? inputPreview(data.input, source?.keys ?? (terminal ? shell?.keys : undefined)) : undefined
  const outputText = !terminal && output !== '' ? output : undefined
  return <div ref={rowRef} className={mapped ? undefined : 'agy-tool'} data-agy-card="tool-call"
    data-status={data.status} data-state={state} data-variant={variant}
    onFocusCapture={event => { lastFocused.current = event.target }}
    onBlurCapture={event => { if (event.relatedTarget !== null && !event.currentTarget.contains(event.relatedTarget)) lastFocused.current = null }}>
    {mapped ? native : <ToolDisclosure glyph={glyph} title={title} running={!unreported && (inProgress || pending)}
      open={open} expandable={expandable} onToggle={toggle}
      summary={<>
        {stateLabel && !showState && <span className={active || pending ? 'agy-tool-sr-only agy-tool-live-label' : 'agy-tool-sr-only'}>{stateLabel}</span>}
        {summary && <>
          <span className="agy-tool-separator" aria-hidden="true" />
          <span className="agy-tool-summary">{summary}</span>
        </>}
        {(unreported || showState) && <span className="agy-tool-state">{unreported ? t('toolOutcomeUnreported') : stateLabel}</span>}
        {showExit && <span className="agy-tool-exit">{t('toolExitCode', { code: exitCode })}</span>}
      </>}
    >
      {open && <div className="agy-tool-body">
        {locations.length > 0 && <ul className="agy-tool-locations" aria-label={t('toolLocations')}>
          {locations.map((loc, index) => <li className="agy-tool-path" key={`${loc.path}:${loc.line ?? ''}:${index}`}>{locationText(loc)}</li>)}
        </ul>}
        {hasDiff && <RecordedDiff diff={diff} t={t} />}
        {source && <ToolSource text={source.text} language={source.language} t={t} />}
        {terminal && <ToolTerminal command={shell.command} cwd={shell.cwd} output={output} running={active} t={t} />}
        {(input !== undefined || outputText !== undefined || error !== undefined) && <div className="agy-tool-io">
          {input !== undefined && <IOSection label={t('toolInput')} text={input} />}
          {outputText !== undefined && <IOSection label={t('toolOutput')} text={outputText} />}
          {error !== undefined && <IOSection label={t('toolError')} text={error} error />}
        </div>}
        {truncated && <div className="agy-tool-note">{t('toolOutputTruncated')}</div>}
        {exitCode !== undefined && <div className="agy-tool-note">{t('toolExitCode', { code: exitCode })}</div>}
      </div>}
    </ToolDisclosure>}
  </div>
}
