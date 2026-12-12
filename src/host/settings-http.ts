import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { ACP_MODES, PROVIDER_ID, type AcpMode } from '../shared/constants.ts'
import type { McpGatewaySelection } from '../shared/types.ts'
import type { AntigravityAdapter } from './adapter.ts'
import type { CliManager } from './cli-manager.ts'
import { CliOperationError } from './cli-errors.ts'
import { snapshotConfig, type AntigravityConfig } from './config.ts'
import { isLocalDeployment } from './deployment.ts'
import type { McpGatewayRegistry, DshToolsServiceLike } from './mcp-gateway.ts'
import { buildPromptAppendPreview } from './prompt-append.ts'
import type { AntigravityModelInfo, DshProviderModels, SubagentModelCatalog } from '../shared/types.ts'

const BASE = '/plugins/antigravity'
const MAX_BODY_BYTES = 16_384

type RouteHandler = (req: IncomingMessage, url: URL) => unknown | Promise<unknown>
interface WebServerRoutes {
  register(route: { kind: 'exact'; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void> }): () => void
}
interface ConnectionAdmission {
  admit(request: { headers: IncomingMessage['headers'] }):
    | { readonly rejection: 401 | 403 }
    | { readonly peer: { readonly principal: { readonly kind: string } } }
}
interface SettingsHttpParams {
  readonly ctx: Context
  readonly config: AntigravityConfig
  readonly adapter: Pick<AntigravityAdapter,
    'catalogStatus' | 'refreshCatalog' | 'usageStatus' | 'refreshUsage' | 'getSessionModeStatus' | 'getActiveSession' | 'setSessionMode' | 'listAcpSessions' | 'forkAcpSession'
    | 'getPermissionStatus' | 'setSessionPermissionOverride'>
  readonly gatewayRegistry: McpGatewayRegistry
  readonly cli: CliManager
  readonly onCatalogRefreshed: () => void
}

class HttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'JSON_REQUIRED')
  }
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) throw new HttpError(413, 'BODY_TOO_LARGE')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.byteLength
    if (length > MAX_BODY_BYTES) throw new HttpError(413, 'BODY_TOO_LARGE')
    chunks.push(buffer)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value as Record<string, unknown>
  } catch {
    throw new HttpError(400, 'INVALID_JSON')
  }
}

function readSessionId(value: unknown): SessionId {
  if (typeof value !== 'string' || !value || value.length > 256 || value !== value.trim()) {
    throw new HttpError(400, 'INVALID_SESSION_ID')
  }
  return value as SessionId
}

/** Same blank predicate DSH uses to reuse a conversation draft. Never trust a browser-supplied blank flag. */
function findAgySession(ctx: Context, id: SessionId): { agent: Agent; blank: boolean } {
  const agent = ctx.agents.get(id)
  if (!agent || agent.id !== id || agent.model.current()?.provider !== PROVIDER_ID) {
    throw new HttpError(404, 'AGY_SESSION_UNAVAILABLE')
  }
  return { agent, blank: isBlankSession(ctx, agent) }
}

/**
 * DSH 0.3.0 reads the turn boundary from a registered Session state, which can
 * report SESSION_STATE_UNREGISTERED for a Session created after the Store
 * unloaded. An unreadable boundary is treated as NOT blank, so a route that
 * requires a draft still refuses instead of silently guessing.
 */
function isBlankSession(ctx: Context, agent: Agent): boolean {
  try {
    const { openTurnStartSeq, lastTurn } = ctx.agents.turnBoundaryOf(agent.session)
    return openTurnStartSeq === null && lastTurn === 0
  } catch {
    return false
  }
}

/** Mount owner-only routes using the running DSH Connection's authentication and Host/Origin checks. */
export function registerPluginHttpRoutes(params: SettingsHttpParams): () => void {
  const lookup = params.ctx as unknown as { get?(service: string): unknown }
  const web = lookup.get?.('webServer') as WebServerRoutes | undefined
  const connection = lookup.get?.('connection') as ConnectionAdmission | undefined
  if (!web?.register || !connection?.admit) return () => {}
  const routes: Array<() => void> = []
  const mount = (path: string, handlers: { GET?: RouteHandler; POST?: RouteHandler }) => {
    routes.push(web.register({ kind: 'exact', path: BASE + path, async handler(req, res) {
      try {
        const admission = connection.admit(req)
        if ('rejection' in admission) throw new HttpError(admission.rejection, 'AUTH_REQUIRED')
        if (admission.peer.principal.kind !== 'owner') throw new HttpError(403, 'OWNER_REQUIRED')
        const execute = req.method === 'GET' ? handlers.GET : req.method === 'POST' ? handlers.POST : undefined
        if (!execute) {
          res.setHeader('allow', Object.keys(handlers).join(', '))
          throw new HttpError(405, 'METHOD_NOT_ALLOWED')
        }
        sendJson(res, 200, await execute(req, new URL(req.url ?? '/', 'http://dsh.invalid')))
      } catch (error) {
        if (error instanceof HttpError) sendJson(res, error.status, { error: error.code })
        else if (error instanceof CliOperationError) sendJson(res, error.status, { error: error.code })
        else if (error instanceof Error && error.message === 'INVALID_PERMISSION_OVERRIDE') {
          sendJson(res, 400, { error: 'INVALID_PERMISSION_OVERRIDE' })
        } else sendJson(res, 500, { error: 'AGY_SETTINGS_REQUEST_FAILED' })
      }
    } }))
  }

  const llmCatalog = async (): Promise<SubagentModelCatalog> => {
    const llm = lookup.get?.('llm') as {
      listProviders?(): Array<{ id: string; name: string }>
      listModels?(provider: string): Promise<Array<{ id: string; name: string }>>
    } | undefined
    let status = params.adapter.catalogStatus()
    let agyModels = Array.isArray(status.models) ? status.models : []
    if (agyModels.length === 0 && typeof params.adapter.refreshCatalog === 'function') {
      // Cold start must not open the Subagents tab blank: one probe takes a few
      // seconds and this route is owner-authenticated.
      await params.adapter.refreshCatalog()
      status = params.adapter.catalogStatus()
      agyModels = Array.isArray(status.models) ? status.models : []
    } else if (status.stale === true && typeof params.adapter.refreshCatalog === 'function') {
      // Stale-while-revalidate: answer from the last good snapshot now, refresh
      // in the background, and let the next open show the newer list.
      void params.adapter.refreshCatalog().catch(() => undefined)
    }
    const agy = agyModels.map(model => ({ id: model.id, name: model.name })) as AntigravityModelInfo[]
    const dsh: DshProviderModels[] = []
    for (const provider of llm?.listProviders?.() ?? []) {
      if (provider.id === PROVIDER_ID) continue
      if (typeof llm?.listModels !== 'function') continue
      try {
        const models = await llm.listModels(provider.id)
        if (!models.length) continue
        dsh.push({
          provider: provider.id,
          name: provider.name || provider.id,
          models: models.map(model => ({ id: model.id, name: model.name || model.id })),
        })
      } catch {
        // One failing provider must not hide the rest of the directory.
      }
    }
    return { agy, dsh, stale: status.stale === true, updatedAt: status.updatedAt ?? null }
  }

  const toolsFor = (sessionId?: SessionId) => {
    const config = snapshotConfig(params.config)
    const enabled = config.enableMcpGateway && isLocalDeployment(params.ctx)
    const agent = sessionId ? params.ctx.agents.get(sessionId) : undefined
    return {
      enabled,
      ...params.gatewayRegistry.listAvailableTools({
        toolsService: enabled ? lookup.get?.('tools') as DshToolsServiceLike | undefined : undefined,
        allowedPlugins: enabled ? config.mcpGatewayAllowedPlugins : [],
        allowWriteTools: enabled && config.mcpGatewayAllowWrite,
        sessionId,
        agent,
      }),
    }
  }
  const sessionMode = async (sessionId: SessionId) => {
    findAgySession(params.ctx, sessionId)
    const mode = await params.adapter.getSessionModeStatus(sessionId)
    const { blank } = findAgySession(params.ctx, sessionId)
    const active = params.adapter.getActiveSession(sessionId) !== undefined
    return {
      sessionId, state: blank ? 'draft' : active ? 'running' : 'unavailable',
      canSetMode: blank, ...mode,
    }
  }

  try {
    mount('/catalog-status', { GET: () => params.adapter.catalogStatus() })
    mount('/catalog-refresh', { POST: async req => {
      await readJson(req)
      const status = await params.adapter.refreshCatalog()
      params.onCatalogRefreshed()
      return status
    } })
    mount('/usage-status', { GET: () => params.adapter.usageStatus() })
    mount('/usage-refresh', { POST: async req => {
      const body = await readJson(req)
      const auto = body.auto === true
      return params.adapter.refreshUsage({ auto })
    } })
    mount('/mode', {
      GET: (_req, url) => sessionMode(readSessionId(url.searchParams.get('sessionId'))),
      POST: async req => {
        const body = await readJson(req)
        const sessionId = readSessionId(body.sessionId)
        if (!ACP_MODES.includes(body.mode as AcpMode)) throw new HttpError(400, 'INVALID_MODE')
        if (!findAgySession(params.ctx, sessionId).blank) throw new HttpError(409, 'AGY_DRAFT_REQUIRED')
        await params.adapter.setSessionMode(sessionId, body.mode as AcpMode)
        return { ok: true, ...await sessionMode(sessionId) }
      },
    })
    mount('/session', { GET: (_req, url) => {
      const sessionId = readSessionId(url.searchParams.get('sessionId'))
      const agent = params.ctx.agents.get(sessionId)
      if (!agent) throw new HttpError(404, 'AGY_SESSION_UNAVAILABLE')
      const current = agent.model.current()
      return {
        sessionId,
        provider: current?.provider ?? null,
        model: current?.model ?? null,
        reasoningEffort: current?.reasoningEffort ?? null,
        blank: isBlankSession(params.ctx, agent),
        active: params.adapter.getActiveSession(sessionId) !== undefined,
      }
    } })
    mount('/models', { GET: () => llmCatalog() })
    mount('/permission', {
      GET: (_req, url) => params.adapter.getPermissionStatus(readSessionId(url.searchParams.get('sessionId'))),
      POST: async req => {
        const body = await readJson(req)
        const sessionId = readSessionId(body.sessionId)
        findAgySession(params.ctx, sessionId)
        params.adapter.setSessionPermissionOverride(sessionId, body.override ?? null)
        return params.adapter.getPermissionStatus(sessionId)
      },
    })
    mount('/mcp-tools', { GET: (_req, url) => {
      const sessionId = readSessionId(url.searchParams.get('sessionId'))
      const { blank } = findAgySession(params.ctx, sessionId)
      const { enabled, tools, selection } = toolsFor(sessionId)
      return { sessionId, tools, selection, canEdit: blank && enabled,
        canWrite: blank && enabled && snapshotConfig(params.config).mcpGatewayAllowWrite }
    } })
    mount('/mcp-selection', { POST: async req => {
      const body = await readJson(req)
      const sessionId = readSessionId(body.sessionId)
      if (!findAgySession(params.ctx, sessionId).blank) throw new HttpError(409, 'AGY_DRAFT_REQUIRED')
      const { enabled, tools, selection } = toolsFor()
      if (!enabled) throw new HttpError(409, 'MCP_GATEWAY_DISABLED')
      const names: unknown[] = Array.isArray(body.enabledTools) ? body.enabledTools : []
      if (!Array.isArray(body.enabledTools) || names.length > tools.length || names.some(name => typeof name !== 'string')
        || typeof body.allowWriteTools !== 'boolean') throw new HttpError(400, 'INVALID_MCP_SELECTION')
      if (body.allowWriteTools && !selection.allowWriteTools) throw new HttpError(403, 'MCP_WRITES_DISABLED')
      const selectable = new Set(tools.filter(tool => tool.access === 'read' || body.allowWriteTools).map(tool => tool.name))
      const distinct = new Set(names as string[])
      if ([...distinct].some(name => !selectable.has(name))) throw new HttpError(400, 'INVALID_MCP_SELECTION')
      const validated: McpGatewaySelection = {
        enabledTools: [...distinct], allowWriteTools: body.allowWriteTools, enabledPlugins: selection.enabledPlugins,
      }
      params.gatewayRegistry.setSelection(sessionId, validated)
      return { ok: true, selection: toolsFor(sessionId).selection }
    } })
    mount('/prompt-preview', { GET: async (_req, url) => {
      const sessionId = readSessionId(url.searchParams.get('sessionId'))
      const { agent } = findAgySession(params.ctx, sessionId)
      if (!snapshotConfig(params.config).enablePromptAppend) {
        return { presetId: null, appendText: '', totalChars: 0, sections: [] }
      }
      const { enabled, selection } = toolsFor(sessionId)
      return await buildPromptAppendPreview({
        ctx: params.ctx as unknown as Record<string, unknown>, agent,
        includeMemoryGuidance: enabled && selection.enabledTools.some(name => name.startsWith('memory_')),
        allowMemoryWrite: enabled && selection.allowWriteTools,
        includeSkillCatalog: enabled && selection.enabledTools.includes('skill'),
      })
    } })

    // Existing ACP session actions share the authenticated transport too.
    mount('/sessions', { GET: async (_req, url) => ({ sessions: await params.adapter.listAcpSessions(url.searchParams.get('cwd') ?? undefined) }) })
    mount('/fork', { POST: async req => {
      const body = await readJson(req)
      const id = readSessionId(body.sourceSessionId)
      const target = body.targetSessionId === undefined ? undefined : readSessionId(body.targetSessionId)
      return { ok: true, ...await params.adapter.forkAcpSession(id, target) }
    } })

    // Official CLI lifecycle: status, install/update from Google's own release
    // manifest, and the sign-in flow driven through `agy login --no-browser`.
    mount('/cli-status', { GET: (_req, url) => params.cli.status({ fresh: url.searchParams.get('fresh') === '1' }) })
    mount('/cli-install', { POST: async req => {
      await readJson(req)
      return params.cli.startInstall()
    } })
    mount('/cli-login-start', { POST: async req => {
      await readJson(req)
      return params.cli.startLogin()
    } })
    mount('/cli-login-code', { POST: async req => {
      const body = await readJson(req)
      if (typeof body.code !== 'string') throw new HttpError(400, 'LOGIN_CODE_INVALID')
      return params.cli.submitLoginCode(body.code)
    } })
    mount('/cli-login-cancel', { POST: async req => {
      await readJson(req)
      return params.cli.cancelLogin()
    } })
  } catch (error) {
    for (const release of routes.reverse()) release()
    throw error
  }
  return () => { for (const release of routes.splice(0).reverse()) release() }
}
