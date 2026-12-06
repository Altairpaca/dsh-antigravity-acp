import type { Context } from '@deepseek-ai/cordis'
import { ACP_MODES, PLUGIN_NAME, PROVIDER_ID, type AcpMode } from '../shared/constants.ts'
import type { McpGatewaySelection } from '../shared/types.ts'
import { AntigravityAdapter, type AdapterContextLike } from './adapter.ts'
import { BindingStore } from './binding-store.ts'
import { Config, parseSubagentRoleRoutes, resolveConfig, snapshotConfig, type AntigravityConfig } from './config.ts'
import { isLocalDeployment } from './deployment.ts'
import {
  McpGatewayRegistry,
  openMcpGateway,
  type DshToolsServiceLike,
} from './mcp-gateway.ts'
import { installModelFamilyGuard } from './model-family-guard.ts'
import type { SessionBridgeLike } from './native-session.ts'
import { buildPromptAppendPreview } from './prompt-append.ts'
import { SlashCommandBridge, type CommandRuntimeLike } from './slash-commands.ts'
import { installSteerRouter } from './steer-router.ts'
import { openSubagentMcpBridge } from './subagent/mcp-bridge.ts'
import { registerAntigravitySubagentProviders, type SubagentRegistryLike } from './subagent/provider.ts'

export const name = PLUGIN_NAME
export const inject = [
  'llm',
  'subprocess',
  'workingDirectory',
  'agentDefaultModel',
  'storageDomain',
  'approval',
  'agents',
] as const

export { Config }

interface WebServerRouteLike {
  register?(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: any, res: any) => void | Promise<void>
  }): () => void
  get?(path: string, handler: (req: any, res: any) => any): () => void
  post?(path: string, handler: (req: any, res: any) => any): () => void
}

function registerPluginHttpRoutes(params: {
  ctx: Context
  config: AntigravityConfig
  adapter: AntigravityAdapter
  gatewayRegistry: McpGatewayRegistry
}): () => void {
  const webServer = (params.ctx as unknown as { get?(s: string): unknown }).get?.('webServer') as
    | WebServerRouteLike
    | undefined
  if (!webServer || (!webServer.register && !webServer.get)) return () => {}

  const disposers: Array<() => void> = []

  const sendJson = (res: any, status: number, payload: unknown) => {
    if (typeof res.status === 'function' && typeof res.json === 'function') {
      res.status(status).json(payload)
      return
    }
    const body = JSON.stringify(payload)
    res.writeHead?.(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    })
    res.end?.(body)
  }

  const readJsonBody = async (req: any): Promise<Record<string, unknown>> => {
    if (req.body && typeof req.body === 'object') return req.body as Record<string, unknown>
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on?.('data', (c: Buffer) => chunks.push(c))
      req.on?.('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim()
          resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {})
        } catch (err) {
          reject(err)
        }
      })
      req.on?.('error', reject)
    })
  }

  const mount = (
    method: 'GET' | 'POST',
    path: string,
    handler: (req: any, res: any) => Promise<void> | void,
  ) => {
    if (webServer.register) {
      disposers.push(
        webServer.register({
          kind: 'exact',
          path,
          handler: async (req, res) => {
            if ((req.method ?? 'GET').toUpperCase() !== method) {
              sendJson(res, 405, { error: `Method ${req.method} not allowed` })
              return
            }
            await handler(req, res)
          },
        }),
      )
      return
    }
    if (method === 'GET' && webServer.get) {
      disposers.push(webServer.get(path, handler))
    } else if (method === 'POST' && webServer.post) {
      disposers.push(webServer.post(path, handler))
    }
  }

  mount('GET', '/plugins/antigravity/prompt-preview', async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const snap = snapshotConfig(params.config)
      const agent = sessionId
        ? (params.ctx as unknown as AdapterContextLike).agents.get(sessionId)
        : undefined
      const toolsService = (params.ctx as unknown as { get?(s: string): unknown }).get?.('tools') as
        | DshToolsServiceLike
        | undefined
      const catalog = params.gatewayRegistry.listAvailableTools({
        toolsService,
        allowedPlugins: snap.mcpGatewayAllowedPlugins,
        allowWriteTools: snap.mcpGatewayAllowWrite,
        sessionId,
      })
      const memoryEnabled = catalog.selection.enabledTools.some(t => t.startsWith('memory_'))
      const preview = await buildPromptAppendPreview({
        ctx: params.ctx as unknown as Record<string, unknown>,
        agent,
        includeMemoryGuidance: snap.enableMcpGateway && memoryEnabled,
        allowMemoryWrite: catalog.selection.allowWriteTools,
      })
      sendJson(res, 200, preview)
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  mount('GET', '/plugins/antigravity/mcp-tools', async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const sessionId = url.searchParams.get('sessionId') ?? undefined
    const snap = snapshotConfig(params.config)
    const toolsService = (params.ctx as unknown as { get?(s: string): unknown }).get?.('tools') as
      | DshToolsServiceLike
      | undefined
    const catalog = params.gatewayRegistry.listAvailableTools({
      toolsService,
      allowedPlugins: snap.mcpGatewayAllowedPlugins,
      allowWriteTools: snap.mcpGatewayAllowWrite,
      sessionId,
    })
    sendJson(res, 200, catalog)
  })

  mount('POST', '/plugins/antigravity/mcp-selection', async (req, res) => {
    try {
      const body = await readJsonBody(req)
      const sessionId = String(body.sessionId ?? '').trim()
      if (!sessionId) {
        sendJson(res, 400, { error: 'sessionId is required' })
        return
      }
      const selection: McpGatewaySelection = {
        enabledTools: Array.isArray(body.enabledTools) ? body.enabledTools.map(String) : [],
        allowWriteTools: Boolean(body.allowWriteTools),
        enabledPlugins: Array.isArray(body.enabledPlugins) ? body.enabledPlugins.map(String) : ['dsh-memory'],
      }
      params.gatewayRegistry.setSelection(sessionId, selection)
      sendJson(res, 200, { ok: true, selection })
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  mount('POST', '/plugins/antigravity/mode', async (req, res) => {
    try {
      const body = await readJsonBody(req)
      const sessionId = String(body.sessionId ?? '').trim()
      const mode = String(body.mode ?? '').trim() as AcpMode
      if (!sessionId || !ACP_MODES.includes(mode)) {
        sendJson(res, 400, { error: `Valid sessionId and mode (${ACP_MODES.join(', ')}) are required.` })
        return
      }
      await params.adapter.setSessionMode(sessionId, mode)
      sendJson(res, 200, { ok: true, mode })
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  mount('GET', '/plugins/antigravity/sessions', async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const cwd = url.searchParams.get('cwd') ?? undefined
      const sessions = await params.adapter.listAcpSessions(cwd)
      sendJson(res, 200, { sessions })
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  mount('POST', '/plugins/antigravity/fork', async (req, res) => {
    try {
      const body = await readJsonBody(req)
      const sourceSessionId = String(body.sourceSessionId ?? '').trim()
      const targetSessionId = typeof body.targetSessionId === 'string' ? body.targetSessionId.trim() : undefined
      if (!sourceSessionId) {
        sendJson(res, 400, { error: 'sourceSessionId is required' })
        return
      }
      const result = await params.adapter.forkAcpSession(sourceSessionId, targetSessionId)
      sendJson(res, 200, { ok: true, ...result })
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  return () => {
    for (const d of disposers) d?.()
  }
}

export async function apply(ctx: Context, input?: Record<string, unknown>): Promise<void> {
  const config = resolveConfig(input)
  const store = await BindingStore.open(ctx as unknown as Record<string, unknown>)
  const gatewayRegistry = new McpGatewayRegistry()
  let slashBridge: SlashCommandBridge | undefined

  try {
    const adapter = new AntigravityAdapter(
      config,
      ctx as unknown as AdapterContextLike,
      store,
      {
        hooks: {
          onAvailableCommandsUpdate: cmds => slashBridge?.syncAvailableCommands(cmds),
          createBridges: async ({ agent, config: snap }) => {
            const bridges: SessionBridgeLike[] = []
            const roleRoutes = parseSubagentRoleRoutes(snap)
            if (roleRoutes.size > 0 && isLocalDeployment(ctx as unknown as { get?(s: string): unknown })) {
              const subBridge = await openSubagentMcpBridge({
                ctx: ctx as unknown as Record<string, unknown>,
                agent,
                routes: roleRoutes,
              })
              bridges.push(subBridge)
            }
            if (snap.enableMcpGateway && isLocalDeployment(ctx as unknown as { get?(s: string): unknown })) {
              const gw = await openMcpGateway({
                ctx: ctx as unknown as Record<string, unknown>,
                agent,
                registry: gatewayRegistry,
                allowedPlugins: snap.mcpGatewayAllowedPlugins,
                allowWriteTools: snap.mcpGatewayAllowWrite,
              })
              if (gw) bridges.push(gw)
            }
            return bridges
          },
          buildSystemPromptAppend: async ({ sessionId, agent, config: snap }) => {
            const toolsService = (ctx as unknown as { get?(s: string): unknown }).get?.('tools') as
              | DshToolsServiceLike
              | undefined
            const catalog = gatewayRegistry.listAvailableTools({
              toolsService,
              allowedPlugins: snap.mcpGatewayAllowedPlugins,
              allowWriteTools: snap.mcpGatewayAllowWrite,
              sessionId,
            })
            const memoryEnabled = catalog.selection.enabledTools.some(t => t.startsWith('memory_'))
            const preview = await buildPromptAppendPreview({
              ctx: ctx as unknown as Record<string, unknown>,
              agent,
              includeMemoryGuidance: snap.enableMcpGateway && memoryEnabled,
              allowMemoryWrite: catalog.selection.allowWriteTools,
            })
            return preview.appendText || undefined
          },
        },
      },
    )

    const llm = (ctx as unknown as {
      llm: { registerAdapter(providers: string[], adapter: AntigravityAdapter): { replace(providers: string[]): void } }
    }).llm
    const registration = llm.registerAdapter([PROVIDER_ID], adapter)

    slashBridge = new SlashCommandBridge({
      commands: (ctx as unknown as { get?(s: string): unknown }).get?.('commands') as CommandRuntimeLike | undefined,
      getSession: id => adapter.getActiveSession(id),
      setMode: (id, mode) => adapter.setSessionMode(id, mode),
      listAcpSessions: id => {
        const agent = (ctx as unknown as AdapterContextLike).agents.get(id)
        const cwd = agent ? (ctx as unknown as AdapterContextLike).workingDirectory.get(agent.session) : undefined
        return adapter.listAcpSessions(cwd)
      },
      forkAcpSession: id => adapter.forkAcpSession(id),
    })

    const disposeGuard = installModelFamilyGuard(ctx as unknown as Parameters<typeof installModelFamilyGuard>[0])
    const disposeSteer = installSteerRouter({
      ctx: ctx as unknown as Parameters<typeof installSteerRouter>[0]['ctx'],
      getActiveSession: id => adapter.getActiveSession(id),
      recordForwardedMessage: (id, key, sig) => adapter.recordForwardedMessage(id, key, sig),
      store,
    })

    let disposeSubagents: (() => void) | undefined
    const subagentsService = (ctx as unknown as { get?(s: string): unknown }).get?.('subagents') as
      | SubagentRegistryLike
      | undefined
    if (subagentsService && config.subagentProviderEnabled) {
      disposeSubagents = registerAntigravitySubagentProviders({
        subagents: subagentsService,
        config: snapshotConfig(config),
        runtime: (ctx as unknown as AdapterContextLike).subprocess,
        getParentSession: id => (ctx as unknown as AdapterContextLike).agents.get(id)?.session,
      })
    }

    const disposeRoutes = registerPluginHttpRoutes({ ctx, config, adapter, gatewayRegistry })

    ;(ctx as unknown as { on(e: string, cb: () => void): void }).on('loader/volatile-update', () => {
      const { replaceModels } = adapter.syncConfig()
      if (replaceModels) {
        registration.replace([PROVIDER_ID])
      }
    })

    ;(ctx as unknown as { effect(fn: () => () => void): void }).effect(() => () => {
      disposeRoutes()
      disposeSubagents?.()
      disposeSteer()
      disposeGuard()
      slashBridge?.dispose()
      void adapter.dispose()
    })
  } catch (error) {
    await store.close()
    throw error
  }
}
