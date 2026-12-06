import type { PromptAppendPreview, PromptAppendSectionPreview } from '../shared/types.ts'

export interface AssembledSectionLike {
  readonly name: string
  readonly text: string
}

export interface SystemPromptServiceLike {
  assemble(context?: Record<string, unknown>): Promise<{
    readonly sections: readonly AssembledSectionLike[]
  }>
}

export interface AgentPresetRegistryLike {
  presetForSession?(session: unknown): string | null
  serviceFor?(agent: unknown, serviceName: string): unknown
}

export interface PromptAppendContextLike {
  agentPresets?: AgentPresetRegistryLike
  systemPrompt?: SystemPromptServiceLike
  get?(service: string): unknown
}

const MAX_APPEND_CHARS = 24_000

/**
 * Sections explicitly EXCLUDED from `_meta.antigravity.systemPrompt.append`.
 * Compliance & hygiene: never pass DSH low-level tool instructions, harness identity,
 * or `dsh-context` sections into `agy acp`, and never override `agy`'s own system prompt.
 */
const EXCLUDED_EXACT = new Set<string>([
  'dsh-context:prompt-prefix',
  'dsh-context:prompt-suffix',
  'genui:native',
  'harness:identity',
  'harness:source',
  'web:surface',
  'plan:policy',
  'team:policy',
  'ptc:only',
  'mcp:servers',
  'tools:sdk',
  'file:reference',
  'deliverable:file-references',
])

const EXCLUDED_PREFIXES = [
  'dsh-context:',
  'tool:',
  'tools:',
  'tool-',
  'harness:',
  'subagent:',
  'bash:',
  'fs:',
  'edit:',
  'todo:',
  'plan:',
  'terminal:',
  'sandbox:',
  'workflow:',
  'ptc:',
]

const INCLUDED_EXACT = new Set<string>([
  'deployment:persona-prefix',
  'deployment:persona-suffix',
  'genui:fence',
  'genui:reference',
])

const INCLUDED_PREFIXES = [
  'deployment:persona',
  'persona:',
  'instructions:',
  'agent-instructions:',
  'preset:',
  'genui:fence',
  'genui:reference',
]

const MEMORY_SECTIONS = new Set<string>([
  'memory:policy',
  'memory:rules',
  'memory:procedures',
])

export function classifyPromptSection(
  name: string,
  options: { includeMemoryGuidance?: boolean } = {},
): { include: boolean; reason: string } {
  const lower = name.trim().toLowerCase()
  if (!lower) return { include: false, reason: 'empty section name' }

  if (EXCLUDED_EXACT.has(lower) || EXCLUDED_PREFIXES.some(p => lower.startsWith(p))) {
    return { include: false, reason: 'excluded DSH runtime/tool/context section' }
  }

  if (INCLUDED_EXACT.has(lower) || INCLUDED_PREFIXES.some(p => lower.startsWith(p))) {
    return { include: true, reason: 'persona, instructions, or GenUI fence syntax' }
  }

  if (MEMORY_SECTIONS.has(lower)) {
    if (options.includeMemoryGuidance) {
      return { include: true, reason: 'memory read-only guidance (memory gateway enabled)' }
    }
    return { include: false, reason: 'memory guidance skipped (memory gateway disabled)' }
  }

  return { include: false, reason: 'unlisted section (fail-closed default)' }
}

/**
 * Strip write-operation directives from memory policy guidance when write tools
 * are disabled, preserving read-only recall guidance cleanly.
 */
function sanitizeMemoryGuidance(text: string, allowWrite: boolean): string {
  if (allowWrite) return text
  const lines = text.split('\n')
  const filtered = lines.filter(line => !/\b(memory_save|memory_forget|memory_move|memory_block|memory_hooks)\b/i.test(line))
  return `${filtered.join('\n').trim()}\n(Note: Memory MCP gateway is currently read-only; write operations are disabled.)`
}

/**
 * Extract non-tool persona/instructions + `@changfenhuang/dsh-genui` fence syntax
 * for one DSH Session via `ctx.agentPresets.presetForSession` + `ctx.systemPrompt.assemble`,
 * filtering out DSH low-level tool sections and `dsh-context`.
 *
 * Output is strictly intended for `_meta.antigravity.systemPrompt.append` (append-only).
 */
function getOptionalService<T>(ctx: PromptAppendContextLike, name: 'agentPresets' | 'systemPrompt'): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get(name) as T | undefined
  }
  return ctx[name] as T | undefined
}

export async function buildPromptAppendPreview(params: {
  ctx: PromptAppendContextLike
  agent?: { readonly id?: string; readonly session?: unknown }
  includeMemoryGuidance?: boolean
  allowMemoryWrite?: boolean
}): Promise<PromptAppendPreview> {
  const agentPresets = getOptionalService<AgentPresetRegistryLike>(params.ctx, 'agentPresets')
  const presetId = params.agent?.session
    ? (agentPresets?.presetForSession?.(params.agent.session) ?? null)
    : null

  const scopedSystemPrompt =
    (params.agent ? (agentPresets?.serviceFor?.(params.agent, 'systemPrompt') as SystemPromptServiceLike | undefined) : undefined)
    ?? getOptionalService<SystemPromptServiceLike>(params.ctx, 'systemPrompt')

  if (!scopedSystemPrompt?.assemble) {
    return {
      presetId,
      appendText: '',
      totalChars: 0,
      sections: [],
    }
  }

  const assembly = await scopedSystemPrompt.assemble({
    signal: new AbortController().signal,
    ...(params.agent ? { scope: params.agent, agent: params.agent } : {}),
    ...(params.agent?.session ? { session: params.agent.session } : {}),
  })

  const sectionPreviews: PromptAppendSectionPreview[] = []
  const includedChunks: string[] = []

  for (const section of assembly.sections ?? []) {
    const rawText = (section.text ?? '').trim()
    if (!rawText) continue
    const decision = classifyPromptSection(section.name, {
      includeMemoryGuidance: params.includeMemoryGuidance,
    })

    let finalText = rawText
    if (decision.include && MEMORY_SECTIONS.has(section.name.trim().toLowerCase())) {
      finalText = sanitizeMemoryGuidance(rawText, params.allowMemoryWrite === true)
    }

    sectionPreviews.push({
      name: section.name,
      included: decision.include,
      reason: decision.reason,
      charCount: finalText.length,
      preview: finalText.slice(0, 200),
    })

    if (decision.include && finalText.length > 0) {
      includedChunks.push(finalText)
    }
  }

  let appendText = includedChunks.join('\n\n').trim()
  if (appendText.length > MAX_APPEND_CHARS) {
    appendText = appendText.slice(0, MAX_APPEND_CHARS)
  }

  return {
    presetId,
    appendText,
    totalChars: appendText.length,
    sections: sectionPreviews,
  }
}
