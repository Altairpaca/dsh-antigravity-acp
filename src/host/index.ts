import type { Context } from '@deepseek-ai/cordis'
import { PLUGIN_NAME, PROVIDER_ID } from '../shared/constants.ts'
import { AntigravityAdapter, type AdapterContextLike } from './adapter.ts'
import { BindingStore } from './binding-store.ts'
import { Config, parseSubagentRoleRoutes, resolveConfig, snapshotConfig } from './config.ts'
import { isLocalDeployment } from './deployment.ts'
import {
  McpGatewayRegistry,
  openMcpGateway,
  type DshToolsServiceLike,
} from './mcp-gateway.ts'
import { installModelFamilyGuard } from './model-family-guard.ts'
import { readDshPermission, resolveEffectivePermission } from './permission.ts'
import type { SessionBridgeLike } from './native-session.ts'
import { buildPromptAppendPreview } from './prompt-append.ts'
import { SlashCommandBridge, type CommandRuntimeLike } from './slash-commands.ts'
import { registerPluginHttpRoutes } from './settings-http.ts'
import { installSteerRouter } from './steer-router.ts'
import { openSubagentMcpBridge } from './subagent/mcp-bridge.ts'
import { registerAntigravitySubagentProviders, type SubagentRegistryLike } from './subagent/provider.ts'
import { registerAntigravitySubagentTool, type SubagentStarterLike, type ToolRegistryLike } from './subagent/tool.ts'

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
      forwardAgentMessages: () => snapshotConfig(config).forwardAgentMessages,
    })

    let disposeSubagents: (() => void) | undefined
    let disposeSubagentTool: (() => void) | undefined
    let subagentSignature = ''
    const configureSubagents = () => {
      const snap = snapshotConfig(config)
      const signature = JSON.stringify({
        enabled: snap.subagentProviderEnabled,
        mode: snap.subagentDefaultMode,
        models: snap.subagentModels,
      })
      if (signature === subagentSignature) return
      subagentSignature = signature
      disposeSubagentTool?.()
      disposeSubagentTool = undefined
      disposeSubagents?.()
      disposeSubagents = undefined
      if (!snap.subagentProviderEnabled) return
      const subagentsService = (ctx as unknown as { get?(s: string): unknown }).get?.('subagents') as
        | SubagentRegistryLike
        | undefined
      if (!subagentsService) return
      disposeSubagents = registerAntigravitySubagentProviders({
        subagents: subagentsService,
        config: snap,
        runtime: (ctx as unknown as AdapterContextLike).subprocess,
        defaultModel: snap.subagentModels[0] ?? adapter.catalogStatus().defaultModel?.id,
        getParentSession: id => (ctx as unknown as AdapterContextLike).agents.get(id)?.session,
        resolvePermission: parent => {
          const session = (parent as { session?: unknown } | undefined)?.session
          if (!session) return undefined
          return resolveEffectivePermission(snapshotConfig(config), readDshPermission(ctx as unknown as { get?(s: string): unknown }, session))
        },
      })
      const toolsService = (ctx as unknown as { get?(s: string): unknown }).get?.('tools') as
        | ToolRegistryLike
        | undefined
      if (toolsService) {
        disposeSubagentTool = registerAntigravitySubagentTool({
          tools: toolsService,
          subagents: subagentsService as unknown as SubagentStarterLike,
          config,
          oneShotProvider: snap.subagentDefaultMode === 'one-shot' ? PROVIDER_ID : `${PROVIDER_ID}-oneshot`,
        })
      }
    }
    configureSubagents()

    ctx.inject(['webServer', 'connection'], routeCtx => {
      routeCtx.effect(() => registerPluginHttpRoutes({
        ctx: routeCtx, config, adapter, gatewayRegistry,
        onCatalogRefreshed: () => registration.replace([PROVIDER_ID]),
      }), 'antigravity: settings routes')
    })

    ;(ctx as unknown as { on(e: string, cb: () => void): void }).on('loader/volatile-update', () => {
      configureSubagents()
      const { replaceModels } = adapter.syncConfig()
      if (replaceModels) {
        registration.replace([PROVIDER_ID])
      }
    })

    ;(ctx as unknown as { effect(fn: () => () => void): void }).effect(() => () => {
      disposeSubagentTool?.()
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
