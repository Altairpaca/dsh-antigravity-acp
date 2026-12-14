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
export function teamGuidanceText(mode: TeamMcpMode, role: TeamRole = 'teammate'): string | undefined {
  if (mode === 'off') return undefined
  const collaboration = [
    'The `dsh-team-tasks` MCP server is the Team task board shared with every member of this Team:',
    'the Lead and all teammates see the same tasks, the same filesystem and the same working directory.',
  ]
  if (mode === 'read-only') {
    return [...collaboration,
      'This board is read-only for you right now: use `team_task_list` and `team_task_get` to see what is planned or in flight,',
      'and report findings in your answer instead of changing task state.',
    ].join(' ')
  }

  const messaging = [
    'Board changes notify nobody, so `team_message_send` is how you actually reach another member:',
    'use it to answer the Lead, hand over a finding, or say a task is done. `team_member_list` shows who you can address.',
    'A running member gets the message at its next step; an inactive one starts a new turn.',
  ]
  const revisionRule = 'Pass the exact `expected_revision` you just read; a revision you did not read is stale — re-read the task before retrying.'
  const scopes = 'Set `write_scopes` to the file or directory prefixes you will touch: overlap is advisory, not a lock, so keep your scopes disjoint from other members\' tasks.'

  if (role === 'lead') {
    return [...collaboration,
      'You are the Lead: you own this board. Start by `team_task_create` for the deliverables, with `blocked_by` where one must',
      'wait for another, then assign work with `team_task_update` action "reassign" (only you may reassign) or leave tasks',
      'unowned and let teammates claim them.',
      revisionRule,
      scopes,
      ...messaging,
      'Mark a task "complete" yourself only when you did that work. Your own step list (`update_steps`) is separate from the',
      'board: the board is the shared record, your steps are your private plan.',
    ].join(' ')
  }

  return [...collaboration,
    'You are a teammate. Start from the task id the Lead sent — `team_task_get` for the full text — or `team_task_list`',
    'with scope "claimable" to find unowned ready work. Then `team_task_update` action "claim" with the current revision,',
    'do the work, and action "complete".',
    'Use `team_task_create` to split out work you discover, and `blocked_by` when it must wait for another task.',
    revisionRule,
    scopes,
    'You own the tasks you claim; only the Lead reassigns work. If a task is already yours, do not claim it again.',
    ...messaging,
    'Your own step list (`update_steps`) is separate from the board: the board is the shared record.',
  ].join(' ')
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
 * Roles this bridge serves.
 *
 * An ACP session never receives DSH's tool schemas: `adapter.streamWithConfig`
 * does not read `options.tools` at all, so DSH's native `team_task_*` tools are
 * registered on the Host Agent yet unreachable from AGY. The MCP surface is
 * therefore the ONLY way either role can touch the board — not a second path
 * to the same one, which is why the Lead gets a bridge too.
 */
type TeamRole = 'lead' | 'teammate'

/**
 * Task transitions, per role.
 *
 * A teammate gets DSH's native set minus `reassign` (Lead-only, so advertising
 * it would only ever fail). The Lead gets the whole set, because the Lead is
 * the one DSH authorizes to reassign.
 */
type TaskAction = 'claim' | 'release' | 'edit' | 'set_dependencies' | 'complete' | 'reopen' | 'delete'
type LeadTaskAction = TaskAction | 'reassign'

interface TaskUpdate {
  taskId: string
  expectedRevision: number
  action: TaskAction
  subject?: string
  description?: string
  blockedBy?: readonly string[]
  writeScopes?: readonly string[]
}

interface LeadTaskUpdate extends Omit<TaskUpdate, 'action'> {
  action: LeadTaskAction
  owner?: string
}

/** What the board accepts, including the Lead-only reassign. */
interface BoardUpdate extends Omit<LeadTaskUpdate, 'action'> {
  action: LeadTaskAction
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
  updateTask(caller: AdapterAgentLike, request: BoardUpdate, signal: AbortSignal): Promise<TeamTask>
}

/** One Team member as the model sees it. */
interface TeamMember {
  readonly name: string
  readonly role: TeamRole
  readonly activity: 'running' | 'inactive'
  readonly description?: string
}

/**
 * The subagent-tree facts this bridge needs. Every one of them is DSH's own
 * contract; the bridge owns no membership state of its own.
 */
interface Subagents {
  rootOf(caller: AdapterAgentLike): AdapterAgentLike
  resolveName(caller: AdapterAgentLike, name: string, signal: AbortSignal): Promise<string>
  listDescendants(rootId: string, signal?: AbortSignal): Promise<readonly {
    readonly id: string
    readonly kind: 'child' | 'diagnostic'
    readonly activity?: 'running' | 'inactive'
    readonly path?: string
    readonly label?: string
    readonly mode?: string
  }[]>
  sendMessage(
    sender: AdapterAgentLike,
    targetId: string,
    content: readonly { type: 'text'; text: string }[],
    options: { signal: AbortSignal },
  ): Promise<unknown>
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
const baseTaskActions = ['claim', 'release', 'edit', 'set_dependencies', 'complete', 'reopen', 'delete'] as const
const updateFields = {
  subject: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().min(1).max(16_384).optional(),
  blocked_by: blockedBy.optional(),
  write_scopes: writeScopes.optional(),
}
const teammateUpdateInput = z.strictObject({
  ...withRevision,
  action: z.enum(baseTaskActions),
  ...updateFields,
})
const leadUpdateInput = z.strictObject({
  ...withRevision,
  action: z.enum([...baseTaskActions, 'reassign'] as const),
  ...updateFields,
  owner: z.string().trim().min(1).max(256).optional(),
})
const messageInput = z.strictObject({
  member: z.string().trim().min(1).max(256),
  message: z.string().trim().min(1).max(16_384),
})

interface ToolSpec {
  readonly write: boolean
  readonly schema: z.ZodType
  readonly description: string
}

/**
 * The tool surface for one role.
 *
 * `team_member_list` and `team_message_send` exist because the two roles
 * otherwise cannot talk to each other at all: DSH's own `send_message` is a
 * Host tool, and an ACP session has no way to call it. Without a message
 * channel a teammate can only change task state, which the Lead only notices
 * if it happens to read the board, so "collaboration" degrades into polling.
 */
function toolsFor(role: TeamRole): Record<string, ToolSpec> {
  const shared: Record<string, ToolSpec> = {
    team_task_list: { write: false, schema: listInput,
      description: 'List tasks on the shared DSH Team board: readiness, owner, revision, blockers and write-scope warnings. Filter with scope "mine" or "claimable"; use team_task_get for one task in full.' },
    team_task_get: { write: false, schema: getInput,
      description: 'Read one task from the shared board with its full description, blockers, owner and exact revision. Do this before any update: the revision you pass back must be the one you just read.' },
    team_task_create: { write: true, schema: createToolInput,
      description: 'Create one unowned pending task on the shared board. Use it to split out work, and blocked_by when a task must wait for another. Set write_scopes to the file or directory prefixes it will touch: overlap is advisory, not a lock, so prefer disjoint scopes.' },
    team_member_list: { write: false, schema: z.strictObject({}),
      description: 'List the Team members you can message, with their role and whether they are running or inactive. The Lead is "lead"; teammates are addressed by the path returned here.' },
    team_message_send: { write: false, schema: messageInput,
      description: 'Send a message to another Team member. A running member receives it at its next step; an inactive one starts a new turn. This is how you hand over a finding, ask the Lead a question, or tell the Lead a task is done. Changing the board notifies nobody.' },
  }
  const update: ToolSpec = role === 'lead'
    ? { write: true, schema: leadUpdateInput,
        description: 'Compare-and-set one task on the shared board, as the Lead. Actions: "claim"; "release"; "edit" (title/details/write scopes); "set_dependencies" (replace blockers); "complete"; "reopen"; "delete" (it must not block another); and "reassign", which only the Lead may do: pass owner to assign a ready task to that member, or omit it to unassign. Always pass the revision you just read.' }
    : { write: true, schema: teammateUpdateInput,
        description: 'Compare-and-set one task you own on the shared board. Actions: "claim" takes an unassigned ready pending task; "release" returns your in-progress task to the pool; "edit" rewrites the title/details/write scopes; "set_dependencies" replaces blockers; "complete" finishes your in-progress task; "reopen" returns your completed task to pending; "delete" removes a task that blocks nothing. Always pass the revision you just read; only the Lead reassigns.' }
  return { ...shared, team_task_update: update }
}

function describeTool(name: string, tool: ToolSpec) {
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
 * Resolve this session's Team role and tree root.
 *
 * `root === agent` is the Lead (the Session that owns the board); anything else
 * with a live root is a teammate. Both are served, because neither can reach
 * DSH's native `team_task_*` tools from AGY.
 *
 * @returns the role plus the tree root, or undefined when this session is not
 *   part of a live Team tree (an unregistered Agent, or a root that is gone).
 */
function teamMemberOf(
  ctx: TeamContext,
  agent: AdapterAgentLike,
): { root: AdapterAgentLike; role: TeamRole } | undefined {
  try {
    if (ctx.agents.get(agent.id) !== agent) return undefined
    const row = ctx.get?.('subagents') as { rootOf(caller: AdapterAgentLike): AdapterAgentLike } | undefined
    const root = row?.rootOf(agent)
    if (!root || ctx.agents.get(root.id) !== root) return undefined
    return { root, role: root === agent ? 'lead' : 'teammate' }
  } catch { return undefined }
}

/**
 * Team guidance for one ACP session, or undefined when this conversation has no
 * shared board.
 *
 * The same conditions that let `openTeamMcp` expose the tools decide it: the
 * mode is on, the deployment is loopback, and the caller is a live Lead or
 * teammate. Text and tools therefore cannot disagree — a session that gets the
 * guidance is exactly a session that gets the MCP server.
 */
export function teamGuidanceFor(
  ctx: TeamContext,
  agent: AdapterAgentLike,
  mode: TeamMcpMode,
): string | undefined {
  if (!isLocalDeployment(ctx) || !serviceOf(ctx)) return undefined
  const member = teamMemberOf(ctx, agent)
  if (!member) return undefined
  return teamGuidanceText(mode, member.role)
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

/**
 * Open a private MCP endpoint for one live Antigravity session that belongs to a
 * Team tree: the Lead that owns the board, or one of its teammates.
 *
 * The Lead gets a bridge because DSH's native `team_task_*` tools never reach an
 * ACP session (the adapter does not forward `options.tools`), so without this
 * endpoint an AGY Lead could not touch its own board at all.
 */
export async function openTeamMcp(options: TeamMcpOptions): Promise<SessionBridgeLike | undefined> {
  const { ctx, agent } = options
  const startupMode = options.mode
  if (startupMode === 'off' || !isLocalDeployment(ctx) || !serviceOf(ctx)) return undefined
  const member = teamMemberOf(ctx, agent)
  if (!member) return undefined
  const { root, role } = member
  const tools = toolsFor(role)
  const subagents = () => ctx.get?.('subagents') as Subagents | undefined
  const token = randomBytes(32).toString('hex')
  let turn: { signal: AbortSignal; controller: AbortController } | undefined
  let closed = false
  let inFlight = 0

  function requireBoard(write: boolean, signal: AbortSignal | undefined): AgentTeams {
    if (!signal || turn?.signal !== signal || signal.aborted || closed) {
      throw new TeamMcpError('TEAM_MCP_NO_ACTIVE_TURN', 'Team tools are only available during this session’s active ACP turn.')
    }
    const service = serviceOf(ctx)
    const mode = options.currentMode()
    const live = teamMemberOf(ctx, agent)
    if (mode === 'off' || !service || live?.role !== role || live.root !== root || !isLocalDeployment(ctx)) {
      throw new TeamMcpError('TEAM_MCP_UNAVAILABLE', 'Team Tasks MCP is disabled or this session is no longer attached to its Team.')
    }
    if (!service.isEnabled(agent)) throw new TeamMcpError('TEAM_MCP_TEAM_DISABLED', 'Enable Team mode in the Lead session first.')
    if (write && (startupMode !== 'collaborate' || mode !== 'collaborate' || options.writeAccess() === 'deny')) {
      throw new TeamMcpError('TEAM_MCP_READ_ONLY', 'The Team MCP or current DSH/ACP permissions do not allow writes.')
    }
    return service
  }

  /**
   * Resolve one member name to a Session id, refusing anything outside this
   * tree. `resolveName` already anchors on the caller's root, so a name from
   * another Team cannot resolve; the extra root check keeps that guarantee
   * explicit instead of implicit.
   */
  async function memberId(name: string, signal: AbortSignal): Promise<string> {
    const row = subagents()
    if (!row) throw new TeamMcpError('TEAM_MCP_UNAVAILABLE', 'The subagent service is unavailable.')
    try {
      return await row.resolveName(agent, name, signal)
    } catch (error) {
      throw new TeamMcpError('TEAM_MCP_UNKNOWN_MEMBER', `No Team member named ${JSON.stringify(name)}; call team_member_list.`)
    }
  }

  /**
   * Every member this session may message. The Lead is always addressable as
   * `lead`; a teammate additionally sees the Lead and its own siblings.
   */
  async function memberList(signal: AbortSignal): Promise<TeamMember[]> {
    const row = subagents()
    if (!row) throw new TeamMcpError('TEAM_MCP_UNAVAILABLE', 'The subagent service is unavailable.')
    const members: TeamMember[] = [{ name: 'lead', role: 'lead', activity: 'running' }]
    const descendants = await row.listDescendants(root.id, signal)
    for (const entry of descendants) {
      if (entry.kind !== 'child') continue
      const name = entry.path ?? entry.id
      members.push({
        name,
        role: 'teammate',
        activity: entry.activity === 'running' ? 'running' : 'inactive',
        ...(entry.label ? { description: entry.label } : {}),
      })
    }
    return members
  }

  /** Require a live ACP turn and return its signal; tools must not outlive it. */
  function requireTurn(signal: AbortSignal | undefined): AbortSignal {
    if (!signal || turn?.signal !== signal || signal.aborted || closed) {
      throw new TeamMcpError('TEAM_MCP_NO_ACTIVE_TURN', 'Team tools are only available during this session’s active ACP turn.')
    }
    return signal
  }

  async function call(name: unknown, args: unknown) {
    try {
      const spec = Object.hasOwn(tools, String(name)) ? tools[String(name)] : undefined
      if (!spec) throw new TeamMcpError('TEAM_MCP_UNKNOWN_TOOL', 'That tool is not exposed for this role.')
      const signal = turn?.signal
      // Reads that do not touch the board (member list) still need a live turn:
      // the caller is an ACP session whose turn can end mid-call.
      if (name === 'team_member_list') {
        const s = requireTurn(signal)
        return jsonResult({ members: await memberList(s) })
      }
      if (name === 'team_message_send') {
        const input = messageInput.parse(args)
        const s = requireTurn(signal)
        if (!serviceOf(ctx)?.isEnabled(agent)) {
          throw new TeamMcpError('TEAM_MCP_TEAM_DISABLED', 'Enable Team mode in the Lead session first.')
        }
        const target = await memberId(input.member, s)
        if (target === agent.id) throw new TeamMcpError('TEAM_MCP_SELF_MESSAGE', 'Send to another member, not yourself.')
        const row = subagents()
        if (!row) throw new TeamMcpError('TEAM_MCP_UNAVAILABLE', 'The subagent service is unavailable.')
        // DSH owns delivery, authorization and wake-up. No retry here: a
        // message that was accepted must not be sent twice.
        await row.sendMessage(agent, target, [{ type: 'text', text: input.message }], { signal: s })
        return jsonResult({ delivered: true, to: input.member })
      }
      const board = requireBoard(spec.write, signal)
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

      const parsed = spec.schema.parse(args) as {
        task_id: string
        expected_revision: number
        action: LeadTaskAction
        subject?: string
        description?: string
        blocked_by?: readonly string[]
        write_scopes?: readonly string[]
        owner?: string
      }
      const update: LeadTaskUpdate = {
        taskId: parsed.task_id, expectedRevision: parsed.expected_revision, action: parsed.action,
      }
      // Each action accepts exactly the fields it consumes. Silently ignoring a
      // stray field would hide a model's mistake until the next read; refuse
      // instead, exactly as the native tool's schema does.
      const editFields = parsed.subject !== undefined || parsed.description !== undefined || parsed.write_scopes !== undefined
      const dependencyFields = parsed.blocked_by !== undefined
      const ownerField = parsed.owner !== undefined
      if (ownerField && update.action !== 'reassign') {
        throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'owner only applies to action "reassign".')
      }
      if (update.action === 'edit') {
        if (!editFields) throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'Editing requires at least one of subject, description or write_scopes.')
        if (dependencyFields) throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'blocked_by only applies to action "set_dependencies".')
        if (parsed.subject !== undefined) update.subject = parsed.subject
        if (parsed.description !== undefined) update.description = parsed.description
        if (parsed.write_scopes !== undefined) update.writeScopes = parsed.write_scopes
      } else if (update.action === 'set_dependencies') {
        if (!dependencyFields) throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'set_dependencies requires blocked_by (use [] to clear blockers).')
        if (editFields) throw new TeamMcpError('TEAM_MCP_INVALID_ARGUMENT', 'subject, description and write_scopes only apply to action "edit".')
        update.blockedBy = parsed.blocked_by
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
        // DSH authorizes the Lead on every task and a teammate only on its own.
        // Mirroring that here keeps the error honest before the board rejects it.
        if (role === 'lead') {
          if (update.action === 'reassign' && task.status !== 'pending' && task.status !== 'in_progress') {
            throw new TeamMcpError('TEAM_TASK_INVALID_TRANSITION', 'Only a pending or in-progress task can be reassigned.')
          }
          return
        }
        if (update.action === 'reassign') {
          throw new TeamMcpError('TEAM_LEAD_REQUIRED', 'Only the Team Lead reassigns tasks.')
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
      if (update.action === 'reassign' && ownerField) {
        // Resolve the name now so a typo fails before the human is asked to
        // approve a write that could never succeed.
        update.owner = await memberId(String(parsed.owner), requireTurn(signal))
      }
      validate(board)
      const liveBoard = await requestWrite(String(name), update.action, update.taskId, signal, live => validate(live))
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
          // The handshake instructions are the one piece of guidance a model
          // reliably reads before its first call, so they state the ROLE's
          // contract in imperative form instead of restating the schema.
          const roleText = role === 'lead'
            ? [
                'You are the Team Lead and this board is yours: plan with team_task_create, order work with blocked_by,',
                'assign with team_task_update action "reassign", and keep write_scopes disjoint between members.',
                'Message teammates with team_message_send; a board change alone reaches nobody.',
              ]
            : [
                'You are a teammate. Start from the task id the Lead gave you with team_task_get, or team_task_list',
                'scope "claimable", then claim it with the revision you just read and complete it when done.',
                'Tell the Lead with team_message_send: a board change alone reaches nobody.',
              ]
          result({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: TEAM_MCP_SERVER, version: '1.0.0' },
            instructions: [
              'This server is the shared DSH Team board: the Lead and every teammate see these tasks, the same files,',
              'and the same working directory.',
              ...roleText,
              'The board is separate from your local plan (update_steps): the board is the shared record.',
            ].join(' ') })
          return
        }
        case 'ping': result({}); return
        case 'tools/list': {
          const current = options.currentMode()
          const available = Object.entries(tools).filter(([, tool]) => current !== 'off'
            && (!tool.write || (startupMode === 'collaborate' && current === 'collaborate')))
          result({ tools: available.map(([name, tool]) => describeTool(name, tool)) }); return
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
