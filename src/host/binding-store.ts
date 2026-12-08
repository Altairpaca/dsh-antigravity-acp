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
  /** Atomically read and replace one binding. Return undefined to leave it unchanged. */
  update(sessionId: string, change: (existing: SessionBinding | undefined) => SessionBinding | undefined): Promise<SessionBinding | undefined>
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

interface StorageDomainSpec {
  name: string
  version: number
  // DSH's domain spec validates through `valueSchema` (its `domainTable`
  // helper); a bare `{ schema }` makes every stored record fail to load.
  tables: Record<string, { readonly valueSchema: z.ZodTypeAny }>
}

interface StorageDomainServiceLike {
  open(spec: StorageDomainSpec): Promise<StorageDomainHandle>
  /**
   * DSH's domain facility exposes its open-domain table for diagnostics. A
   * replaced plugin instance can still own the single-open reservation while
   * its adapter disposes asynchronously (host HMR), so the recovery path below
   * uses this lookup to close the stale handle before retrying.
   */
  get?(name: string): { close(): Promise<void> } | undefined
}

const BINDING_DOMAIN: StorageDomainSpec = {
  name: 'antigravity',
  version: 2,
  tables: {
    // DSH's domain spec validates through `valueSchema` (domainTable);
    // passing a bare `{ schema }` makes every stored record fail to load.
    bindings: { valueSchema: bindingSchema },
  },
}

function isAlreadyOpen(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'already-open'
}

class BindingWrites {
  private readonly tails = new Map<string, Promise<unknown>>()

  run<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
    const committed = (this.tails.get(sessionId) ?? Promise.resolve()).then(write, write)
    this.tails.set(sessionId, committed)
    const release = () => { if (this.tails.get(sessionId) === committed) this.tails.delete(sessionId) }
    void committed.then(release, release)
    return committed
  }

  async drain(): Promise<void> {
    while (this.tails.size) await Promise.allSettled(this.tails.values())
  }
}

export class BindingStore implements BindingStoreLike {
  private readonly writes = new BindingWrites()
  private readonly handle: StorageDomainHandle
  private readonly bindings: StorageDomainTable<SessionBinding>

  private constructor(
    handle: StorageDomainHandle,
    bindings: StorageDomainTable<SessionBinding>,
  ) {
    this.handle = handle
    this.bindings = bindings
  }

  static async open(ctx: {
    storageDomain?: StorageDomainServiceLike
    get?(k: string): unknown
    logger?: { warn(message: string): void }
  }): Promise<BindingStoreLike> {
    const service = (typeof ctx.get === 'function'
      ? ctx.get('storageDomain')
      : ctx.storageDomain) as StorageDomainServiceLike | undefined
    if (!service) {
      return new MemoryBindingStore()
    }
    let handle: StorageDomainHandle
    try {
      handle = await service.open(BINDING_DOMAIN)
    } catch (firstError) {
      if (!isAlreadyOpen(firstError)) throw firstError
      // A host hot reload can start the replacement plugin while the replaced
      // adapter is still disposing: its handle keeps the domain's single-open
      // reservation until close finishes. Close the stale handle and retry so
      // the reload activates with the persisted bindings intact.
      try {
        await service.get?.('antigravity')?.close()
      } catch {
        // The retry below decides; an unreleased name falls back to memory.
      }
      try {
        handle = await service.open(BINDING_DOMAIN)
      } catch (retryError) {
        if (!isAlreadyOpen(retryError)) throw retryError
        // Last resort: keep the plugin usable (tasks, settings, sessions) with
        // in-memory bindings; a later restart re-opens the persisted domain.
        ctx.logger?.warn(
          "antigravity: storage domain 'antigravity' is still reserved after closing the stale handle; "
          + 'using in-memory session bindings for this run',
        )
        return new MemoryBindingStore()
      }
    }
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
    await this.update(sessionId, () => binding)
  }

  update(sessionId: string, change: (existing: SessionBinding | undefined) => SessionBinding | undefined): Promise<SessionBinding | undefined> {
    return this.writes.run(sessionId, async () => {
      const existing = await this.get(sessionId)
      const next = change(existing)
      if (next === undefined || next === existing) return existing
      const parsed = bindingSchema.parse(next)
      await this.bindings.put(sessionId, parsed)
      return parsed
    })
  }

  patch(sessionId: string, patch: Partial<SessionBinding>): Promise<SessionBinding | undefined> {
    return this.update(sessionId, existing => existing && {
      ...existing,
      ...patch,
      forwardedMessageIds: patch.forwardedMessageIds ?? existing.forwardedMessageIds,
      mode: (patch.mode ?? existing.mode) as AcpMode | undefined,
    })
  }

  async delete(sessionId: string): Promise<void> {
    await this.writes.run(sessionId, async () => { await this.bindings.delete?.(sessionId) })
  }

  async close(): Promise<void> {
    await this.writes.drain()
    await this.handle.close()
  }
}

export class MemoryBindingStore implements BindingStoreLike {
  private readonly writes = new BindingWrites()
  private readonly map = new Map<string, SessionBinding>()

  async get(sessionId: string): Promise<SessionBinding | undefined> {
    const value = this.map.get(sessionId)
    return value ? { ...value, forwardedMessageIds: [...value.forwardedMessageIds] } : undefined
  }

  async put(sessionId: string, binding: SessionBinding): Promise<void> {
    await this.update(sessionId, () => binding)
  }

  update(sessionId: string, change: (existing: SessionBinding | undefined) => SessionBinding | undefined): Promise<SessionBinding | undefined> {
    return this.writes.run(sessionId, async () => {
      const existing = await this.get(sessionId)
      const next = change(existing)
      if (next === undefined || next === existing) return existing
      const parsed = bindingSchema.parse(next)
      this.map.set(sessionId, { ...parsed, forwardedMessageIds: [...parsed.forwardedMessageIds] })
      return parsed
    })
  }

  patch(sessionId: string, patch: Partial<SessionBinding>): Promise<SessionBinding | undefined> {
    return this.update(sessionId, existing => existing && {
      ...existing,
      ...patch,
      forwardedMessageIds: patch.forwardedMessageIds ?? existing.forwardedMessageIds,
    })
  }

  async delete(sessionId: string): Promise<void> {
    await this.writes.run(sessionId, async () => { this.map.delete(sessionId) })
  }

  async close(): Promise<void> {
    await this.writes.drain()
    this.map.clear()
  }
}
