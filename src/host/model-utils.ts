import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { ReasoningEffortId, type LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm'
import { MAX_SINGLE_IMAGE_BYTES, MAX_TURN_IMAGE_BYTES } from '../shared/constants.ts'
import { createLlmError } from './errors.ts'

export interface DshMessageLike {
  readonly id?: string
  readonly role: string
  readonly content: string | readonly DshContentBlockLike[]
  readonly source?: { readonly kind?: string }
}

export interface DshContentBlockLike {
  readonly type: string
  readonly text?: string
  readonly attachmentId?: string
  readonly mimeType?: string
  readonly mediaType?: string
  readonly filename?: string
  readonly path?: string
  readonly uri?: string
  readonly width?: number
  readonly height?: number
  readonly bytes?: number
  readonly offloaded?: boolean
  readonly summary?: string
}

export interface AcpConfigOptionEntry {
  readonly value: string
  readonly name?: string
  readonly description?: string
}

export interface AcpConfigOptionGroup {
  readonly options?: readonly AcpConfigOptionEntry[]
}

export interface AcpConfigOption {
  readonly id: string
  readonly category?: string
  readonly name?: string
  readonly currentValue?: string
  readonly options?: readonly (AcpConfigOptionEntry | AcpConfigOptionGroup)[]
}

export interface AcpPromptBlock {
  readonly type: 'text' | 'image' | 'resource'
  readonly text?: string
  readonly data?: string
  readonly mimeType?: string
  readonly resource?: {
    readonly uri: string
    readonly mimeType?: string
    readonly text: string
  }
}

export interface AttachmentsServiceLike {
  readImageRequest?(
    attachmentId: string,
    target: { width?: number; height?: number; maxBytes: number },
    signal?: AbortSignal,
  ): Promise<{ data: Uint8Array | Buffer | string; mimeType?: string }>
  readImage?(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<{ data: Uint8Array | Buffer | string; mimeType?: string }>
  readText?(attachmentId: string, signal?: AbortSignal): Promise<{ text: string; mimeType?: string; filename?: string }>
}

export function isAcpId(value: unknown): value is string {
  // IDs are opaque. Reject unusable IDs rather than trimming/aliasing them on dispatch.
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value)
}

export function acpDisplayText(value: unknown, maxLength = 256): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, maxLength).trimEnd() || undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function optionEntries(option: AcpConfigOption | undefined): AcpConfigOptionEntry[] {
  if (!Array.isArray(option?.options)) return []
  const result = new Map<string, AcpConfigOptionEntry>()
  const add = (raw: unknown): void => {
    const entry = record(raw)
    const value = entry?.value
    if (!isAcpId(value)) return
    const name = acpDisplayText(entry?.name)
    const description = acpDisplayText(entry?.description, 1024)
    const previous = result.get(value)
    result.set(value, {
      value,
      name: previous?.name ?? name,
      description: previous?.description ?? description,
    })
  }
  for (const raw of option.options as readonly unknown[]) {
    const entry = record(raw)
    if (Array.isArray(entry?.options) && !('value' in entry)) {
      for (const child of entry.options) add(child)
    } else {
      add(entry)
    }
  }
  return [...result.values()]
}

export function findSelectOption(options: unknown, category: 'model' | 'thought_level'): AcpConfigOption | undefined {
  if (!Array.isArray(options)) return undefined
  const matched = (options as readonly unknown[]).map(record).filter(option => option && (
    option.category === category || (option.category == null && option.id === category)
  ))
  if (matched.length !== 1) return undefined
  const raw = matched[0]!
  if (!isAcpId(raw.id) || (raw.type != null && raw.type !== 'select')) return undefined
  if ((options as readonly unknown[]).filter(option => record(option)?.id === raw.id).length !== 1) return undefined
  return {
    id: raw.id,
    category,
    name: acpDisplayText(raw.name),
    currentValue: isAcpId(raw.currentValue) ? raw.currentValue : undefined,
    options: Array.isArray(raw.options) ? optionEntries({ id: raw.id, options: raw.options }) : undefined,
  }
}

export function optionValues(option: AcpConfigOption | undefined): string[] {
  return optionEntries(option).map(entry => entry.value)
}

export function currentModelId(option: AcpConfigOption | undefined): string | undefined {
  const current = option?.currentValue
  if (!isAcpId(current)) return undefined
  const values = optionValues(option)
  // ACP's explicit current model is sufficient when this agent does not list alternatives.
  // A contradictory current ID alongside valid alternatives is not a trustworthy default.
  return values.length === 0 || values.includes(current) ? current : undefined
}

export function reasoningMetadata(
  option: AcpConfigOption | undefined,
  includeCurrentAsDefault = true,
): LlmModelReasoningInfo | undefined {
  const entries = optionEntries(option)
  if (!entries.length) return undefined
  const current = includeCurrentAsDefault ? option?.currentValue : undefined
  return {
    efforts: entries.map(entry => ({
      id: ReasoningEffortId(entry.value),
      name: entry.name ?? entry.value,
      ...(entry.description ? { description: entry.description } : {}),
    })),
    ...(current && entries.some(entry => entry.value === current) ? { defaultEffort: ReasoningEffortId(current) } : {}),
  }
}

export function isHumanMessage(message: DshMessageLike | undefined): boolean {
  if (!message || message.role !== 'user') return false
  const kind = message.source?.kind
  return kind === undefined || kind === 'user'
}

/** DSH agent/team message that may be forwarded when the profile opts in. */
export function isAgentMessage(message: DshMessageLike | undefined): boolean {
  return !!message && message.role === 'user' && message.source?.kind === 'agent-message'
}

/** DSH user-invoked `/skill-name` instructions injected by `@deepseek-ai/dsh-tool-skill`. */
export function isSkillInvocationMessage(message: DshMessageLike | undefined): boolean {
  return !!message && message.role === 'user' && message.source?.kind === 'skill-invocation'
}

/** Human steer, explicit `/skill-name` gesture content, or opt-in DSH agent message. */
export function isForwardableMessage(message: DshMessageLike | undefined, forwardAgentMessages = false): boolean {
  return isHumanMessage(message) || isSkillInvocationMessage(message) || (forwardAgentMessages && isAgentMessage(message))
}

/** Prefix that keeps the AGY-facing text honest about the sender. */
export function agentMessagePrompt(message: DshMessageLike): DshMessageLike {
  if (!isAgentMessage(message)) return message
  const source = message.source as { kind?: string; name?: string; senderName?: string } | undefined
  const from = source?.senderName || source?.name
  const prefix = from ? `[DSH agent message from ${from}]` : '[DSH agent message]'
  const content = typeof message.content === 'string'
    ? `${prefix}\n${message.content}`
    : [{ type: 'text', text: prefix }, ...message.content]
  return { ...message, content }
}

export function messageBlocks(message: DshMessageLike): readonly DshContentBlockLike[] {
  if (typeof message.content === 'string') {
    return [{ type: 'text', text: message.content }]
  }
  return Array.isArray(message.content) ? message.content : []
}

export function messageSignature(message: DshMessageLike): string {
  const canonical = messageBlocks(message).map(block => {
    if (block.type === 'text') return { type: 'text', text: block.text ?? '' }
    if (block.type === 'image') return { type: 'image', attachmentId: block.attachmentId ?? '', offloaded: !!block.offloaded }
    if (block.type === 'file') return { type: 'file', path: block.path ?? block.uri ?? '', attachmentId: block.attachmentId ?? '' }
    return { type: block.type }
  })
  return createHash('sha256')
    .update(JSON.stringify({ role: message.role, source: message.source?.kind ?? 'user', canonical }))
    .digest('hex')
}

/**
 * Stable identifier for a user message used to replace brittle `forwardedUserCount`.
 * Prefers DSH's `message.id` when available, falling back to deterministic ordinal+signature.
 */
export function messageStableId(message: DshMessageLike, humanOrdinal: number): string {
  if (typeof message.id === 'string' && message.id.trim().length > 0) {
    return `id:${message.id}`
  }
  return `ord:${humanOrdinal}:${messageSignature(message).slice(0, 16)}`
}

export interface PendingMessagesAnalysis {
  readonly allHuman: readonly { readonly message: DshMessageLike; readonly key: string; readonly ordinal: number }[]
  readonly pendingHuman: readonly { readonly message: DshMessageLike; readonly key: string; readonly ordinal: number }[]
  readonly hasUnforwardedHostContext: boolean
}

/**
 * Compute pending human messages using the durable set of forwarded message IDs
 * rather than counting array positions. Handles mid-turn steers, retries, and
 * host-injected context messages without false ACP_DUPLICATE_PROMPT errors.
 */
export function analyzePendingMessages(
  messages: readonly DshMessageLike[],
  forwardedIds: ReadonlySet<string>,
  options?: { readonly forwardAgentMessages?: boolean },
): PendingMessagesAnalysis {
  const allHuman: { message: DshMessageLike; key: string; ordinal: number }[] = []
  let lastForwardedIdx = -1
  const forwardAgentMessages = options?.forwardAgentMessages === true

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (isForwardableMessage(msg, forwardAgentMessages)) {
      const ordinal = allHuman.length
      const key = messageStableId(msg, ordinal)
      allHuman.push({ message: msg, key, ordinal })
      if (forwardedIds.has(key)) {
        lastForwardedIdx = i
      }
    }
  }

  const pendingHuman = allHuman.filter(entry => !forwardedIds.has(entry.key))
  let hasUnforwardedHostContext = false
  if (pendingHuman.length === 0) {
    for (let i = lastForwardedIdx + 1; i < messages.length; i++) {
      const msg = messages[i]!
      if (msg.role === 'user' && !isForwardableMessage(msg, forwardAgentMessages)) {
        hasUnforwardedHostContext = true
        break
      }
    }
  }

  return { allHuman, pendingHuman, hasUnforwardedHostContext }
}

export function hasActiveImages(messages: readonly DshMessageLike[]): boolean {
  for (const msg of messages) {
    for (const block of messageBlocks(msg)) {
      if (block.type === 'image' && !block.offloaded) return true
    }
  }
  return false
}

function offloadedImageText(block: DshContentBlockLike): string {
  return block.summary
    ? `[Image previously attached: ${block.summary}]`
    : '[Image previously attached and offloaded by DSH]'
}

export async function buildPromptBlocks(
  messages: readonly DshMessageLike[],
  options: {
    attachments?: AttachmentsServiceLike
    imageTarget?: (block: DshContentBlockLike) => { width?: number; height?: number; maxBytes: number }
    supportsEmbeddedContext?: boolean
    signal?: AbortSignal
  } = {},
): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = []
  let totalImageBytes = 0

  for (const msg of messages) {
    for (const block of messageBlocks(msg)) {
      if (block.type === 'text') {
        const text = block.text ?? ''
        if (text.length > 0) blocks.push({ type: 'text', text })
        continue
      }
      if (block.type === 'image') {
        if (block.offloaded) {
          blocks.push({ type: 'text', text: offloadedImageText(block) })
          continue
        }
        if (!block.attachmentId || !options.attachments) {
          throw createLlmError('Image attachment storage is unavailable.', 'ACP_ATTACHMENT_READ_FAILED')
        }
        const target = options.imageTarget?.(block) ?? { maxBytes: MAX_SINGLE_IMAGE_BYTES }
        const loaded = options.attachments.readImageRequest
          ? await options.attachments.readImageRequest(block.attachmentId, target, options.signal)
          : await options.attachments.readImage?.(block.attachmentId, options.signal)
        if (!loaded) {
          throw createLlmError('Could not read attached image from DSH storage.', 'ACP_ATTACHMENT_READ_FAILED')
        }
        const rawBytes = typeof loaded.data === 'string'
          ? Buffer.from(loaded.data, 'base64')
          : Buffer.from(loaded.data)
        if (rawBytes.byteLength > MAX_SINGLE_IMAGE_BYTES) {
          throw createLlmError('Attached image exceeds the 5 MiB per-image limit.', 'ACP_PROMPT_TOO_LARGE')
        }
        totalImageBytes += rawBytes.byteLength
        if (totalImageBytes > MAX_TURN_IMAGE_BYTES) {
          throw createLlmError('Attached images exceed the 20 MiB per-turn limit.', 'ACP_PROMPT_TOO_LARGE')
        }
        blocks.push({
          type: 'image',
          data: rawBytes.toString('base64'),
          mimeType: loaded.mimeType ?? block.mimeType ?? block.mediaType ?? 'image/png',
        })
        continue
      }
      if (block.type === 'file') {
        // Use ACP embeddedContext resource block when supported; otherwise degrade to text note.
        let textContent: string | undefined
        let uri = block.uri
        if (!uri && block.path) {
          uri = pathToFileURL(block.path).href
        }
        if (block.attachmentId && options.attachments?.readText) {
          const loaded = await options.attachments.readText(block.attachmentId, options.signal)
          textContent = loaded?.text
        } else if (block.path) {
          try {
            textContent = await readFile(block.path, 'utf8')
          } catch {
            textContent = undefined
          }
        }
        if (options.supportsEmbeddedContext && uri && textContent !== undefined) {
          blocks.push({
            type: 'resource',
            resource: {
              uri,
              mimeType: block.mimeType ?? 'text/plain',
              text: textContent,
            },
          })
        } else if (block.path || block.filename) {
          blocks.push({
            type: 'text',
            text: `[Attached file: ${block.path ?? block.filename}]`,
          })
        }
      }
    }
  }

  return blocks
}

export function utilityPrompt(options: { system?: string; messages: readonly DshMessageLike[] }): string {
  const parts: string[] = []
  if (options.system?.trim()) {
    parts.push(options.system.trim())
  }
  for (const msg of options.messages) {
    const texts = messageBlocks(msg)
      .filter(b => b.type === 'text' && b.text)
      .map(b => b.text!)
      .join('\n')
    if (texts.trim()) {
      parts.push(`[${msg.role}]\n${texts.trim()}`)
    }
  }
  return parts.join('\n\n')
}
