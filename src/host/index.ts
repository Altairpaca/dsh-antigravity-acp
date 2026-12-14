import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { PLUGIN_NAME, PROVIDER_ID } from '../shared/constants.ts'
import { AntigravityAdapter, type AdapterContextLike } from './adapter.ts'
import { BindingStore } from './binding-store.ts'
import { CliManager } from './cli-manager.ts'
import { Config, parseSubagentRoleRoutes, resolveConfig, snapshotConfig } from './config.ts'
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
import { registerPluginHttpRoutes } from './settings-http.ts'
import { installSteerRouter } from './steer-router.ts'
import { openSubagentMcpBridge } from './subagent/mcp-bridge.ts'
import { openTeamMcp, teamGuidanceFor } from './team-mcp.ts'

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
  /** Set right after registration; a background probe may resolve before this line runs. */
  let reannounceModels: (() => void) | undefined
  let cli: CliManager | undefined
  const lifecycle = new AbortController()

  try {
    const adapter = new AntigravityAdapter(
      config,
      ctx as unknown as AdapterContextLike,
      store,
      {
        hooks: {
          onAvailableCommandsUpdate: cmds => slashBridge?.syncAvailableCommands(cmds),
          // A background probe (prompt activity, picker revalidation) must leave
          // DSH's cached model list behind too, otherwise the picker keeps
          // showing an older catalogue until someone presses Refresh.
          onModelsUpdated: () => reannounceModels?.(),
          createBridges: async ({ agent, config: snap }) => {
            const bridges: SessionBridgeLike[] = []
            const host = ctx as unknown as AdapterContextLike
            if (!isLocalDeployment(host)) return bridges
            try {
              const roleRoutes = parseSubagentRoleRoutes(snap)
              if (roleRoutes.size > 0) {
                bridges.push(await openSubagentMcpBridge({
                  ctx: ctx as unknown as Record<string, unknown>,
                  agent,
                  routes: roleRoutes,
                }))
              }
              if (snap.enableMcpGateway) {
                const gw = await openMcpGateway({
                  ctx: ctx as unknown as Record<string, unknown>,
                  agent,
                  registry: gatewayRegistry,
                  allowedPlugins: snap.mcpGatewayAllowedPlugins,
                  allowWriteTools: snap.mcpGatewayAllowWrite,
                })
                if (gw) bridges.push(gw)
              }
              const team = await openTeamMcp({
                ctx: host, agent, mode: snap.teamMcpMode,
                currentMode: () => snapshotConfig(config).teamMcpMode,
                writeAccess: () => adapter.teamTaskWriteAccess(agent),
              })
              if (team) bridges.push(team)
              return bridges
            } catch (error) {
              await Promise.allSettled(bridges.map(bridge => bridge.close()))
              throw error
            }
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
              agent,
            })
            const memoryEnabled = catalog.selection.enabledTools.some(t => t.startsWith('memory_'))
            const skillEnabled = catalog.selection.enabledTools.includes('skill')
            const preview = await buildPromptAppendPreview({
              ctx: ctx as unknown as Record<string, unknown>,
              agent,
              includeMemoryGuidance: snap.enableMcpGateway && memoryEnabled,
              allowMemoryWrite: catalog.selection.allowWriteTools,
              includeSkillCatalog: snap.enableMcpGateway && skillEnabled,
            })
            // Team guidance is appended separately because DSH's own `team:policy`
            // section is excluded from the AGY prompt (it names subagent/wait_agent,
            // which an ACP session does not have). Same predicate as the bridge, so
            // a session never receives instructions for tools it was not given.
            const team = teamGuidanceFor(ctx as unknown as AdapterContextLike, agent, snap.teamMcpMode)
            const combined = [preview.appendText, team].filter(part => part && part.trim().length > 0).join('\n\n')
            return combined.trim() || undefined
          },
        },
      },
    )

    const llm = (ctx as unknown as {
      llm: { registerAdapter(providers: string[], adapter: AntigravityAdapter): { replace(providers: string[]): void } }
    }).llm
    const registration = llm.registerAdapter([PROVIDER_ID], adapter)
    // Re-committing the same route set is how DSH is told the advertised models
    // changed; `replace` is atomic and cannot leave the registry half-updated.
    // It never touches a conversation's recorded selection.
    reannounceModels = () => {
      try {
        registration.replace([PROVIDER_ID])
      } catch {
        // Registration already disposed (plugin teardown): nothing to announce.
      }
    }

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

    // DSH's native `subagent` uses its ordinary spawn backend and selects this
    // LLM adapter by model route. Do not register a second backend or tool.

    // CLI lifecycle (install/update/sign-in) is independent of the adapter. It
    // drives only the official binary and refreshes the catalogue afterwards so
    // a fresh login becomes usable without restarting the plugin.
    const refreshAfterLifecycle = () => {
      reannounceModels?.()
      void adapter.refreshCatalog().catch(() => undefined)
    }
    cli = new CliManager({
      runtime: (ctx as unknown as AdapterContextLike).subprocess,
      binaryPath: () => snapshotConfig(config).binaryPath,
      cwd: () => homedir(),
      signal: lifecycle.signal,
      onInstalled: refreshAfterLifecycle,
      onSignedIn: refreshAfterLifecycle,
    })
    const cliManager = cli

    // `connection.admit()` re-reads `connection.authentication` through Cordis
    // service tracking, so the reading context must inject it too (0.3.0).
    ctx.inject(['webServer', 'connection', 'connection.authentication'], routeCtx => {
      routeCtx.effect(() => registerPluginHttpRoutes({
        ctx: routeCtx, config, adapter, gatewayRegistry, cli: cliManager,
        onCatalogRefreshed: () => registration.replace([PROVIDER_ID]),
      }), 'antigravity: settings routes')
    })

    const offPreset = (ctx as unknown as { on(e: string, cb: (sessionId: unknown) => void): () => void }).on(
      'agent-preset/selected',
      sessionId => {
        if (sessionId != null) gatewayRegistry.clearSelection(String(sessionId))
      },
    )

    ;(ctx as unknown as { on(e: string, cb: () => void): void }).on('loader/volatile-update', () => {
      const { replaceModels } = adapter.syncConfig()
      if (replaceModels) {
        registration.replace([PROVIDER_ID])
      }
    })

    ;(ctx as unknown as { effect(fn: () => () => void | Promise<void>): void }).effect(() => () => {
      offPreset()
      disposeSteer()
      disposeGuard()
      slashBridge?.dispose()
      // Await teardown: host HMR must not start the replacement plugin while
      // this instance still holds the storage domain's single-open reservation.
      return (async () => {
        lifecycle.abort()
        try {
          await cli?.dispose()
        } finally {
          try {
            await adapter.dispose()
          } finally {
            await store.close()
          }
        }
      })()
    })
  } catch (error) {
    lifecycle.abort()
    await cli?.dispose().catch(() => undefined)
    await store.close()
    throw error
  }
}
