import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'
import type { TeamMcpMode } from '../shared/constants.ts'
import type { AdapterAgentLike } from './adapter.ts'
import { isLocalDeployment } from './deployment.ts'
import type { ApprovalServiceLike, SessionBridgeLike } from './native-session.ts'

export const TEAM_MCP_SERVER = 'dsh-team-tasks'
export type TeamWriteAccess = 'deny' | 'ask' | 'allow'

// ACP mandates stdio; agy 1.5.25 does not advertise HTTP MCP. In that case AGY
// launches this small NDJSON relay. The DSH host still owns all authorization
// and the task service; the relay can only forward to its assigned loopback URL.
const STDIO_RELAY = String.raw`
const { createInterface } = require('node:readline');
const url = process.env.DSH_TEAM_MCP_URL;
const authorization = process.env.DSH_TEAM_MCP_AUTHORIZATION;
if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url ?? '') || !authorization) process.exit(1);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lifetime = new AbortController();
input.once('close', () => lifetime.abort());
input.on('line', async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== 'object') return;
  try {
    const response = await fetch(url, { redirect: 'error', method: 'POST',
      headers: { 'content-type': 'application/json', authorization }, body: line, signal: lifetime.signal });
    if (message.id === undefined) { await response.body?.cancel(); return; }
    if (!response.ok) throw new Error('Host rejected the request');
    const reply = await response.json();
    process.stdout.write(JSON.stringify(reply) + '\n');
  } catch {
    if (message.id !== undefined && !lifetime.signal.aborted) {
      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: message.id,
        error: { code: -32000, message: 'DSH Team Tasks host unavailable' } }) + '\n');
    }
  }
});
`

interface TeamTask {
  id: string
  revision: number
  subject: string
  description: string
  status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  blockedBy: readonly string[]
  writeScopes: readonly string[]
  ownerId?: string
  ownerName?: string
  ready: boolean
  writeScopeWarnings: readonly string[]
}

interface TaskUpdate {
  taskId: string
  expectedRevision: number
  action: 'claim' | 'edit' | 'complete'
  subject?: string
  description?: string
  writeScopes?: readonly string[]
}

// Structural interfaces for optional DSH services; the bridge does not install or own a task board.
interface AgentTeams {
  isEnabled(caller: AdapterAgentLike): boolean
  listTasks(caller: AdapterAgentLike): readonly TeamTask[]
  getTask(caller: AdapterAgentLike, id: string): TeamTask
  updateTask(caller: AdapterAgentLike, request: TaskUpdate, signal: AbortSignal): Promise<TeamTask>
}

interface TeamContext {
  get?(service: string): unknown
  readonly agents: { get(id: string): AdapterAgentLike | undefined }
}

interface TeamMcpOptions {
  ctx: TeamContext
  agent: AdapterAgentLike
  mode: TeamMcpMode
  currentMode(): TeamMcpMode
  writeAccess(): TeamWriteAccess
}

const taskId = z.string().regex(/^task-[1-9][0-9]{0,14}$/)
const withTask = { task_id: taskId }
const withRevision = { ...withTask, expected_revision: z.number().int().min(1) }
const listInput = z.strictObject({
  scope: z.enum(['all', 'mine', 'claimable']).optional(),
  cursor: z.number().int().min(0).max(10_000).optional(),
  limit: z.number().int().min(1).max(50).optional(),
})
const getInput = z.strictObject(withTask)
// One update tool with an explicit action, mirroring DSH's native
// `team_task_update`. A separate claim/complete pair would each need their own
// row shape for no gain: the action IS the comparison-and-set the board applies.
const updateAction = z.enum(['claim', 'edit', 'complete'])
const updateToolInput = z.strictObject({
  ...withRevision,
  action: updateAction,
  subject: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().min(1).max(16_384).optional(),
  write_scopes: z.array(z.string().trim().min(1).max(1_024)).max(32).optional(),
})
const tools = {
  team_task_list: { write: false, schema: listInput,
    description: 'List tasks on your current DSH Team board. Filter by your own or claimable tasks; use team_task_get for full details.' },
  team_task_get: { write: false, schema: getInput,
    description: 'Read the full current task from your DSH Team board, including requirements, blockers, owner and revision. If the Lead sent only a task ID, call this first.' },
  team_task_update: { write: true, schema: updateToolInput,
    description: 'Compare-and-set one task on your DSH Team board: action "claim" takes an unassigned ready pending task, "edit" rewrites the title/details/write scopes of a task you own, "complete" finishes your in-progress task. Always pass the latest revision from team_task_get or team_task_list.' },
} as const

type ToolName = keyof typeof tools
function isTool(name: unknown): name is ToolName {
  return typeof name === 'string' && Object.hasOwn(tools, name)
}

function describeTool(name: ToolName) {
  const tool = tools[name]
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(tool.schema, { io: 'input' })
  return { name, description: tool.description, inputSchema, annotations: { readOnlyHint: !tool.write, destructiveHint: false } }
}

class TeamMcpError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function serviceOf(ctx: TeamContext): AgentTeams | undefined {
  const service = ctx.get?.('agentTeams') as AgentTeams | undefined
  return service && typeof service.isEnabled === 'function' && typeof service.listTasks === 'function'
    && typeof service.getTask === 'function' && typeof service.updateTask === 'function' ? service : undefined
}

function rootOf(ctx: TeamContext, agent: AdapterAgentLike): AdapterAgentLike | undefined {
  try {
    if (ctx.agents.get(agent.id) !== agent) return undefined
    const row = ctx.get?.('subagents') as { rootOf(caller: AdapterAgentLike): AdapterAgentLike } | undefined
    const root = row?.rootOf(agent)
    return root && root !== agent && ctx.agents.get(root.id) === root ? root : undefined
  } catch { return undefined }
}

/**
 * One task in DSH's own wire shape.
 *
 * The ACP tools deliberately speak the SAME JSON as DSH's native
 * `team_task_*` tools, not a private dialect: the Web client renders these rows
 * with the native Team renderer, which parses that exact shape and degrades to
 * a generic row when it does not match. `mine`/`ok` wrappers were dropped for
 * the same reason — an extra key is not rendered, it just adds noise.
 */
function taskView(task: TeamTask) {
  const { ownerId, ownerName, ...rest } = task
  const owner = ownerName ?? ownerId
  return owner === undefined ? rest : { ...rest, owner }
}

function jsonResult(payload: unknown, isError = false) {
  return { ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

function errorResult(error: unknown) {
  if (error instanceof z.ZodError) {
    return jsonResult({ ok: false, code: 'TEAM_MCP_INVALID_ARGUMENT', error: 'Invalid tool arguments; follow the input schema.' }, true)
  }
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^TEAM_[A-Z_]+$/.test(error.code)) {
    return jsonResult({ ok: false, code: error.code, error: error.message }, true)
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return jsonResult({ ok: false, code: 'TEAM_MCP_CANCELLED', error: 'The ACP turn is no longer active. Re-read task state before retrying any write.' }, true)
  }
  return jsonResult({ ok: false, code: 'TEAM_MCP_UNAVAILABLE', error: 'The DSH Team board could not answer this call.' }, true)
}

function sendJson(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readRpc(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 96 * 1024) throw new Error('Request too large')
    chunks.push(chunk)
  }
  const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(),
    method: z.string(), params: z.record(z.string(), z.unknown()).optional() }).parse(raw)
}

/** Open a private MCP endpoint for one live continuable Antigravity teammate. */
export async function openTeamMcp(options: TeamMcpOptions): Promise<SessionBridgeLike | undefined> {
  const { ctx, agent } = options
  const startupMode = options.mode
  if (startupMode === 'off' || !isLocalDeployment(ctx) || !serviceOf(ctx)) return undefined
  const root = rootOf(ctx, agent)
  if (!root) return undefined
  const token = randomBytes(32).toString('hex')
  let turn: { signal: AbortSignal; controller: AbortController } | undefined
  let closed = false
  let inFlight = 0

  function requireBoard(write: boolean, signal: AbortSignal | undefined): AgentTeams {
    if (!signal || turn?.signal !== signal || signal.aborted || closed) {
      throw new TeamMcpError('TEAM_MCP_NO_ACTIVE_TURN', 'Team tasks are only available during this teammate’s active ACP turn.')
    }
    const service = serviceOf(ctx)
    const mode = options.currentMode()
    if (mode === 'off' || !service || rootOf(ctx, agent) !== root || !isLocalDeployment(ctx)) {
      throw new TeamMcpError('TEAM_MCP_UNAVAILABLE', 'Team Tasks MCP is disabled or the teammate is no longer attached to the Lead session.')
    }
    if (!service.isEnabled(agent)) throw new TeamMcpError('TEAM_MCP_TEAM_DISABLED', 'Enable Team mode in the Lead session first.')
    if (write && (startupMode !== 'collaborate' || mode !== 'collaborate' || options.writeAccess() === 'deny')) {
      throw new TeamMcpError('TEAM_MCP_READ_ONLY', 'The Team MCP or current DSH/ACP permissions do not allow writes.')
    }
    return service
  }

  async function call(name: unknown, args: unknown) {
    try {
      if (!isTool(name)) throw new TeamMcpError('TEAM_MCP_UNKNOWN_TOOL', 'That Team Tasks tool is not exposed.')
      const signal = turn?.signal
      const board = requireBoard(tools[name].write, signal)
      if (name === 'team_task_list') {
        const { scope = 'all', cursor = 0, limit = 20 } = listInput.parse(args)
        const tasks = board.listTasks(agent).filter(task => scope === 'all'
          || (scope === 'mine' ? task.ownerId === agent.id : !task.ownerId && task.status === 'pending' && task.ready))
        const page = tasks.slice(cursor, cursor + limit)
        return jsonResult(page.length < tasks.length - cursor ? {
          tasks: page.map(taskView), nextCursor: cursor + limit,
        } : { tasks: page.map(taskView) })
      }
      if (name === 'team_task_get') {
        const input = getInput.parse(args)
        return jsonResult(taskView(board.getTask(agent, input.task_id)))
      }

      const input = updateToolInput.parse(args)
      const update: TaskUpdate = {
        taskId: input.task_id, expectedRevision: input.expected_revision, action: input.action,
      }
      if (update.action === 'edit') {
        if (input.subject === undefined && input.description === undefined && input.write_scopes === undefined) {
          throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'Editing requires at least one field.')
        }
        if (input.subject !== undefined) update.subject = input.subject
        if (input.description !== undefined) update.description = input.description
        if (input.write_scopes !== undefined) update.writeScopes = input.write_scopes
      } else if (input.subject !== undefined || input.description !== undefined || input.write_scopes !== undefined) {
        // Silently ignoring stray fields would hide a model's mistake until the
        // next read; refuse instead, exactly as the native tool's schema does.
        throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'subject, description and write_scopes only apply to action "edit".')
      }
      const validate = (currentBoard: AgentTeams) => {
        const task = currentBoard.getTask(agent, update.taskId)
        if (task.revision !== update.expectedRevision) {
          throw new TeamMcpError('TEAM_TASK_STALE_REVISION', 'Task changed. Read the task before retrying.')
        }
        if (update.action === 'claim') {
          if (task.ownerId !== undefined || task.status !== 'pending' || !task.ready) {
            throw new TeamMcpError('TEAM_MCP_NOT_CLAIMABLE', 'Only unassigned, ready pending tasks can be claimed. If it is already assigned to you, proceed without claiming it.')
          }
        } else if (task.ownerId !== agent.id || task.status === 'deleted') {
          throw new TeamMcpError('TEAM_TASK_UNAUTHORIZED', 'You may only edit or complete an active task you own.')
        } else if (update.action === 'complete' && task.status !== 'in_progress') {
          throw new TeamMcpError('TEAM_TASK_INVALID_TRANSITION', 'Only an in-progress task can be completed.')
        }
      }
      validate(board)
      if (options.writeAccess() === 'ask') {
        const approval = ctx.get?.('approval') as ApprovalServiceLike | undefined
        const outcome = await approval?.request({ agent, toolName: `team-mcp:${name}`,
          reason: `Antigravity requested to ${update.action} ${update.taskId} (revision ${update.expectedRevision}) on the DSH Team board.`, signal })
        if (outcome !== 'allowed-once' && outcome !== 'allowed-always') {
          throw new TeamMcpError('TEAM_MCP_APPROVAL_DENIED', 'DSH did not authorize this task update.')
        }
      }
      const liveBoard = requireBoard(true, signal)
      validate(liveBoard)
      // DSH owns the compare-and-set, state transition and journal flush. No retry on uncertain persistence.
      const task = await liveBoard.updateTask(agent, update, signal!)
      return jsonResult(taskView(task))
    } catch (error) { return errorResult(error) }
  }

  const server = createServer({ requestTimeout: 30_000 }, async (req, res) => {
    if (closed) { res.writeHead(503).end(); return }
    const addr = server.address() as AddressInfo | null
    if (!addr || req.headers.host !== `127.0.0.1:${addr.port}`
      || (req.headers.origin && req.headers.origin !== `http://127.0.0.1:${addr.port}`)) {
      res.writeHead(403).end(); return
    }
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return }
    if (req.url !== '/mcp') { res.writeHead(404).end(); return }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
    if (inFlight >= 16) { res.writeHead(429).end(); return }
    inFlight += 1
    try {
      const { id, method, params } = await readRpc(req)
      if (id === undefined) { res.writeHead(202).end(); return }
      const result = (value: unknown) => sendJson(res, 200, { jsonrpc: '2.0', id, result: value })
      switch (method) {
        case 'initialize': {
          const proposed = params?.protocolVersion
          const protocolVersion = proposed === '2025-06-18' || proposed === '2025-11-25' ? proposed : '2025-03-26'
          result({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: TEAM_MCP_SERVER, version: '1.0.0' },
            instructions: 'Use team_task_get when the DSH Lead sends a task ID. The DSH Team board owns task state; it is separate from your local plan.' })
          return
        }
        case 'ping': result({}); return
        case 'tools/list': {
          const current = options.currentMode()
          const available = (Object.keys(tools) as ToolName[]).filter(name => current !== 'off'
            && (!tools[name].write || (startupMode === 'collaborate' && current === 'collaborate')))
          result({ tools: available.map(describeTool) }); return
        }
        case 'tools/call': result(await call(params?.name, params?.arguments === undefined ? {} : params.arguments)); return
        default: sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
      }
    } catch {
      if (!res.destroyed) sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } })
    } finally { inFlight -= 1 }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}/mcp`
  const authorization = `Bearer ${token}`
  const http = { name: TEAM_MCP_SERVER, type: 'http' as const, url,
    headers: [{ name: 'Authorization', value: authorization }] }
  return {
    mcpServer: http,
    serverFor(initialize) {
      const capabilities = initialize?.agentCapabilities as { mcpCapabilities?: { http?: boolean } } | undefined
      if (capabilities?.mcpCapabilities?.http === true) return http
      // ACP's stdio form has no `type` discriminator.
      return { name: TEAM_MCP_SERVER, command: process.execPath, args: ['-e', STDIO_RELAY], env: [
        { name: 'DSH_TEAM_MCP_URL', value: url },
        { name: 'DSH_TEAM_MCP_AUTHORIZATION', value: authorization },
        ...(process.versions.electron ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] : []),
      ] }
    },
    beginPrompt(parentSignal) {
      turn?.controller.abort()
      const controller = new AbortController()
      const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal
      turn = { signal, controller }
      return () => { controller.abort(); if (turn?.signal === signal) turn = undefined }
    },
    async close() {
      if (closed) return
      closed = true
      turn?.controller.abort()
      turn = undefined
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    },
  }
}
