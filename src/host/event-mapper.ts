import type { ContentBlock, FinishReason, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { PluginRecordMap, PluginRecordType } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, Session } from '@deepseek-ai/dsh-session-store'
import type { AcpMode } from '../shared/constants.ts'
import { PLUGIN_RECORD_TYPES } from '../shared/constants.ts'
import type {
  AcpAvailableCommand,
  AcpUsageSnapshot,
  AntigravityPlanEntry,
  AntigravityToolCallRecord,
  AntigravityToolDiff,
  AntigravityToolLocation,
} from '../shared/types.ts'
import { MarkdownFileLinkRewriter, rewriteFileUri } from './file-links.ts'
import type { AcpConfigOption } from './model-utils.ts'

export interface SessionLogTarget {
  readonly id?: string
  append?(type: string, data: unknown, opts?: Record<string, unknown>): unknown
}

/**
 * Commit a DSH Session Format v4 plugin record safely.
 * Uses `@deepseek-ai/dsh-session`'s official `appendPluginRecord` for real `Session`
 * instances so session restoration never rejects unknown non-ignorable events.
 */
export function emitPluginRecord<K extends Extract<keyof PluginRecordMap, PluginRecordType>>(
  session: Session | SessionLogTarget | undefined,
  type: K,
  data: PluginRecordMap[K],
): void {
  if (!session) return
  if (session instanceof Session) {
    appendPluginRecord(session, type, data)
    return
  }
  // Never raw-append this into a durable Session from another module copy: DSH
  // 0.3.0 drops the `ignorable` marker on that path (`snapshotAppend` only reads
  // surface options), and an unknown required event makes the Session
  // unresumable. A durable Session is recognizable by its detached header.
  // Only structural test doubles get here, and they may collect the record.
  if ('header' in (session as object)) return
  try {
    session.append?.(type, data, { ignorable: true })
  } catch {
    // Unknown record type on a real log rejects before committing.
  }
}

/**
 * Write DSH's native `todo/write` event so the ACP plan drives the SAME
 * `TodoPanel` a native turn uses, instead of a private card only this plugin can
 * draw.
 *
 * Two things this must respect, both learned from `@deepseek-ai/dsh-tool-todo`:
 *
 * - `todo/write` is a WHOLE-LIST replacement and the `todos` projection resets
 *   on `turn/start`. An empty plan is therefore a real state (clear the list),
 *   not something to skip, or a stale list survives into the next turn.
 * - Duplicate `content` is what makes the native list throw. ACP plan entries
 *   are not deduplicated and `content` is the list's identity, so collisions are
 *   disambiguated rather than dropped — the row the user sees must still say
 *   what AGY said.
 */
export function todoListFromPlan(entries: readonly AntigravityPlanEntry[]): { content: string, status: AntigravityPlanEntry['status'] }[] {
  const seen = new Map<string, number>()
  return entries.map(entry => {
    const seenCount = seen.get(entry.content) ?? 0
    seen.set(entry.content, seenCount + 1)
    return {
      content: seenCount === 0 ? entry.content : `${entry.content} (${seenCount + 1})`,
      status: entry.status,
    }
  })
}

/** Emit the plan as the native todo list. An empty plan clears it. */
export function emitTodoWrite(
  session: Session | SessionLogTarget | undefined,
  entries: readonly AntigravityPlanEntry[],
): void {
  if (!session) return
  const todos = todoListFromPlan(entries)
  try {
    if (session instanceof Session) {
      ;(session as unknown as { append(type: string, data: unknown): void }).append('todo/write', { todos })
      return
    }
    session.append?.('todo/write', { todos })
  } catch {
    // `todo/write` is a native event, not plugin state: a failed write must not
    // take the ACP turn down with it.
  }
}

/**
 * agy keeps its own step list by calling the ACP tool `update_steps` with a
 * WHOLE `{steps: [{status, title}]}` list instead of sending ACP `plan`
 * updates. That call is a plan announcement, not an execution the user can
 * inspect, so it is translated into the same plan record + native `todo/write`
 * the `plan` path uses (and must not become a tool row).
 */
export const UPDATE_STEPS_TOOL = 'update_steps'
/** Same cap as the ACP plan path: an oversized payload must not flood the UI. */
const MAX_STEPS = 50

/**
 * Normalise an ACP tool identifier for identity comparison, because the agent
 * forwards raw wire names: casing, `mcp__<server>__<tool>` prefixes and
 * hyphen/space/underscore differences all describe the same tool. Only the
 * last segment is the tool itself; earlier segments are transport prefixes.
 */
function normalizedToolName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.toLowerCase().split(/__|\/|\./).filter(Boolean).at(-1)?.replace(/[\s-]+/g, '_')
}

/**
 * True when a tool call is really agy's step list. The title fallback only
 * applies when the update carries no programmatic name (the `completed` echo
 * usually has none); a named tool keeps its own identity even if its title
 * happens to mention update_steps.
 */
export function isUpdateStepsTool(toolName: unknown, title?: unknown): boolean {
  const names = [UPDATE_STEPS_TOOL, `run_${UPDATE_STEPS_TOOL}`]
  const name = normalizedToolName(toolName)
  if (name !== undefined) return names.includes(name)
  return names.includes(normalizedToolName(title) ?? '')
}

function parseToolInput(rawInput: unknown): Record<string, unknown> | undefined {
  const direct = object(rawInput)
  if (direct) return direct
  // Some ACP implementations serialise `rawInput`; accept both without failing
  // the turn (a parse error just means "not a step payload").
  if (typeof rawInput !== 'string' || !rawInput.trim()) return undefined
  try {
    return object(JSON.parse(rawInput))
  } catch {
    return undefined
  }
}

/**
 * Parse agy's `update_steps` input into plan entries.
 *
 * Three outcomes matter, because `todo/write` is a whole-list replacement:
 * - `undefined` — no usable `steps` array: ignore the call. Treating it as
 *   empty would erase the user's progress on a malformed payload.
 * - `[]` — agy really reported an empty plan: clear the native list.
 * - entries — map `done`/`in_progress`/`pending` (unknown statuses fall back to
 *   `pending`, i.e. still outstanding) and drop rows without a title.
 */
export function planEntriesFromSteps(rawInput: unknown): AntigravityPlanEntry[] | undefined {
  const input = parseToolInput(rawInput)
  if (!input || !Array.isArray(input.steps)) return undefined
  const entries: AntigravityPlanEntry[] = []
  for (const raw of input.steps.slice(0, MAX_STEPS)) {
    const step = object(raw)
    const content = nonempty(step?.title) ?? nonempty(step?.content)
    if (!content) continue
    entries.push({ content, status: normalizePlanStatus(step?.status) })
  }
  // A non-empty list where no row survives is malformed, not an empty plan.
  if (input.steps.length > 0 && entries.length === 0) return undefined
  return entries
}

function planFingerprint(entries: readonly AntigravityPlanEntry[], markdown?: string): string {
  return JSON.stringify({ entries, markdown })
}

export interface EventMapperCallbacks {
  readonly session?: Session | SessionLogTarget
  readonly turn?: number
  readonly step?: number
  readonly showToolUpdates?: boolean
  readonly onUsageUpdate?: (usage: AcpUsageSnapshot) => void
  readonly onSessionInfoUpdate?: (info: { title?: string }) => void
  readonly onAvailableCommandsUpdate?: (commands: readonly AcpAvailableCommand[]) => void
  readonly onModeUpdate?: (mode: AcpMode) => void
  readonly onConfigOptionsUpdate?: (options: readonly AcpConfigOption[]) => void
}

interface ActiveBlockState {
  readonly index: number
  readonly kind: 'text' | 'reasoning'
  readonly rewriter: MarkdownFileLinkRewriter
  content: string
}

type ToolCallTrackerEntry = Omit<AntigravityToolCallRecord, 'turn' | 'step' | 'updatedAt'>
type PublishRecord = (commit: () => void) => void
const publishImmediately: PublishRecord = commit => commit()
const TOOL_OUTPUT_LIMIT = 16_384

function normalizeStatus(raw: unknown): AntigravityToolCallRecord['status'] | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.toLowerCase()
  if (value === 'completed' || value === 'done' || value === 'succeeded') return 'completed'
  if (value === 'failed' || value === 'error') return 'failed'
  if (value === 'cancelled' || value === 'canceled') return 'cancelled'
  if (value === 'in_progress' || value === 'running') return 'in_progress'
  if (value === 'pending') return 'pending'
}

function nonempty(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function object(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
}

function settled(status: ToolCallTrackerEntry['status'] | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function normalizePlanStatus(raw: unknown): AntigravityPlanEntry['status'] {
  // Both ACP plan entries (`completed`) and agy's `update_steps` (`done`) feed
  // this, and agy writes statuses in mixed punctuation (`in-progress`, `DONE`).
  const value = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (value === 'completed' || value === 'done' || value === 'complete' || value === 'succeeded') return 'completed'
  if (value === 'in_progress' || value === 'running' || value === 'active' || value === 'started') return 'in_progress'
  // pending / todo / waiting / blocked / cancelled / skipped / unknown: the step
  // is not finished, so it stays visible as outstanding work instead of being
  // dropped (dropping would silently lose work agy reported).
  return 'pending'
}

function extractLocations(raw: unknown): AntigravityToolLocation[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AntigravityToolLocation[] = []
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawPath = typeof rec.path === 'string' ? rec.path : typeof rec.uri === 'string' ? rec.uri : undefined
    if (!rawPath) continue
    out.push({
      path: rewriteFileUri(rawPath),
      ...(typeof rec.line === 'number' ? { line: rec.line } : {}),
    })
  }
  return out
}

function contentText(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content.flatMap(item => {
    const envelope = object(item)
    const block = envelope?.type === 'content' ? object(envelope.content) : envelope
    return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  })
}

function toolOutput(content: unknown, rawOutput: unknown): Pick<ToolCallTrackerEntry, 'output' | 'outputTruncated'> {
  const raw = object(rawOutput)
  const preferred = contentText(content)
  const stdio = [raw?.stdout, raw?.stderr].filter((part): part is string => typeof part === 'string')
  // The ACP presentation is authoritative when present; do not dump arbitrary opaque
  // rawOutput (which may contain binary data or private metadata) to the transcript.
  const reported = preferred.length ? preferred : stdio.length ? stdio
    : typeof rawOutput === 'string' ? [rawOutput]
      : typeof raw?.output === 'string' ? [raw.output] : contentText(raw?.content)
  if (!reported.length) return {}
  const parts = reported.filter(Boolean)
  let output = ''
  let truncated = raw?.truncated === true
  for (const part of parts) {
    const join = output && !output.endsWith('\n') ? '\n' : ''
    const available = TOOL_OUTPUT_LIMIT - output.length - join.length
    if (available <= 0) { truncated = true; break }
    if (part.length > available) {
      output += join + part.slice(0, available).replace(/[\uD800-\uDBFF]$/u, '')
      truncated = true
      break
    }
    output += join + part
  }
  return { output, ...(truncated ? { outputTruncated: true } : {}) }
}

function toolDiff(content: unknown): AntigravityToolDiff | undefined {
  if (!Array.isArray(content)) return undefined
  const rec = content.map(object).find(block => block?.type === 'diff')
  if (!rec) return undefined
  return {
    ...(typeof rec.path === 'string' ? { path: rewriteFileUri(rec.path) } : {}),
    ...(typeof rec.oldText === 'string' ? { oldText: rec.oldText } : {}),
    ...(typeof rec.newText === 'string' ? { newText: rec.newText } : {}),
    ...(typeof rec.unified === 'string' ? { unified: rec.unified } : {}),
  }
}

export function extractChunkText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!content || typeof content !== 'object') return ''
  const rec = content as Record<string, unknown>
  if (typeof rec.text === 'string') return rec.text
  return ''
}

export function finishReasonFromStop(stopReason: string, failureMessage?: string): FinishReason {
  switch (stopReason) {
    case 'end_turn':
      return { kind: 'stop' }
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'cancelled':
      return {
        kind: 'aborted',
        failure: {
          code: 'ABORTED',
          message: failureMessage ?? 'Antigravity generation was cancelled.',
        },
      }
    case 'refusal':
      return {
        kind: 'error',
        failure: {
          code: 'REFUSAL',
          message: failureMessage ?? 'Antigravity refused to complete this request.',
        },
      }
    default:
      return { kind: 'stop' }
  }
}

/**
 * Translates ACP `session/update` notifications into DSH `StreamChunk`s and
 * durable `plugin:antigravity/*` timeline records.
 *
 * Key guarantees:
 * 1. `reasoning-delta` is strictly reserved for `agent_thought_chunk`.
 * 2. Tool calls, plans, commands, and subagents persist via `appendPluginRecord`.
 * 3. Multi-segment `text → tool → text` (and mid-turn steers) close and re-open
 *    distinct indexed blocks without swallowing characters or scrambling order.
 */
export class EventMapper {
  private readonly callbacks: EventMapperCallbacks
  private readonly toolCalls = new Map<string, ToolCallTrackerEntry>()
  /**
   * toolCallIds already identified as agy's step list. A later `tool_call_update`
   * often carries only `{toolCallId, status}`; without this, the completed update
   * would fall through and be published as a generic "Run update_steps" row.
   */
  private readonly stepsCalls = new Set<string>()
  private activeBlock: ActiveBlockState | undefined
  private nextIndex = 0
  private lastPlanFingerprint = ''
  private emittedTextChars = 0
  private emittedUsage: AcpUsageSnapshot | undefined
  private turn: number
  private step: number

  constructor(callbacks: EventMapperCallbacks = {}) {
    this.callbacks = callbacks
    this.turn = callbacks.turn ?? 1
    this.step = callbacks.step ?? 1
  }

  get hasText(): boolean {
    return this.emittedTextChars > 0
  }

  get latestUsage(): AcpUsageSnapshot | undefined {
    return this.emittedUsage
  }

  setTurnStep(turn: number, step: number): void {
    this.turn = turn
    this.step = step
  }

  /**
   * Flush and seal the currently open text or reasoning block without ending the
   * whole stream. Used when transitioning across tool calls or mid-turn steers.
   */
  sealActiveBlock(): StreamChunk[] {
    if (!this.activeBlock) return []
    const chunks: StreamChunk[] = []
    const block = this.activeBlock
    this.activeBlock = undefined

    const tail = block.rewriter.flush()
    if (tail) {
      block.content += tail
      if (block.kind === 'text') {
        this.emittedTextChars += tail.length
        chunks.push({ type: 'text-delta', index: block.index, text: tail })
      } else {
        chunks.push({ type: 'reasoning-delta', index: block.index, text: tail })
      }
    }

    const finished: ContentBlock =
      block.kind === 'text'
        ? { type: 'text', text: block.content }
        : { type: 'reasoning', text: block.content }
    chunks.push({ type: 'block-end', index: block.index, block: finished })
    return chunks
  }

  private ensureBlock(kind: 'text' | 'reasoning'): { block: ActiveBlockState; chunks: StreamChunk[] } {
    const chunks: StreamChunk[] = []
    if (this.activeBlock && this.activeBlock.kind !== kind) {
      chunks.push(...this.sealActiveBlock())
    }
    if (!this.activeBlock) {
      const index = this.nextIndex++
      this.activeBlock = {
        index,
        kind,
        rewriter: new MarkdownFileLinkRewriter(),
        content: '',
      }
      chunks.push({ type: 'block-start', index, blockType: kind })
    }
    return { block: this.activeBlock, chunks }
  }

  /** Append synthetic text (e.g. silent `/compact` completion receipt). */
  appendSyntheticText(text: string): StreamChunk[] {
    if (!text) return []
    const { block, chunks } = this.ensureBlock('text')
    const rewritten = block.rewriter.push(text) + block.rewriter.flush()
    if (rewritten) {
      block.content += rewritten
      this.emittedTextChars += rewritten.length
      chunks.push({ type: 'text-delta', index: block.index, text: rewritten })
    }
    chunks.push(...this.sealActiveBlock())
    return chunks
  }

  update(rawUpdate: Record<string, unknown> | undefined, publish: PublishRecord = publishImmediately): StreamChunk[] {
    if (!rawUpdate || typeof rawUpdate !== 'object') return []
    const kind = String(rawUpdate.sessionUpdate ?? '')

    if (kind === 'agent_thought_chunk') {
      const text = extractChunkText(rawUpdate.content)
      if (!text) return []
      const { block, chunks } = this.ensureBlock('reasoning')
      const out = block.rewriter.push(text)
      if (out) {
        block.content += out
        chunks.push({ type: 'reasoning-delta', index: block.index, text: out })
      }
      return chunks
    }

    if (kind === 'agent_message_chunk') {
      const text = extractChunkText(rawUpdate.content)
      if (!text) return []
      const { block, chunks } = this.ensureBlock('text')
      const out = block.rewriter.push(text)
      if (out) {
        block.content += out
        this.emittedTextChars += out.length
        chunks.push({ type: 'text-delta', index: block.index, text: out })
      }
      return chunks
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = rawUpdate.toolCallId
      if (typeof id !== 'string' || !id.trim()) return []
      const known = this.toolCalls.get(id)
      const stepsCall = this.stepsCalls.has(id)
        || isUpdateStepsTool(nonempty(rawUpdate.name) ?? known?.toolName, nonempty(rawUpdate.title) ?? known?.title)
      // Progress/result updates belong to the original row. They must not cut
      // an unrelated block (including a Markdown link streaming mid-update).
      const first = known === undefined
      const chunks = stepsCall
        ? this.sealBeforeSteps(rawUpdate)
        : first && this.callbacks.showToolUpdates !== false ? this.sealActiveBlock() : []
      this.handleToolCallUpdate(id, rawUpdate, publish)
      return chunks
    }

    if (kind === 'plan' || kind === 'plan_update') {
      const chunks = this.sealActiveBlock()
      publish(() => this.handlePlanUpdate(rawUpdate))
      return chunks
    }

    if (kind === 'usage_update') {
      return this.handleUsageUpdate(rawUpdate)
    }

    if (kind === 'session_info_update') {
      const title = typeof rawUpdate.title === 'string' ? rawUpdate.title.trim() : undefined
      if (title) this.callbacks.onSessionInfoUpdate?.({ title })
      return []
    }

    if (kind === 'available_commands_update') {
      const rawList = Array.isArray(rawUpdate.availableCommands) ? rawUpdate.availableCommands : []
      const commands: AcpAvailableCommand[] = []
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        if (typeof rec.name !== 'string' || !rec.name.trim()) continue
        const input = rec.input as Record<string, unknown> | undefined
        commands.push({
          name: rec.name.trim(),
          ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
          ...(typeof input?.hint === 'string' ? { inputHint: input.hint } : {}),
        })
      }
      this.callbacks.onAvailableCommandsUpdate?.(commands)
      return []
    }

    if (kind === 'current_mode_update') {
      const modeId = String(rawUpdate.currentModeId ?? '')
      if (modeId === 'default' || modeId === 'accept-edits' || modeId === 'plan') {
        this.callbacks.onModeUpdate?.(modeId)
      }
      return []
    }

    if (kind === 'config_option_update') {
      const options = Array.isArray(rawUpdate.configOptions)
        ? (rawUpdate.configOptions as AcpConfigOption[])
        : undefined
      if (options) this.callbacks.onConfigOptionsUpdate?.(options)
      return []
    }

    return []
  }

  /**
   * A changed plan replaces the tool row with the plan card, so text in flight
   * must close first. The identical payload agy repeats on `completed` only gets
   * fingerprint-checked away, so it must NOT split a text block for nothing.
   */
  private sealBeforeSteps(update: Record<string, unknown>): StreamChunk[] {
    const entries = planEntriesFromSteps(update.rawInput)
    if (entries === undefined || planFingerprint(entries) === this.lastPlanFingerprint) return []
    return this.sealActiveBlock()
  }

  private handleToolCallUpdate(toolCallId: string, update: Record<string, unknown>, publish: PublishRecord): void {
    const existing = this.toolCalls.get(toolCallId)
    const toolName = nonempty(update.name) ?? existing?.toolName
    if (this.stepsCalls.has(toolCallId)
      || isUpdateStepsTool(toolName, nonempty(update.title) ?? existing?.title)) {
      this.handleStepsCall(toolCallId, update, publish)
      // A step list is plan state, not an execution row: no tool-call record is
      // written, so the transcript shows PlanCard / native todo instead of a
      // meaningless "Run update_steps" tool card.
      return
    }
    const mcpServer = nonempty(update.mcpServer) ?? existing?.mcpServer
    const incoming = normalizeStatus(update.status)
    const status = settled(existing?.status) && !settled(incoming)
      ? existing!.status : incoming ?? existing?.status ?? 'pending'
    const rawOutput = object(update.rawOutput)
    const exit = update.exitCode ?? rawOutput?.exitCode ?? rawOutput?.exit_code
    const exitCode = Number.isSafeInteger(exit) ? (exit as number) || 0 : existing?.exitCode
    const error = nonempty(update.error) ?? nonempty(rawOutput?.error) ?? existing?.error
    const input = update.rawInput !== undefined ? update.rawInput : existing?.input
    const nextOutput = toolOutput(update.content, update.rawOutput)
    const output = update.content != null || nextOutput.output !== undefined
      ? nextOutput
      : { ...(existing?.output !== undefined ? { output: existing.output } : {}),
          ...(existing?.outputTruncated ? { outputTruncated: true } : {}) }
    const diff = update.content != null ? toolDiff(update.content) : existing?.diff
    const locations = extractLocations(update.locations) ?? existing?.locations
    const record: ToolCallTrackerEntry = {
      toolCallId,
      title: nonempty(update.title) ?? existing?.title ?? toolName ?? 'Antigravity Tool',
      kind: nonempty(update.kind) ?? existing?.kind ?? 'other',
      beforeBlock: existing?.beforeBlock ?? this.nextIndex,
      status,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(mcpServer !== undefined ? { mcpServer } : {}),
      ...(input !== undefined ? { input } : {}),
      ...output,
      ...(diff !== undefined ? { diff } : {}),
      ...(locations !== undefined ? { locations } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(error !== undefined ? { error } : {}),
    }
    this.toolCalls.set(toolCallId, record)
    this.publishTool(record, publish)
  }

  private publishTool(record: ToolCallTrackerEntry, publish: PublishRecord): void {
    if (this.callbacks.showToolUpdates === false) return
    const snapshot = { ...record, turn: this.turn, step: this.step, updatedAt: Date.now() }
    publish(() => emitPluginRecord(this.callbacks.session, PLUGIN_RECORD_TYPES.toolCall, snapshot))
  }

  /** An ACP prompt that was cancelled cannot leave its still-open rows spinning. */
  cancelOpenCalls(): void {
    for (const [id, record] of this.toolCalls) {
      if (settled(record.status)) continue
      const cancelled = { ...record, status: 'cancelled' } as const
      this.toolCalls.set(id, cancelled)
      this.publishTool(cancelled, publishImmediately)
    }
  }

  /**
   * Translate one `update_steps` call into plan state.
   *
   * The call id is remembered even when the payload is unusable, because the
   * `completed` update that follows normally carries no `name` and would
   * otherwise become a generic tool row.
   */
  private handleStepsCall(toolCallId: string, update: Record<string, unknown>, publish: PublishRecord): void {
    this.stepsCalls.add(toolCallId)
    const entries = planEntriesFromSteps(update.rawInput)
    // A status-only echo (no `steps`) must leave the list alone; a repeated
    // identical list is removed by the shared fingerprint guard in applyPlan,
    // which is also what keeps this path and the ACP `plan` path from fighting.
    if (entries !== undefined) publish(() => this.applyPlan(entries))
  }

  private handlePlanUpdate(update: Record<string, unknown>): void {
    const rawEntries = Array.isArray(update.entries) ? update.entries : []
    const entries: AntigravityPlanEntry[] = []
    for (const raw of rawEntries.slice(0, MAX_STEPS)) {
      if (!raw || typeof raw !== 'object') continue
      const rec = raw as Record<string, unknown>
      const content = typeof rec.content === 'string'
        ? rec.content.trim()
        : typeof rec.title === 'string'
          ? rec.title.trim()
          : ''
      if (!content) continue
      entries.push({
        ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
        content,
        status: normalizePlanStatus(rec.status),
        ...(typeof rec.priority === 'string' ? { priority: rec.priority } : {}),
      })
    }
    const markdown = typeof update.markdown === 'string' ? update.markdown.slice(0, 2000) : undefined
    this.applyPlan(entries, markdown)
  }

  /**
   * Publish one whole plan as DSH's NATIVE todo list, and nothing else.
   *
   * agy reports the same steps twice: as an ACP `plan` event and as the
   * `update_steps` tool call, so both sources land here and whichever arrives
   * later wins; an identical payload from the other source is a no-op.
   *
   * This used to ALSO write a durable `plugin:antigravity/plan` record drawn by
   * a private PlanCard. Once the todo mirror existed that card was a second,
   * redundant rendering of the same steps in the transcript, which is exactly
   * what the user sees as "an extra plan" — the native panel is the one
   * surface, so the private record is gone.
   */
  private applyPlan(entries: readonly AntigravityPlanEntry[], markdown?: string): void {
    const fingerprint = planFingerprint(entries, markdown)
    if (fingerprint === this.lastPlanFingerprint) return
    this.lastPlanFingerprint = fingerprint

    // Always mirrored, including the empty list: `todo/write` replaces the whole
    // list, so skipping it would leave the previous plan showing.
    emitTodoWrite(this.callbacks.session, entries)
  }

  private handleUsageUpdate(update: Record<string, unknown>): StreamChunk[] {
    const reported = typeof update.used === 'number' && Number.isFinite(update.used) ? update.used : 0
    const size = typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0
      ? update.size
      : 1_048_576
    // Occupancy cannot exceed the window. Some agy builds report a figure that
    // counts more than "tokens currently in the window" (a session-cumulative
    // read, measured live as 2.4M against a 1.05M window); forwarding it
    // unclamped pegs the context meter at 100% and prints six-digit token
    // counts. Clamping here — not only in the turn's final sample — keeps the
    // live sample DSH folds into `contextPressure` inside the window.
    const used = Math.min(Math.max(0, Math.round(reported)), size)
    const metaAgy = (update._meta as Record<string, unknown> | undefined)?.antigravity as
      | Record<string, unknown>
      | undefined
    const tier = typeof metaAgy?.tier === 'string' ? metaAgy.tier : undefined
    const snapshot: AcpUsageSnapshot = {
      used,
      size,
      ...(tier ? { tier } : {}),
    }
    this.emittedUsage = snapshot
    this.callbacks.onUsageUpdate?.(snapshot)

    const tokenUsage: TokenUsage = {
      inputTokens: used,
      outputTokens: 0,
      totalTokens: used,
    }
    return [{ type: 'usage', usage: tokenUsage }]
  }

  end(): StreamChunk[] {
    return this.sealActiveBlock()
  }
}
