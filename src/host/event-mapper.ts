import type { ContentBlock, FinishReason, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, Session, type PluginRecordMap, type PluginRecordType } from '@deepseek-ai/dsh-session'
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
  session.append?.(type, data, { ignorable: true })
}

/** Write DSH native `todo/write` event to drive `TodoPanel` in sync with ACP `plan`. */
export function emitTodoWrite(
  session: Session | SessionLogTarget | undefined,
  entries: readonly AntigravityPlanEntry[],
): void {
  if (!session) return
  const todos = entries.map(entry => ({
    content: entry.content,
    status: entry.status,
  }))
  if (session instanceof Session) {
    ;(session as unknown as { append(type: string, data: unknown): void }).append('todo/write', { todos })
    return
  }
  session.append?.('todo/write', { todos })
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

interface ToolCallTrackerEntry {
  toolCallId: string
  title: string
  kind: string
  status: AntigravityToolCallRecord['status']
  input?: unknown
  output?: string
  diff?: AntigravityToolDiff
  locations?: AntigravityToolLocation[]
  exitCode?: number
  error?: string
}

function normalizeStatus(raw: unknown): AntigravityToolCallRecord['status'] {
  const value = String(raw ?? '').toLowerCase()
  if (value === 'completed' || value === 'done' || value === 'succeeded') return 'completed'
  if (value === 'failed' || value === 'error') return 'failed'
  if (value === 'cancelled' || value === 'canceled') return 'cancelled'
  if (value === 'in_progress' || value === 'running') return 'in_progress'
  return 'pending'
}

function normalizePlanStatus(raw: unknown): AntigravityPlanEntry['status'] {
  const value = String(raw ?? '').toLowerCase()
  if (value === 'completed' || value === 'done') return 'completed'
  if (value === 'in_progress' || value === 'running' || value === 'active') return 'in_progress'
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
  return out.length ? out : undefined
}

function extractDiffAndOutput(content: unknown): { diff?: AntigravityToolDiff; output?: string } {
  if (!Array.isArray(content)) {
    if (typeof content === 'string') return { output: content.slice(0, 4000) }
    return {}
  }
  let diff: AntigravityToolDiff | undefined
  const textParts: string[] = []

  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.type === 'diff') {
      diff = {
        ...(typeof rec.path === 'string' ? { path: rewriteFileUri(rec.path) } : {}),
        ...(typeof rec.oldText === 'string' ? { oldText: rec.oldText } : {}),
        ...(typeof rec.newText === 'string' ? { newText: rec.newText } : {}),
        ...(typeof rec.unified === 'string' ? { unified: rec.unified } : {}),
      }
      continue
    }
    if (rec.type === 'content' && rec.content && typeof rec.content === 'object') {
      const inner = rec.content as Record<string, unknown>
      if (inner.type === 'text' && typeof inner.text === 'string') {
        textParts.push(inner.text)
      }
      continue
    }
    if (rec.type === 'text' && typeof rec.text === 'string') {
      textParts.push(rec.text)
    }
  }

  const output = textParts.length ? textParts.join('\n').slice(0, 4000) : undefined
  return {
    ...(diff ? { diff } : {}),
    ...(output ? { output } : {}),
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

  update(rawUpdate: Record<string, unknown> | undefined): StreamChunk[] {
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
      // Seal any active text/reasoning block so post-tool text opens a fresh segment in exact order.
      const chunks = this.sealActiveBlock()
      this.handleToolCallUpdate(rawUpdate, kind === 'tool_call')
      return chunks
    }

    if (kind === 'plan' || kind === 'plan_update') {
      const chunks = this.sealActiveBlock()
      this.handlePlanUpdate(rawUpdate)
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

  private handleToolCallUpdate(update: Record<string, unknown>, isStart: boolean): void {
    const toolCallId = String(update.toolCallId ?? `tc_${this.toolCalls.size + 1}`)
    const existing = this.toolCalls.get(toolCallId)
    const extracted = extractDiffAndOutput(update.content)
    const locations = extractLocations(update.locations)

    const merged: ToolCallTrackerEntry = {
      toolCallId,
      title: typeof update.title === 'string' && update.title.trim()
        ? update.title.trim()
        : existing?.title ?? 'Antigravity Tool',
      kind: typeof update.kind === 'string' && update.kind.trim()
        ? update.kind.trim()
        : existing?.kind ?? 'other',
      status: update.status !== undefined
        ? normalizeStatus(update.status)
        : existing?.status ?? (isStart ? 'in_progress' : 'in_progress'),
      input: update.rawInput !== undefined ? update.rawInput : existing?.input,
      output: extracted.output ?? existing?.output,
      diff: extracted.diff ?? existing?.diff,
      locations: locations ?? existing?.locations,
      exitCode: typeof update.exitCode === 'number'
        ? update.exitCode
        : typeof (update.rawOutput as Record<string, unknown> | undefined)?.exitCode === 'number'
          ? ((update.rawOutput as Record<string, unknown>).exitCode as number)
          : existing?.exitCode,
      error: typeof update.error === 'string'
        ? update.error
        : typeof (update.rawOutput as Record<string, unknown> | undefined)?.error === 'string'
          ? String((update.rawOutput as Record<string, unknown>).error)
          : existing?.error,
    }
    this.toolCalls.set(toolCallId, merged)

    if (this.callbacks.showToolUpdates !== false) {
      emitPluginRecord(this.callbacks.session, PLUGIN_RECORD_TYPES.toolCall, {
        turn: this.turn,
        step: this.step,
        toolCallId: merged.toolCallId,
        title: merged.title,
        kind: merged.kind,
        status: merged.status,
        ...(merged.input !== undefined ? { input: merged.input } : {}),
        ...(merged.output !== undefined ? { output: merged.output } : {}),
        ...(merged.diff !== undefined ? { diff: merged.diff } : {}),
        ...(merged.locations !== undefined ? { locations: merged.locations } : {}),
        ...(merged.exitCode !== undefined ? { exitCode: merged.exitCode } : {}),
        ...(merged.error !== undefined ? { error: merged.error } : {}),
        updatedAt: Date.now(),
      })
    }
  }

  private handlePlanUpdate(update: Record<string, unknown>): void {
    const rawEntries = Array.isArray(update.entries) ? update.entries : []
    const entries: AntigravityPlanEntry[] = []
    for (const raw of rawEntries.slice(0, 50)) {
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
    const fingerprint = JSON.stringify({ entries, markdown })
    if (fingerprint === this.lastPlanFingerprint) return
    this.lastPlanFingerprint = fingerprint

    emitPluginRecord(this.callbacks.session, PLUGIN_RECORD_TYPES.plan, {
      turn: this.turn,
      step: this.step,
      entries,
      ...(markdown ? { markdown } : {}),
      updatedAt: Date.now(),
    })

    if (entries.length > 0) {
      emitTodoWrite(this.callbacks.session, entries)
    }
  }

  private handleUsageUpdate(update: Record<string, unknown>): StreamChunk[] {
    const used = typeof update.used === 'number' && Number.isFinite(update.used) ? update.used : 0
    const size = typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0
      ? update.size
      : 1_048_576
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
