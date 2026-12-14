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

/**
 * Team guidance for the AGY side of this bridge.
 *
 * DSH's own `team:policy` section is deliberately NOT forwarded (see
 * `prompt-append.ts`): it instructs the model to use `subagent`, `wait_agent`
 * and `list_agents`, none of which exist in an ACP session. This text describes
 * only what this bridge actually exposes, so a teammate is never told about a
 * tool it cannot call.
 */
export function teamGuidanceText(mode: TeamMcpMode): string | undefined {
  if (mode === 'off') return undefined
  const shared = [
    'You are a teammate on a DSH Team. The `dsh-team-tasks` MCP server is the shared task board for the whole Team:',
    'the Lead and every teammate see the same tasks, the same filesystem, and the same working directory.',
  ]
  const readOnly = [
    'Available tools: `team_task_list` and `team_task_get`. This board is read-only for you right now, so report findings',
    'back in your answer instead of changing task state.',
  ]
  const collaborative = [
    'Workflow: `team_task_list` (or the task id the Lead sent), `team_task_get` for the full text, `team_task_update` with',
    'action "claim" and the current `expected_revision`, do the work, then action "complete".',
    'Use `team_task_create` to split out work you discover, and `blocked_by` when a task must wait for another one.',
    'Set `write_scopes` to the file or directory prefixes you intend to touch: overlap is advisory, not a lock, so keep',
    'scopes disjoint from other members\' tasks.',
    'Only the Lead reassigns tasks; you own the ones you claim. A revision you did not just read is stale — re-read before retrying.',
    'Changing the board does not wake an idle teammate: ask the Lead (or use your own messaging) when someone else must act.',
  ]
  const localPlan = 'Your local step list (update_steps) is separate from the board; the board is the shared record.'
  return [shared.join(' '), (mode === 'collaborate' ? collaborative : readOnly).join(' '), localPlan].join('\n\n')
}

// ACP mandates stdio, and not every agy build advertises HTTP MCP (1.5.30 does:
// `mcpCapabilities.http === true`, verified against the real CLI). When it does
// not, AGY launches this small NDJSON relay instead. The DSH host still owns all
// authorization and the task service; the relay can only forward to its assigned
// loopback URL.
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

/**
 * Task transitions a teammate may perform.
 *
 * This is DSH's native action set minus `reassign`: that one is Lead-only
 * (`TEAM_LEAD_REQUIRED`), and this bridge never opens for the Lead, so exposing
 * it would advertise an action that can only fail. Everything else is mirrored
 * verbatim so the teammate speaks the same vocabulary as the native tool.
 */
type TaskAction = 'claim' | 'release' | 'edit' | 'set_dependencies' | 'complete' | 'reopen' | 'delete'

interface TaskUpdate {
  taskId: string
  expectedRevision: number
  action: TaskAction
  subject?: string
  description?: string
  blockedBy?: readonly string[]
  writeScopes?: readonly string[]
}

interface TaskCreate {
  subject: string
  description: string
  blockedBy?: readonly string[]
  writeScopes?: readonly string[]
}

// Structural interfaces for optional DSH services; the bridge does not install or own a task board.
interface AgentTeams {
  isEnabled(caller: AdapterAgentLike): boolean
  createTask(caller: AdapterAgentLike, request: TaskCreate, signal: AbortSignal): Promise<TeamTask>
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
const writeScopes = z.array(z.string().trim().min(1).max(1_024)).max(32)
const blockedBy = z.array(taskId).max(32)
// Creation is its own tool, exactly as in DSH's native surface: the board issues
// the id, so there is no revision to compare and nothing to fold into update.
const createToolInput = z.strictObject({
  subject: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(16_384),
  blocked_by: blockedBy.optional(),
  write_scopes: writeScopes.optional(),
})
// One update tool with an explicit action, mirroring DSH's native
// `team_task_update`. A separate claim/complete pair would each need their own
// row shape for no gain: the action IS the comparison-and-set the board applies.
const updateAction = z.enum(['claim', 'release', 'edit', 'set_dependencies', 'complete', 'reopen', 'delete'])
const updateToolInput = z.strictObject({
  ...withRevision,
  action: updateAction,
  subject: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().min(1).max(16_384).optional(),
  blocked_by: blockedBy.optional(),
  write_scopes: writeScopes.optional(),
})
const tools = {
  team_task_list: { write: false, schema: listInput,
    description: 'List tasks on your current DSH Team board. Filter by your own or claimable tasks; use team_task_get for full details.' },
  team_task_get: { write: false, schema: getInput,
    description: 'Read the full current task from your DSH Team board, including requirements, blockers, owner and revision. If the Lead sent only a task ID, call this first.' },
  team_task_create: { write: true, schema: createToolInput,
    description: 'Create one unowned pending task on your shared DSH Team board, for work you are splitting out of your own task. Use blocked_by for ordering and write_scopes for the files you intend to touch. Returns the new task with revision 1; claim it before doing the work.' },
  team_task_update: { write: true, schema: updateToolInput,
    description: 'Compare-and-set one task on your DSH Team board. Actions: "claim" takes an unassigned ready pending task; "release" returns your in-progress task to the pool; "edit" rewrites the title/details/write scopes of a task you own; "set_dependencies" replaces its blockers; "complete" finishes your in-progress task; "reopen" returns your completed task to pending; "delete" removes your task (it must not block another). Always pass the latest revision from team_task_get or team_task_list.' },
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
  return service && typeof service.isEnabled === 'function' && typeof service.createTask === 'function'
    && typeof service.listTasks === 'function' && typeof service.getTask === 'function'
    && typeof service.updateTask === 'function' ? service : undefined
}

/**
 * Team guidance for one ACP session, or undefined when this conversation has no
 * shared board.
 *
 * The same three conditions that let `openTeamMcp` expose the tools decide it:
 * the mode is on, the deployment is loopback, and the caller is a live teammate
 * under a Lead. Text and tools therefore cannot disagree — a session that gets
 * the guidance is exactly a session that gets the MCP server.
 */
export function teamGuidanceFor(
  ctx: TeamContext,
  agent: AdapterAgentLike,
  mode: TeamMcpMode,
): string | undefined {
  const text = teamGuidanceText(mode)
  if (!text || !isLocalDeployment(ctx) || !serviceOf(ctx)) return undefined
  if (!rootOf(ctx, agent)) return undefined
  return text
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

      if (name === 'team_task_create') {
        const input = createToolInput.parse(args)
        const create: TaskCreate = { subject: input.subject, description: input.description }
        if (input.blocked_by !== undefined) create.blockedBy = input.blocked_by
        if (input.write_scopes !== undefined) create.writeScopes = input.write_scopes
        const liveBoard = await requestWrite('team_task_create', 'create a task', 'a new task', signal)
        // Re-check the board after a human approved: the turn may have ended,
        // or Team mode may have been switched off, while the prompt was open.
        const task = await liveBoard.createTask(agent, create, signal!)
        return jsonResult(taskView(task))
      }

      const input = updateToolInput.parse(args)
      const update: TaskUpdate = {
        taskId: input.task_id, expectedRevision: input.expected_revision, action: input.action,
      }
      // Each action accepts exactly the fields it consumes. Silently ignoring a
      // stray field would hide a model's mistake until the next read; refuse
      // instead, exactly as the native tool's schema does.
      const editFields = input.subject !== undefined || input.description !== undefined || input.write_scopes !== undefined
      const dependencyFields = input.blocked_by !== undefined
      if (update.action === 'edit') {
        if (!editFields) throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'Editing requires at least one of subject, description or write_scopes.')
        if (dependencyFields) throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'blocked_by only applies to action "set_dependencies".')
        if (input.subject !== undefined) update.subject = input.subject
        if (input.description !== undefined) update.description = input.description
        if (input.write_scopes !== undefined) update.writeScopes = input.write_scopes
      } else if (update.action === 'set_dependencies') {
        if (!dependencyFields) throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'set_dependencies requires blocked_by (use [] to clear blockers).')
        if (editFields) throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'subject, description and write_scopes only apply to action "edit".')
        update.blockedBy = input.blocked_by
      } else if (editFields || dependencyFields) {
        throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'subject, description, write_scopes and blocked_by do not apply to action "' + update.action + '".')
      }
      const validate = (currentBoard: AgentTeams) => {
        const task = currentBoard.getTask(agent, update.taskId)
        if (task.revision !== update.expectedRevision) {
          throw new TeamMcpError('TEAM_TASK_STALE_REVISION', 'Task changed. Read the task before retrying.')
        }
        if (task.status === 'deleted') throw new TeamMcpError('TEAM_TASK_DELETED', 'That task was deleted; it accepts no further transitions.')
        if (update.action === 'claim') {
          if (task.ownerId !== undefined && task.ownerId !== agent.id) {
            throw new TeamMcpError('TEAM_TASK_ALREADY_CLAIMED', 'Another member owns that task.')
          }
          if (task.status !== 'pending' || !task.ready) {
            throw new TeamMcpError('TEAM_MCP_NOT_CLAIMABLE', 'Only unassigned, ready pending tasks can be claimed. If it is already assigned to you, proceed without claiming it.')
          }
          return
        }
        if (task.ownerId !== agent.id) {
          throw new TeamMcpError('TEAM_TASK_UNAUTHORIZED', 'You may only change an active task you own. The Team Lead handles reassignment.')
        }
        if (update.action === 'complete' && task.status !== 'in_progress') {
          throw new TeamMcpError('TEAM_TASK_INVALID_TRANSITION', 'Only an in-progress task can be completed.')
        }
        if (update.action === 'release' && task.status !== 'in_progress') {
          throw new TeamMcpError('TEAM_TASK_INVALID_TRANSITION', 'Only an in-progress task can be released.')
        }
        if (update.action === 'reopen' && task.status !== 'completed') {
          throw new TeamMcpError('TEAM_TASK_INVALID_TRANSITION', 'Only a completed task can be reopened.')
        }
      }
      validate(board)
      const liveBoard = await requestWrite(name, update.action, update.taskId, signal, live => validate(live))
      // DSH owns the compare-and-set, state transition and journal flush. No retry on uncertain persistence.
      const task = await liveBoard.updateTask(agent, update, signal!)
      return jsonResult(taskView(task))
    } catch (error) { return errorResult(error) }
  }

  /**
   * Gate one write behind DSH's approval service, then hand back a board that is
   * still valid for the same turn.
   *
   * The pre-approval board is deliberately not reused: an approval prompt can
   * stay open for minutes, and the turn can end (or Team mode can be switched
   * off) while it does. Re-reading the board after the human answered is what
   * keeps a stale permission from authorizing a write.
   */
  async function requestWrite(
    toolName: string,
    what: string,
    taskRef: string,
    signal: AbortSignal | undefined,
    revalidate?: (board: AgentTeams) => void,
  ): Promise<AgentTeams> {
    if (options.writeAccess() !== 'ask') {
      const live = requireBoard(true, signal)
      revalidate?.(live)
      return live
    }
    const approval = ctx.get?.('approval') as ApprovalServiceLike | undefined
    const outcome = await approval?.request({ agent, toolName: `team-mcp:${toolName}`,
      reason: `Antigravity requested to ${what} ${taskRef} on the DSH Team board.`, signal })
    if (outcome !== 'allowed-once' && outcome !== 'allowed-always') {
      throw new TeamMcpError('TEAM_MCP_APPROVAL_DENIED', 'DSH did not authorize this task update.')
    }
    const live = requireBoard(true, signal)
    revalidate?.(live)
    return live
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
            instructions: [
              'The DSH Team board is the shared task list for you and the other agents in this Team.',
              'Use team_task_get when the DSH Lead sends a task ID.',
              'The board owns task state; it is separate from your local plan (update_steps).',
              'Workflow: list, get, claim with the current revision, do the work, then complete.',
              'Use team_task_create to split out work you discover, and blocked_by when it must wait for another task.',
              'The Lead, not you, reassigns tasks.',
            ].join(' ') })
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
