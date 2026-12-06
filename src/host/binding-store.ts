import { z } from 'zod'
import type { AcpMode } from '../shared/constants.ts'
import type { SessionBinding } from '../shared/types.ts'

const bindingSchema = z.object({
  agySessionId: z.string().min(1),
  cwd: z.string().min(1),
  forwardedMessageIds: z.array(z.string()).default([]),
  lastUserSignature: z.string().optional(),
  mode: z.enum(['default', 'accept-edits', 'plan']).optional(),
  title: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  tier: z.string().optional(),
  additionalDirectories: z.array(z.string()).optional(),
  parentAgySessionId: z.string().optional(),
})

export interface BindingStoreLike {
  get(sessionId: string): Promise<SessionBinding | undefined>
  put(sessionId: string, binding: SessionBinding): Promise<void>
  patch(sessionId: string, patch: Partial<SessionBinding>): Promise<SessionBinding | undefined>
  delete(sessionId: string): Promise<void>
  close(): Promise<void>
}

interface StorageDomainTable<T> {
  get(key: string): Promise<T | undefined>
  put(key: string, value: T): Promise<void>
  delete?(key: string): Promise<void>
}

interface StorageDomainHandle {
  table<T>(name: string): StorageDomainTable<T>
  close(): Promise<void>
}

interface StorageDomainServiceLike {
  open(spec: {
    name: string
    version: number
    // DSH's domain spec validates through `valueSchema` (its `domainTable`
    // helper); a bare `{ schema }` makes every stored record fail to load.
    tables: Record<string, { readonly valueSchema: z.ZodTypeAny }>
  }): Promise<StorageDomainHandle>
}

export class BindingStore implements BindingStoreLike {
  private readonly handle: StorageDomainHandle
  private readonly bindings: StorageDomainTable<SessionBinding>

  private constructor(
    handle: StorageDomainHandle,
    bindings: StorageDomainTable<SessionBinding>,
  ) {
    this.handle = handle
    this.bindings = bindings
  }

  static async open(ctx: { storageDomain?: StorageDomainServiceLike; get?(k: string): unknown }): Promise<BindingStoreLike> {
    const service = (typeof ctx.get === 'function'
      ? ctx.get('storageDomain')
      : ctx.storageDomain) as StorageDomainServiceLike | undefined
    if (!service) {
      return new MemoryBindingStore()
    }
    const handle = await service.open({
      name: 'antigravity',
      version: 2,
      tables: {
        // DSH's domain spec validates through `valueSchema` (domainTable);
        // passing a bare `{ schema }` makes every stored record fail to load.
        bindings: { valueSchema: bindingSchema },
      },
    })
    return new BindingStore(handle, handle.table<SessionBinding>('bindings'))
  }

  async get(sessionId: string): Promise<SessionBinding | undefined> {
    const raw = await this.bindings.get(sessionId)
    if (!raw) return undefined
    return {
      ...raw,
      forwardedMessageIds: Array.isArray(raw.forwardedMessageIds) ? raw.forwardedMessageIds : [],
    }
  }

  async put(sessionId: string, binding: SessionBinding): Promise<void> {
    const parsed = bindingSchema.parse(binding)
    await this.bindings.put(sessionId, parsed)
  }

  async patch(sessionId: string, patch: Partial<SessionBinding>): Promise<SessionBinding | undefined> {
    const existing = await this.get(sessionId)
    if (!existing) return undefined
    const merged: SessionBinding = {
      ...existing,
      ...patch,
      forwardedMessageIds: patch.forwardedMessageIds ?? existing.forwardedMessageIds,
      mode: (patch.mode ?? existing.mode) as AcpMode | undefined,
    }
    await this.put(sessionId, merged)
    return merged
  }

  async delete(sessionId: string): Promise<void> {
    await this.bindings.delete?.(sessionId)
  }

  async close(): Promise<void> {
    await this.handle.close()
  }
}

export class MemoryBindingStore implements BindingStoreLike {
  private readonly map = new Map<string, SessionBinding>()

  async get(sessionId: string): Promise<SessionBinding | undefined> {
    const value = this.map.get(sessionId)
    return value ? { ...value, forwardedMessageIds: [...value.forwardedMessageIds] } : undefined
  }

  async put(sessionId: string, binding: SessionBinding): Promise<void> {
    const parsed = bindingSchema.parse(binding)
    this.map.set(sessionId, { ...parsed, forwardedMessageIds: [...parsed.forwardedMessageIds] })
  }

  async patch(sessionId: string, patch: Partial<SessionBinding>): Promise<SessionBinding | undefined> {
    const existing = await this.get(sessionId)
    if (!existing) return undefined
    const merged: SessionBinding = {
      ...existing,
      ...patch,
      forwardedMessageIds: patch.forwardedMessageIds ?? existing.forwardedMessageIds,
    }
    await this.put(sessionId, merged)
    return merged
  }

  async delete(sessionId: string): Promise<void> {
    this.map.delete(sessionId)
  }

  async close(): Promise<void> {
    this.map.clear()
  }
}
