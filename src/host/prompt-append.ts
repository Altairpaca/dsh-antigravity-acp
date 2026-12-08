import type { PromptAppendPreview, PromptAppendSectionPreview } from '../shared/types.ts'

export interface AssembledSectionLike {
  readonly name: string
  readonly text: string
  readonly interpolate?: boolean
}

export interface SystemPromptServiceLike {
  assemble(context?: Record<string, unknown>): Promise<{
    readonly sections: readonly AssembledSectionLike[]
    readonly variables?: Readonly<Record<string, string | undefined>>
  }>
}

export interface SkillSummaryLike {
  readonly name: string
  readonly description?: string
  readonly disableModelInvocation?: boolean
  readonly modelInvocable?: boolean
}

export interface SkillsServiceLike {
  snapshot?(options?: Record<string, unknown>): Promise<{
    readonly skills: readonly SkillSummaryLike[]
    readonly complete?: boolean
  }>
  list?(options?: Record<string, unknown>): Promise<readonly SkillSummaryLike[]>
}

export interface AgentPresetRegistryLike {
  presetForSession?(session: unknown): string | null
  serviceFor?(agent: unknown, serviceName: string): unknown
}

export interface PromptAppendContextLike {
  agentPresets?: AgentPresetRegistryLike
  systemPrompt?: SystemPromptServiceLike
  skills?: SkillsServiceLike
  workingDirectory?: { get?(session: unknown): string }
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
function getOptionalService<T>(
  ctx: PromptAppendContextLike,
  name: 'agentPresets' | 'systemPrompt' | 'skills' | 'workingDirectory',
): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get(name) as T | undefined
  }
  return ctx[name] as T | undefined
}

const TEMPLATE_VAR = /\{\{([a-z][a-z0-9_]*)\}\}/g

export function interpolatePromptVariables(
  text: string,
  variables: Readonly<Record<string, string | undefined>>,
): string {
  return text.replace(TEMPLATE_VAR, (full, name: string) => {
    const value = variables[name]
    return typeof value === 'string' ? value : full
  })
}

async function resolveSkillCatalogSection(params: {
  ctx: PromptAppendContextLike
  agent?: { readonly id?: string; readonly session?: unknown }
}): Promise<string | undefined> {
  const skillsService = getOptionalService<SkillsServiceLike>(params.ctx, 'skills')
  if (!skillsService) return undefined
  const wd = getOptionalService<{ get?(session: unknown): string }>(params.ctx, 'workingDirectory')
  let cwd: string | undefined
  if (params.agent?.session && wd?.get) {
    try { cwd = wd.get(params.agent.session) } catch { cwd = undefined }
  }
  const lookup: Record<string, unknown> = {
    ...(cwd ? { cwd } : {}),
    ...(params.agent ? { scope: params.agent } : {}),
  }
  try {
    let items: readonly SkillSummaryLike[] = []
    if (typeof skillsService.snapshot === 'function') {
      const snap = await skillsService.snapshot(lookup)
      items = snap?.skills ?? []
    } else if (typeof skillsService.list === 'function') {
      items = (await skillsService.list(lookup)) ?? []
    }
    const invocable = items.filter(s => s.disableModelInvocation !== true && s.modelInvocable !== false)
    if (invocable.length === 0) return undefined
    const lines = invocable.map(s => {
      const desc = (s.description ?? '').replace(/\s+/g, ' ').trim()
      return desc ? `- \`${s.name}\`: ${desc}` : `- \`${s.name}\``
    })
    return [
      'The following DSH session skills are available via the `skill` MCP tool. Call `skill` with the exact skill name before acting when a task matches a skill:',
      '<available_skills>',
      ...lines,
      '</available_skills>',
    ].join('\n')
  } catch {
    return undefined
  }
}

export async function buildPromptAppendPreview(params: {
  ctx: PromptAppendContextLike
  agent?: {
    readonly id?: string
    readonly session?: unknown
    readonly model?: { current?(): { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | undefined }
  }
  includeMemoryGuidance?: boolean
  allowMemoryWrite?: boolean
  includeSkillCatalog?: boolean
}): Promise<PromptAppendPreview> {
  const agentPresets = getOptionalService<AgentPresetRegistryLike>(params.ctx, 'agentPresets')
  const presetId = params.agent?.session
    ? (agentPresets?.presetForSession?.(params.agent.session) ?? null)
    : null

  const scopedSystemPrompt =
    getOptionalService<SystemPromptServiceLike>(params.ctx, 'systemPrompt')
    ?? (params.agent ? (agentPresets?.serviceFor?.(params.agent, 'systemPrompt') as SystemPromptServiceLike | undefined) : undefined)

  const currentModel = params.agent?.model?.current?.()
  const modelSelection = currentModel?.provider && currentModel?.model ? currentModel : undefined

  const sectionPreviews: PromptAppendSectionPreview[] = []
  const includedChunks: string[] = []

  if (scopedSystemPrompt?.assemble) {
    const assembly = await scopedSystemPrompt.assemble({
      signal: new AbortController().signal,
      ...(params.agent ? { scope: params.agent, agent: params.agent } : {}),
      ...(params.agent?.session ? { session: params.agent.session } : {}),
      ...(modelSelection ? { modelSelection } : {}),
    })

    const variables: Record<string, string | undefined> = {
      ...(assembly.variables ?? {}),
    }
    if (variables.model === undefined && currentModel?.model) {
      variables.model = currentModel.model
    }

    for (const section of assembly.sections ?? []) {
      const rawText = (section.text ?? '').trim()
      if (!rawText) continue
      const interpolated = section.interpolate === false
        ? rawText
        : interpolatePromptVariables(rawText, variables).trim()
      if (!interpolated) continue

      const decision = classifyPromptSection(section.name, {
        includeMemoryGuidance: params.includeMemoryGuidance,
      })

      let finalText = interpolated
      if (decision.include && MEMORY_SECTIONS.has(section.name.trim().toLowerCase())) {
        finalText = sanitizeMemoryGuidance(interpolated, params.allowMemoryWrite === true)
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
  }

  if (params.includeSkillCatalog) {
    const skillText = await resolveSkillCatalogSection({ ctx: params.ctx, agent: params.agent })
    if (skillText) {
      sectionPreviews.push({
        name: 'skills:catalog',
        included: true,
        reason: 'DSH skill catalog (skill MCP tool enabled)',
        charCount: skillText.length,
        preview: skillText.slice(0, 200),
      })
      includedChunks.push(skillText)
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
