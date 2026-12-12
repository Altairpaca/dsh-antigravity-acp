import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { McpGatewaySelection, McpGatewayToolInfo } from '../shared/types.ts'
import type { AcpMcpServerSpec } from './acp-process.ts'
import { isLocalDeployment } from './deployment.ts'
import { AntigravityError } from './errors.ts'
import type { ApprovalServiceLike, SessionBridgeLike } from './native-session.ts'

const MAX_BODY_BYTES = 128 * 1024
const MAX_CONCURRENT_CALLS = 16

/** Read-only `@restregular/dsh-memory` tools enabled by default. */
export const MEMORY_READ_ONLY_TOOLS = new Set<string>([
  'memory_search',
  'memory_get',
  'memory_list',
  'memory_scopes',
])

/** Privacy-sensitive `@restregular/dsh-memory` write tools (DEFAULT OFF, approval required). */
export const MEMORY_WRITE_TOOLS = new Set<string>([
  'memory_save',
  'memory_forget',
  'memory_move',
  'memory_block',
  'memory_hooks',
])

/** Optional read-only domain tools (e.g. `dsh-finance-tools`). */
export const FINANCE_READ_ONLY_TOOLS = new Set<string>([
  'finance_status',
  'finance_net_worth',
  'finance_exposure',
  'finance_pretrade_check',
  'finance_get_fact',
  'finance_research',
  'finance_factorlab',
  'finance_kb_search',
  'finance_kb_read',
  'finance_panel',
  'finance_engine_status',
  'finance_engine_algorithm',
  'finance_recommendation',
  'finance_verify',
  'finance_position_state',
  'finance_channels',
  'finance_shadow',
  'finance_performance',
])

/** Optional read-only DSH runtime inspection tools (`@deepseek-ai/dsh-tool-cordis`, e.g. in `cordis` creative mode). */
export const CORDIS_READ_ONLY_TOOLS = new Set<string>([
  'cordis_inspect_list',
  'cordis_inspect_query',
])

/** Optional read-only DSH plugin market tool (`@deepseek-ai/dsh-plugin-market/tools`). */
export const PLUGIN_MARKET_TOOLS = new Set<string>([
  'plugin_market',
])

/** DSH current-profile plugin manager tool (`@deepseek-ai/dsh-plugin-manager/tools`). */
export const PLUGIN_MANAGER_TOOLS = new Set<string>([
  'plugin_manager',
])

const PLUGIN_MANAGER_READ_ONLY_ACTIONS = new Set<string>([
  'list_plugins',
  'list_bundles',
  'list_version_exemptions',
])

/** Optional read-only DSH skill loader tool (`@deepseek-ai/dsh-tool-skill`). */
export const SKILL_TOOLS = new Set<string>([
  'skill',
])

/** Mutating domain tools excluded from read-only default. */
export const DOMAIN_WRITE_TOOLS = new Set<string>([
  'finance_panel_update',
  'finance_engine_refresh',
])

/**
 * Hard-excluded tools that MUST NEVER be bridged into Antigravity:
 * - `dsh-context`
 * - DSH built-in bash/fs/edit/todo/plan/terminal/subagent/genui tools
 * - Other LLM providers / antigravity recursion
 */
const EXCLUDED_EXACT_TOOLS = new Set<string>([
  'bash',
  'pwsh',
  'terminal',
  'read_file',
  'write_file',
  'edit_file',
  'str_replace_editor',
  'edit',
  'glob',
  'grep',
  'search_files',
  'todo_write',
  'ask_user_question',
  'subagent',
  'render_ui',
  'validate_dsh_ui',
  'enter_plan_mode',
  'exit_plan_mode',
  'working_directory',
  'session_query',
  'web_fetch',
  'web_search',
])

const EXCLUDED_TOOL_PREFIXES = [
  'bash_',
  'pwsh_',
  'terminal_',
  'fs_',
  'edit_',
  'todo_',
  'plan_',
  'subagent_',
  'agent_team_',
  'team_task_',
  'dsh_context',
  'context_',
  'antigravity_',
  'llm_',
  'provider_',
  'workflow_',
  'schedule_',
  'goal_',
  'ralph_',
  'skill_',
]

export interface DshToolDefinitionLike {
  readonly name: string
  readonly description?: string
  readonly parameters?: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx: Record<string, unknown>): Promise<unknown> | unknown
}

export interface DshToolsServiceLike {
  /** DSH 0.3.0 removed `definitions()`; `getAll(scope)` is the listing call. */
  getAll?(scope?: unknown): readonly DshToolDefinitionLike[]
  get?(name: string, scope?: unknown): DshToolDefinitionLike | undefined
}

export interface ToolClassification {
  readonly eligible: boolean
  readonly source: string
  readonly access: 'read' | 'write'
  readonly enabledByDefault: boolean
  readonly requiresApproval: boolean
}

export function classifyGatewayTool(
  toolName: string,
  allowedPlugins: readonly string[],
): ToolClassification {
  const lower = toolName.trim().toLowerCase()
  if (!lower || EXCLUDED_EXACT_TOOLS.has(lower) || EXCLUDED_TOOL_PREFIXES.some(p => lower.startsWith(p))) {
    return { eligible: false, source: 'excluded', access: 'read', enabledByDefault: false, requiresApproval: false }
  }

  const allowedSet = new Set(allowedPlugins.map(p => p.trim().toLowerCase()))

  if (MEMORY_READ_ONLY_TOOLS.has(lower) && allowedSet.has('dsh-memory')) {
    return {
      eligible: true,
      source: 'dsh-memory',
      access: 'read',
      enabledByDefault: true,
      requiresApproval: false,
    }
  }

  if (MEMORY_WRITE_TOOLS.has(lower) && allowedSet.has('dsh-memory')) {
    return {
      eligible: true,
      source: 'dsh-memory',
      access: 'write',
      // Compliance redline #4: write operations MUST default OFF and require DSH approval
      enabledByDefault: false,
      requiresApproval: true,
    }
  }

  if (FINANCE_READ_ONLY_TOOLS.has(lower) && allowedSet.has('dsh-finance-tools')) {
    return {
      eligible: true,
      source: 'dsh-finance-tools',
      access: 'read',
      enabledByDefault: allowedSet.has('dsh-finance-tools'),
      requiresApproval: false,
    }
  }

  if (DOMAIN_WRITE_TOOLS.has(lower) && allowedSet.has('dsh-finance-tools')) {
    return {
      eligible: true,
      source: 'dsh-finance-tools',
      access: 'write',
      enabledByDefault: false,
      requiresApproval: true,
    }
  }

  if (CORDIS_READ_ONLY_TOOLS.has(lower) && (allowedSet.has('dsh-tool-cordis') || allowedSet.has('tool-cordis'))) {
    return {
      eligible: true,
      source: 'dsh-tool-cordis',
      access: 'read',
      enabledByDefault: true,
      requiresApproval: false,
    }
  }

  if (PLUGIN_MARKET_TOOLS.has(lower) && (allowedSet.has('dsh-plugin-market') || allowedSet.has('tool-plugin-market'))) {
    return {
      eligible: true,
      source: 'dsh-plugin-market',
      access: 'read',
      enabledByDefault: true,
      requiresApproval: false,
    }
  }

  if (PLUGIN_MANAGER_TOOLS.has(lower) && (allowedSet.has('dsh-plugin-manager') || allowedSet.has('tool-plugin-manager'))) {
    return {
      eligible: true,
      source: 'dsh-plugin-manager',
      access: 'write',
      enabledByDefault: false,
      requiresApproval: true,
    }
  }

  if (SKILL_TOOLS.has(lower) && (allowedSet.has('dsh-tool-skill') || allowedSet.has('tool-skill'))) {
    return {
      eligible: true,
      source: 'dsh-tool-skill',
      access: 'read',
      enabledByDefault: true,
      requiresApproval: false,
    }
  }

  // Optional custom read-only domain plugin tools if explicitly allowlisted by plugin prefix
  for (const pluginName of allowedSet) {
    if (pluginName === 'dsh-memory' || pluginName === 'dsh-context') continue
    const prefix = pluginName.replace(/^dsh-/, '').replace(/-/g, '_')
    if (prefix && lower.startsWith(`${prefix}_`) && !/(write|save|delete|forget|update|remove|create|exec|run)/.test(lower)) {
      return {
        eligible: true,
        source: pluginName,
        access: 'read',
        enabledByDefault: false,
        requiresApproval: false,
      }
    }
  }

  return { eligible: false, source: 'unlisted', access: 'read', enabledByDefault: false, requiresApproval: false }
}

/**
 * Checks if a specific invocation of a tool performs a write action.
 * Notably, `memory_scopes` is read-only for `action: 'list'` (default),
 * but `action: 'edit'` or `'request'` is classified as a write/mutation.
 */
export function isWriteInvocation(toolName: string, args: Record<string, unknown>, baseAccess: 'read' | 'write'): boolean {
  if (toolName === 'plugin_manager') {
    const action = typeof args.action === 'string' ? args.action.toLowerCase() : ''
    return !PLUGIN_MANAGER_READ_ONLY_ACTIONS.has(action)
  }
  if (baseAccess === 'write') return true
  if (toolName === 'memory_scopes') {
    const action = typeof args.action === 'string' ? args.action.toLowerCase() : 'list'
    return action !== 'list'
  }
  return false
}

export class McpGatewayRegistry {
  private readonly sessionSelections = new Map<string, McpGatewaySelection>()

  setSelection(sessionId: string, selection: McpGatewaySelection): void {
    this.sessionSelections.set(sessionId, {
      enabledTools: [...selection.enabledTools],
      allowWriteTools: Boolean(selection.allowWriteTools),
      enabledPlugins: [...selection.enabledPlugins],
    })
  }

  getSelection(sessionId: string): McpGatewaySelection | undefined {
    return this.sessionSelections.get(sessionId)
  }

  clearSelection(sessionId: string): void {
    this.sessionSelections.delete(sessionId)
  }

  listAvailableTools(params: {
    toolsService?: DshToolsServiceLike
    allowedPlugins: readonly string[]
    allowWriteTools: boolean
    sessionId?: string
    agent?: unknown
  }): { tools: McpGatewayToolInfo[]; selection: McpGatewaySelection } {
    const definitions = params.toolsService?.getAll?.(params.agent) ?? []
    const override = params.sessionId ? this.sessionSelections.get(params.sessionId) : undefined
    const allowedPlugins = new Set(params.allowedPlugins)
    const effectivePlugins = override?.enabledPlugins.filter(plugin => allowedPlugins.has(plugin)) ?? params.allowedPlugins
    const effectiveAllowWrite = params.allowWriteTools && (override?.allowWriteTools ?? true)
    const explicitEnabled = override ? new Set(override.enabledTools) : undefined

    const tools: McpGatewayToolInfo[] = []
    for (const def of definitions) {
      const cls = classifyGatewayTool(def.name, effectivePlugins)
      if (!cls.eligible) continue
      const selected = cls.access === 'write'
        ? Boolean(effectiveAllowWrite && explicitEnabled?.has(def.name))
        : explicitEnabled
          ? explicitEnabled.has(def.name)
          : cls.enabledByDefault

      tools.push({
        name: def.name,
        source: cls.source,
        description: def.description ?? '',
        access: cls.access,
        enabledByDefault: cls.enabledByDefault,
        selected,
        requiresApproval: cls.requiresApproval,
      })
    }

    const selection: McpGatewaySelection = {
      enabledTools: tools.filter(t => t.selected).map(t => t.name),
      allowWriteTools: effectiveAllowWrite,
      enabledPlugins: [...effectivePlugins],
    }

    return { tools, selection }
  }
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function isLoopbackRequest(req: IncomingMessage): boolean {
  const host = (req.headers.host ?? '').toLowerCase()
  if (host && !host.startsWith('127.0.0.1:') && !host.startsWith('localhost:') && host !== '127.0.0.1' && host !== 'localhost') {
    return false
  }
  const origin = req.headers.origin
  if (origin) {
    try {
      const parsed = new URL(origin)
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return false
    } catch {
      return false
    }
  }
  return true
}

export interface OpenMcpGatewayOptions {
  readonly ctx: {
    get?(service: string): unknown
    tools?: DshToolsServiceLike
    approval?: ApprovalServiceLike
  }
  readonly agent: { readonly id: string; readonly session?: unknown }
  readonly registry: McpGatewayRegistry
  readonly allowedPlugins: readonly string[]
  readonly allowWriteTools: boolean
}

/**
 * Open a per-session loopback HTTP JSON-RPC 2.0 MCP Gateway exposing ONLY
 * selected read-only DSH tools (defaulting to `@restregular/dsh-memory` read-only
 * tools). Write operations are strictly disabled by default and, even when
 * explicitly enabled by the user, ALWAYS require DSH-side approval via `ctx.approval.request`.
 */
export async function openMcpGateway(options: OpenMcpGatewayOptions): Promise<SessionBridgeLike | undefined> {
  if (!isLocalDeployment(options.ctx)) {
    throw new AntigravityError(
      'ACP_NON_LOCALHOST_DISABLED',
      'DSH MCP Gateway requires a loopback-only DSH listener.',
    )
  }

  const toolsService = (typeof options.ctx.get === 'function'
    ? options.ctx.get('tools')
    : options.ctx.tools) as DshToolsServiceLike | undefined
  if (!toolsService) return undefined

  const { tools, selection } = options.registry.listAvailableTools({
    toolsService,
    allowedPlugins: options.allowedPlugins,
    allowWriteTools: options.allowWriteTools,
    sessionId: options.agent.id,
    agent: options.agent,
  })

  const activeInfos = tools.filter(t => t.selected)
  if (activeInfos.length === 0) return undefined

  const toolDefMap = new Map<string, { def: DshToolDefinitionLike; info: McpGatewayToolInfo }>()
  for (const info of activeInfos) {
    const def = toolsService.get?.(info.name, options.agent)
      ?? toolsService.getAll?.(options.agent)?.find(d => d.name === info.name)
    if (def) {
      toolDefMap.set(info.name, { def, info })
    }
  }
  if (toolDefMap.size === 0) return undefined

  const token = randomBytes(32).toString('hex')
  const approval = (typeof options.ctx.get === 'function'
    ? options.ctx.get('approval')
    : options.ctx.approval) as ApprovalServiceLike | undefined
  let activePromptSignal: AbortSignal | undefined
  let inflightCalls = 0
  let closed = false

  const mcpToolsList = [...toolDefMap.values()].map(({ def, info }) => ({
    name: def.name,
    description: `${def.description ?? def.name} [${info.source}:${info.access}]`,
    inputSchema: def.parameters ?? { type: 'object', properties: {} },
  }))

  async function executeGatewayTool(toolName: string, args: Record<string, unknown>) {
    const entry = toolDefMap.get(toolName)
    if (!entry) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: 'ACP_MCP_WRITE_FORBIDDEN',
            error: `Tool "${toolName}" is not enabled in the Antigravity MCP Gateway.`,
          }),
        }],
      }
    }

    const writeOp = isWriteInvocation(toolName, args, entry.info.access)
    if (writeOp) {
      if (!selection.allowWriteTools) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              code: 'ACP_MCP_WRITE_FORBIDDEN',
              error: `Write operation "${toolName}" is blocked because MCP Gateway is in read-only mode.`,
            }),
          }],
        }
      }
      // Hard compliance gate: every write op MUST pass DSH-side human approval!
      if (!approval) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              code: 'ACP_MCP_WRITE_FORBIDDEN',
              error: `Write operation "${toolName}" requires DSH approval service, which is unavailable.`,
            }),
          }],
        }
      }
      const outcome = await approval.request({
        agent: options.agent,
        toolName: `mcp-gateway:${toolName}`,
        reason: `Antigravity requested write tool "${toolName}" with args: ${JSON.stringify(args).slice(0, 300)}`,
        signal: activePromptSignal,
      })
      if (outcome !== 'allowed-once' && outcome !== 'allowed-always') {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              code: 'ACP_MCP_WRITE_FORBIDDEN',
              error: `DSH user denied write operation "${toolName}" (outcome: ${String(outcome ?? 'rejected')}).`,
            }),
          }],
        }
      }
    }

    try {
      const output = await entry.def.execute(args, {
        callId: `mcp_${randomBytes(6).toString('hex')}`,
        name: toolName,
        // DSH 0.3.0 documents `arguments` as the parsed, JSON-serializable value.
        arguments: args,
        agent: options.agent,
        signal: activePromptSignal ?? new AbortController().signal,
      })
      const text = typeof output === 'string' ? output : JSON.stringify(output)
      return {
        content: [{ type: 'text', text }],
      }
    } catch (error) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        }],
      }
    }
  }

  const server: Server = createServer(async (req, res) => {
    if (closed) {
      writeJson(res, 503, { jsonrpc: '2.0', error: { code: -32000, message: 'Gateway closed' } })
      return
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      writeJson(res, 404, { error: 'Not found' })
      return
    }
    if (!isLoopbackRequest(req)) {
      writeJson(res, 403, { error: 'Forbidden host or origin' })
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      writeJson(res, 401, { error: 'Unauthorized' })
      return
    }
    if (inflightCalls >= MAX_CONCURRENT_CALLS) {
      writeJson(res, 429, { error: 'Too many concurrent gateway calls' })
      return
    }

    inflightCalls += 1
    try {
      const raw = await readBody(req, MAX_BODY_BYTES)
      const rpc = JSON.parse(raw) as { id?: string | number; method?: string; params?: Record<string, unknown> }
      const { id, method, params = {} } = rpc

      if (method === 'initialize') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'dsh-gateway', version: '0.1.0' },
          },
        })
        return
      }
      if (method === 'tools/list') {
        writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools: mcpToolsList } })
        return
      }
      if (method === 'tools/call') {
        const toolName = String(params.name ?? '')
        const toolArgs = (params.arguments && typeof params.arguments === 'object'
          ? params.arguments
          : {}) as Record<string, unknown>
        const result = await executeGatewayTool(toolName, toolArgs)
        writeJson(res, 200, { jsonrpc: '2.0', id, result })
        return
      }

      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unsupported MCP method: ${method}` },
      })
    } catch (error) {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32600, message: error instanceof Error ? error.message : String(error) },
      })
    } finally {
      inflightCalls -= 1
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address() as AddressInfo
  const mcpServer: AcpMcpServerSpec = {
    name: 'dsh-gateway',
    type: 'http',
    url: `http://127.0.0.1:${address.port}/mcp`,
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
  }

  return {
    mcpServer,
    beginPrompt(signal?: AbortSignal) {
      activePromptSignal = signal
      return () => {
        if (activePromptSignal === signal) activePromptSignal = undefined
      }
    },
    async close() {
      if (closed) return
      closed = true
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
