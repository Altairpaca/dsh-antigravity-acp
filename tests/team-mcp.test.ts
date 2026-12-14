import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AntigravityAdapter, type AdapterAgentLike } from '../src/host/adapter.ts'
import { MemoryBindingStore } from '../src/host/binding-store.ts'
import { DEFAULT_CONFIG, resolveConfig } from '../src/host/config.ts'
import { classifyGatewayTool } from '../src/host/mcp-gateway.ts'
import { openTeamMcp, teamGuidanceFor, TEAM_MCP_SERVER, type TeamWriteAccess } from '../src/host/team-mcp.ts'
import type { TeamMcpMode } from '../src/shared/constants.ts'
import { createFakeContext, createMockSubprocessRuntime, FakeAgent } from './helpers/fake-dsh.ts'

const fixtureRow = (subject: string, fields = {}) => ({
  id: 'task-1', subject, description: `Details for ${subject}`, revision: 1, status: 'pending',
  blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [], ...fields,
})

function fixture() {
  const runtime = createMockSubprocessRuntime()
  const ctx = createFakeContext({ runtime })
  const root = new FakeAgent('root-a')
  const otherRoot = new FakeAgent('root-b')
  const child = new FakeAgent('agent-a')
  const sibling = new FakeAgent('agent-b')
  for (const agent of [root, otherRoot, child, sibling]) ctx.agents.register(agent)
  const live: { enabled: boolean; approval: string; permission: TeamWriteAccess; mode: TeamMcpMode
    root: FakeAgent; mutations: number; approvals: number; created?: Record<string, unknown> } = {
    enabled: true, approval: 'allowed-once', permission: 'allow' as TeamWriteAccess,
    mode: 'collaborate' as TeamMcpMode, root: root as FakeAgent, mutations: 0, approvals: 0 }
  const boards = new Map([[root, fixtureRow('Team A')], [otherRoot, fixtureRow('Team B')]])
  const rootFor = (agent: FakeAgent) => agent === sibling ? otherRoot : agent === child ? live.root : agent
  const taskFor = (agent: FakeAgent, id: string) => {
    const task = boards.get(rootFor(agent))
    if (!task || task.id !== id) throw Object.assign(new Error('Unknown task'), { code: 'TEAM_TASK_NOT_FOUND' })
    return task
  }
  const sent: Array<{ from: string; to: string; text: string }> = []
  ctx.setService('subagents', {
    rootOf: rootFor,
    async resolveName(caller: FakeAgent, name: string) {
      if (name === 'lead') return rootFor(caller).id
      if (name === child.id || name === sibling.id) return name
      throw Object.assign(new Error('unknown member'), { code: 'AGENT_NAME_NOT_FOUND' })
    },
    async listDescendants() {
      return [{ id: child.id, kind: 'child', activity: 'running', path: 'reviewer', label: 'reviewer' }]
    },
    async sendMessage(from: FakeAgent, to: string, content: Array<{ type: string; text: string }>) {
      sent.push({ from: from.id, to, text: content.map(b => b.text).join('') })
      return { messageId: `msg-${sent.length}` }
    },
    sent,
  })
  ctx.setService('approval', { request: async ({ agent }: { agent: FakeAgent }) => {
    assert.equal(agent, child)
    live.approvals++
    return live.approval
  } })
  ctx.setService('agentTeams', {
    isEnabled: () => live.enabled,
    createTask: async (agent: FakeAgent, req: Record<string, any>, signal: AbortSignal) => {
      signal.throwIfAborted()
      const board = boards.get(rootFor(agent))
      const id = `task-${(board?.id.match(/\d+/)?.[0] ?? '1')}`
      const created = { ...fixtureRow(req.subject), id, description: req.description,
        blockedBy: req.blockedBy ?? [], writeScopes: req.writeScopes ?? [] }
      boards.set(rootFor(agent), created)
      live.mutations++
      live.created = created
      return created
    },
    getTask: taskFor,
    listTasks: (agent: FakeAgent) => [taskFor(agent, 'task-1')],
    updateTask: async (agent: FakeAgent, req: Record<string, any>, signal: AbortSignal) => {
      const task = taskFor(agent, req.taskId)
      signal.throwIfAborted()
      assert.equal(task.revision, req.expectedRevision)
      const next = { ...task, revision: task.revision + 1 }
      if (req.action === 'claim') Object.assign(next, { ownerId: agent.id, ownerName: agent.id, status: 'in_progress' })
      else if (req.action === 'complete') next.status = 'completed'
      else if (req.action === 'release' || req.action === 'reopen') Object.assign(next, { status: 'pending', ownerId: undefined, ownerName: undefined })
      else if (req.action === 'delete') next.status = 'deleted'
      else if (req.action === 'reassign') {
        if (req.owner === undefined) Object.assign(next, { status: 'pending', ownerId: undefined, ownerName: undefined })
        else Object.assign(next, { status: 'in_progress', ownerId: req.owner, ownerName: req.owner })
      }
      else if (req.action === 'set_dependencies') Object.assign(next, { blockedBy: req.blockedBy ?? [] })
      else Object.assign(next, 'subject' in req ? { subject: req.subject } : {}, 'description' in req ? { description: req.description } : {})
      boards.set(rootFor(agent), next)
      live.mutations++
      return next
    },
  })
  const opts = (agent: FakeAgent, mode: TeamMcpMode = live.mode) => ({ ctx: ctx as any,
    agent: agent as unknown as AdapterAgentLike, mode, currentMode: () => live.mode, writeAccess: () => live.permission })
  return { ctx, opts, live, child, root, otherRoot, sibling, boards, sent }
}

async function open(f: ReturnType<typeof fixture>, agent = f.child, mode?: TeamMcpMode) {
  const bridge = await openTeamMcp(f.opts(agent, mode))
  assert.ok(bridge)
  assert.equal(bridge.mcpServer.type, 'http')
  const { url, headers } = bridge.mcpServer
  const authorization = headers?.find(header => header.name === 'Authorization')?.value
  assert.ok(authorization)
  const raw = (method: string, params = {}, opts: { id?: number; auth?: boolean; origin?: string } = { id: 1 }) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(opts.auth !== false ? { authorization } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: opts.id, method, params }),
  })
  const rpc = async (method: string, params = {}) => (await (await raw(method, params)).json()).result
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await rpc('tools/call', { name, arguments: args })
    return JSON.parse(reply.content[0].text)
  }
  return { bridge, raw, rpc, call }
}

const rev = (expected_revision: number) => ({ task_id: 'task-1', expected_revision })

test('Team MCP handshake, auth, turn scope and separate boards', async t => {
  const f = fixture()
  // The Lead gets a bridge too: DSH's native team_task_* tools never reach an
  // ACP session, so this endpoint is the Lead's only way to its own board.
  const leadSession = await open(f, f.root)
  t.after(() => leadSession.bridge.close())
  assert.equal(await openTeamMcp(f.opts(f.child, 'off')), undefined)
  f.ctx.setService('webServer', { host: '0.0.0.0' })
  assert.equal(await openTeamMcp(f.opts(f.child)), undefined)
  f.ctx.setService('webServer', { host: '127.0.0.1' })
  const a = await open(f)
  t.after(() => a.bridge.close())
  const b = await open(f, f.sibling)
  t.after(() => b.bridge.close())
  assert.equal((await a.raw('tools/list', {}, { auth: false, id: 1 })).status, 401)
  assert.equal((await a.raw('tools/list', {}, { origin: 'https://example.invalid', id: 1 })).status, 403)
  const init = await a.rpc('initialize', { protocolVersion: '2025-06-18' })
  assert.equal(init.protocolVersion, '2025-06-18')
  assert.equal(init.serverInfo.name, TEAM_MCP_SERVER)
  assert.equal((await a.raw('notifications/initialized', {}, {})).status, 202)
  const catalog = (await a.rpc('tools/list')).tools
  // One update verb with an explicit action, matching DSH's native
  // team_task_update so the Web client can render these rows natively. The
  // member/message pair is what lets a teammate reach the Lead at all.
  assert.deepEqual(catalog.map((tool: { name: string }) => tool.name),
    ['team_task_list', 'team_task_get', 'team_task_create', 'team_member_list',
      'team_message_send', 'team_task_update'])
  assert.ok(catalog.every((tool: any) => tool.inputSchema.additionalProperties === false))
  // The Lead's surface differs in exactly one way: it may reassign, because
  // the teammate surface deliberately omits an action only the Lead may use.
  const leadCatalog = (await leadSession.rpc('tools/list')).tools
  const leadAction = leadCatalog.find((tool: { name: string }) => tool.name === 'team_task_update')
    .inputSchema.properties.action.enum
  assert.ok(leadAction.includes('reassign'), 'the Lead may reassign')
  assert.equal((await a.call('team_task_get', { task_id: 'task-1' })).code, 'TEAM_MCP_NO_ACTIVE_TURN')
  const end = a.bridge.beginPrompt!()
  b.bridge.beginPrompt!()
  // Results are the task itself in DSH's native wire shape (no {ok, task} wrapper).
  assert.equal((await a.call('team_task_get', { task_id: 'task-1' })).subject, 'Team A')
  assert.equal((await b.call('team_task_get', { task_id: 'task-1' })).subject, 'Team B')
  const listed = (await a.call('team_task_list', { scope: 'claimable' })).tasks
  assert.equal(listed.length, 1)
  assert.equal(listed[0].description, 'Details for Team A', 'list rows carry the native full task view')
  assert.equal((await a.call('team_task_get', { task_id: 'task-1', team_id: 'root-b' })).code, 'TEAM_MCP_INVALID_ARGUMENT')
  // A teammate is never advertised an action it can only fail.
  const updateSchema = catalog.find((tool: { name: string }) => tool.name === 'team_task_update')
    .inputSchema.properties.action.enum
  assert.ok(!updateSchema.includes('reassign'))
  assert.equal((await a.call('team_task_reassign')).code, 'TEAM_MCP_UNKNOWN_TOOL')
  f.live.root = f.otherRoot
  assert.equal((await a.call('team_task_get', { task_id: 'task-1' })).code, 'TEAM_MCP_UNAVAILABLE')
  end()
  await a.bridge.close()
  await assert.rejects(a.rpc('tools/list'))
})

test('Team MCP claims, edits and completes on the live owner with CAS and DSH approval', async t => {
  const f = fixture()
  const a = await open(f)
  t.after(() => a.bridge.close())
  a.bridge.beginPrompt!()
  const call = a.call
  const act = (action: string) => ({ ...rev(1), action })
  assert.equal((await call('team_task_update', { ...rev(1), action: 'edit', subject: 'bad' })).code, 'TEAM_TASK_UNAUTHORIZED')
  f.boards.set(f.root, fixtureRow('Blocked', { ready: false }))
  assert.equal((await call('team_task_update', act('claim'))).code, 'TEAM_MCP_NOT_CLAIMABLE')
  f.boards.set(f.root, fixtureRow('Unassigned'))
  f.live.permission = 'ask'
  f.live.approval = 'denied'
  assert.equal((await call('team_task_update', act('claim'))).code, 'TEAM_MCP_APPROVAL_DENIED')
  assert.equal(f.live.mutations, 0)
  f.live.approval = 'allowed-once'
  const claimed = await call('team_task_update', act('claim'))
  assert.equal(claimed.owner, f.child.id)
  assert.equal(claimed.status, 'in_progress')
  assert.equal((await call('team_task_update', { ...rev(2), action: 'claim' })).code, 'TEAM_MCP_NOT_CLAIMABLE')
  assert.equal((await call('team_task_update', { ...rev(1), action: 'complete' })).code, 'TEAM_TASK_STALE_REVISION')
  // Edit-only fields are refused on other actions instead of silently ignored.
  assert.equal((await call('team_task_update', { ...rev(2), action: 'complete', subject: 'nope' })).code, 'TEAM_MCP_INVALID_ARGUMENT')
  assert.equal((await call('team_task_update', { ...rev(2), action: 'edit' })).code, 'TEAM_MCP_INVALID_ARGUMENT')
  const edited = await call('team_task_update', { ...rev(2), action: 'edit', subject: 'Revised' })
  assert.equal(edited.subject, 'Revised')
  const done = await call('team_task_update', { ...rev(3), action: 'complete' })
  assert.equal(done.status, 'completed')
  assert.equal(done.revision, 4)
  assert.equal(f.live.mutations, 3)
  assert.equal(f.live.approvals, 4)
})

test('Team MCP creates a task and applies the teammate transitions DSH allows', async t => {
  const f = fixture()
  f.boards.set(f.root, fixtureRow('Assigned', { ownerId: f.child.id, status: 'in_progress' }))
  const a = await open(f)
  t.after(() => a.bridge.close())
  a.bridge.beginPrompt!()
  const call = a.call

  const created = await call('team_task_create', {
    subject: 'Split out the audit', description: 'Review the diff and report.',
    write_scopes: ['src/host'], blocked_by: ['task-1'],
  })
  assert.equal(created.subject, 'Split out the audit')
  assert.deepEqual(created.writeScopes, ['src/host'])
  assert.deepEqual(created.blockedBy, ['task-1'])
  assert.equal(created.revision, 1)
  assert.equal((await call('team_task_create', { subject: 'x' })).code, 'TEAM_MCP_INVALID_ARGUMENT')

  f.boards.set(f.root, fixtureRow('Mine', { ownerId: f.child.id, status: 'in_progress' }))
  const released = await call('team_task_update', { ...rev(1), action: 'release' })
  assert.equal(released.status, 'pending')
  assert.equal(released.owner, undefined)
  f.boards.set(f.root, fixtureRow('Mine', { ownerId: f.child.id, status: 'in_progress' }))
  const deps = await call('team_task_update', { ...rev(1), action: 'set_dependencies', blocked_by: [] })
  assert.deepEqual(deps.blockedBy, [])
  // Dependency and edit fields stay in their own actions.
  assert.equal((await call('team_task_update', { ...rev(2), action: 'edit', blocked_by: [] })).code, 'TEAM_MCP_INVALID_ARGUMENT')
  assert.equal((await call('team_task_update', { ...rev(2), action: 'set_dependencies' })).code, 'TEAM_MCP_INVALID_ARGUMENT')
  assert.equal((await call('team_task_update', { ...rev(2), action: 'complete', blocked_by: [] })).code, 'TEAM_MCP_INVALID_ARGUMENT')

  f.boards.set(f.root, fixtureRow('Mine', { ownerId: f.child.id, status: 'completed' }))
  assert.equal((await call('team_task_update', { ...rev(1), action: 'reopen' })).status, 'pending')
  f.boards.set(f.root, fixtureRow('Mine', { ownerId: f.child.id, status: 'completed' }))
  assert.equal((await call('team_task_update', { ...rev(1), action: 'release' })).code, 'TEAM_TASK_INVALID_TRANSITION')
  f.boards.set(f.root, fixtureRow('Mine', { ownerId: f.child.id, status: 'in_progress' }))
  assert.equal((await call('team_task_update', { ...rev(1), action: 'delete' })).status, 'deleted')
  f.boards.set(f.root, fixtureRow('Mine', { ownerId: f.child.id, status: 'deleted' }))
  assert.equal((await call('team_task_update', { ...rev(1), action: 'complete' })).code, 'TEAM_TASK_DELETED')

  // A teammate still cannot touch a task it does not own.
  f.boards.set(f.root, fixtureRow('Someone else', { ownerId: 'agent-z', status: 'in_progress' }))
  assert.equal((await call('team_task_update', { ...rev(1), action: 'complete' })).code, 'TEAM_TASK_UNAUTHORIZED')
  assert.equal((await call('team_task_update', { ...rev(1), action: 'reassign', owner: 'agent-a' })).code, 'TEAM_MCP_INVALID_ARGUMENT')
})

test('Team MCP allows already assigned work, revokes access live and cancels in-flight approval', async t => {
  const f = fixture()
  f.boards.set(f.root, fixtureRow('Assigned', { ownerId: f.child.id, status: 'in_progress' }))
  const a = await open(f)
  t.after(() => a.bridge.close())
  const parent = new AbortController()
  a.bridge.beginPrompt!(parent.signal)
  f.live.enabled = false
  assert.equal((await a.call('team_task_list')).code, 'TEAM_MCP_TEAM_DISABLED')
  f.live.enabled = true
  f.live.mode = 'read-only'
  assert.equal((await a.call('team_task_update', { ...rev(1), action: 'complete' })).code, 'TEAM_MCP_READ_ONLY')
  f.live.mode = 'collaborate'
  const readOnly = await open(f, f.child, 'read-only')
  t.after(() => readOnly.bridge.close())
  readOnly.bridge.beginPrompt!()
  // read-only hides writes but keeps the reads plus the message channel.
  assert.equal((await readOnly.rpc('tools/list')).tools.length, 4)
  assert.equal((await readOnly.call('team_task_update', { ...rev(1), action: 'complete' })).code, 'TEAM_MCP_READ_ONLY')
  f.live.permission = 'ask'
  f.ctx.setService('approval', { request: async () => { parent.abort(); return 'allowed-once' } })
  assert.equal((await a.call('team_task_update', { ...rev(1), action: 'complete' })).code, 'TEAM_MCP_NO_ACTIVE_TURN')
  assert.equal(f.live.mutations, 0)
  a.bridge.beginPrompt!()
  f.live.permission = 'deny'
  assert.equal((await a.call('team_task_update', { ...rev(1), action: 'complete' })).code, 'TEAM_MCP_READ_ONLY')
  f.live.permission = 'allow'
  assert.equal((await a.call('team_task_update', { ...rev(1), action: 'complete' })).status, 'completed')
  f.live.mode = 'off'
  assert.equal((await a.rpc('tools/list')).tools.length, 0)
  assert.equal((await a.call('team_task_list')).code, 'TEAM_MCP_UNAVAILABLE')
  assert.equal(classifyGatewayTool('team_task_list', ['dsh-team']).eligible, false)
})

test('a teammate can list members and message the Lead, which is the only collaboration path from ACP', async t => {
  const f = fixture()
  const a = await open(f)
  t.after(() => a.bridge.close())
  // No live turn yet: the channel is turn-scoped like every other tool.
  assert.equal((await a.call('team_member_list')).code, 'TEAM_MCP_NO_ACTIVE_TURN')
  const end = a.bridge.beginPrompt!()

  const members = (await a.call('team_member_list')).members
  assert.deepEqual(members[0], { name: 'lead', role: 'lead', activity: 'running' })
  assert.deepEqual(members.slice(1).map((m: any) => m.name), ['reviewer'])

  const delivered = await a.call('team_message_send', { member: 'lead', message: 'Task-1 done, blocked on review.' })
  assert.deepEqual(delivered, { delivered: true, to: 'lead' })
  assert.deepEqual(f.sent.at(-1), { from: f.child.id, to: f.root.id,
    text: 'Task-1 done, blocked on review.' })

  assert.equal((await a.call('team_message_send', { member: 'nobody', message: 'x' })).code,
    'TEAM_MCP_UNKNOWN_MEMBER')
  assert.equal((await a.call('team_message_send', { member: f.child.id, message: 'x' })).code,
    'TEAM_MCP_SELF_MESSAGE')
  assert.equal((await a.call('team_message_send', { member: 'lead' })).code, 'TEAM_MCP_INVALID_ARGUMENT')

  // Team switched off in the Lead session: no channel, no messages.
  f.live.enabled = false
  assert.equal((await a.call('team_message_send', { member: 'lead', message: 'x' })).code,
    'TEAM_MCP_TEAM_DISABLED')
  assert.equal(f.sent.length, 1)
  end()
})

test('the Lead gets its own board surface, including the Lead-only reassign', async t => {
  const f = fixture()
  f.boards.set(f.root, fixtureRow('Unassigned'))
  const lead = await open(f, f.root)
  t.after(() => lead.bridge.close())
  const end = lead.bridge.beginPrompt!()

  const assigned = await lead.call('team_task_update', { ...rev(1), action: 'reassign', owner: 'agent-a' })
  assert.equal(assigned.owner, f.child.id)
  assert.equal(assigned.status, 'in_progress')
  // A Lead may also just take a task itself.
  f.boards.set(f.root, fixtureRow('Unassigned'))
  assert.equal((await lead.call('team_task_update', { ...rev(1), action: 'claim' })).owner, f.root.id)
  // Unassigning is reassign with no owner.
  f.boards.set(f.root, fixtureRow('Assigned', { ownerId: f.child.id, status: 'in_progress' }))
  const released = await lead.call('team_task_update', { ...rev(1), action: 'reassign' })
  assert.equal(released.owner, undefined)
  assert.equal(released.status, 'pending')

  // owner only belongs to reassign; unknown members fail before any approval.
  assert.equal((await lead.call('team_task_update', { ...rev(1), action: 'complete', owner: 'agent-a' })).code,
    'TEAM_MCP_INVALID_ARGUMENT')
  assert.equal((await lead.call('team_task_update', { ...rev(1), action: 'reassign', owner: 'ghost' })).code,
    'TEAM_MCP_UNKNOWN_MEMBER')
  end()
})

test('an ACP Lead session receives the board through the adapter, not just the raw server', async () => {
  const f = fixture()
  // The Lead conversation is the tree root; the adapter must hand it a bridge.
  const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy', teamMcpMode: 'collaborate' })
  let received: unknown[] = []
  const adapter = new AntigravityAdapter(config, f.ctx as any, new MemoryBindingStore(), {
    hooks: {
      createBridges: async () => {
        const bridge = await openTeamMcp(f.opts(f.root))
        received = bridge ? [bridge] : []
        return bridge ? [bridge] : []
      },
    },
  })
  try {
    const request = JSON.stringify({ serverName: TEAM_MCP_SERVER, method: 'tools/call',
      params: { name: 'team_task_list', arguments: { scope: 'all' } } })
    const chunks = []
    for await (const chunk of adapter.stream({ provider: 'antigravity', model: 'gemini-3-pro', sessionId: f.root.id,
      messages: [{ id: 'start', role: 'user', content: `[MCP_CALL] ${request}` }] } as any)) chunks.push(chunk)
    assert.equal(received.length, 1, 'the Lead conversation gets a board bridge')
    const body = JSON.parse(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''))
    assert.equal(JSON.parse(body.result.content[0].text).tasks[0].subject, 'Team A')
  } finally { await adapter.dispose() }
})

test('ACP session receives Team MCP and can ask for the details using only a task id', async () => {
  const f = fixture()
  const config = resolveConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy', teamMcpMode: 'collaborate' })
  const adapter = new AntigravityAdapter(config, f.ctx as any, new MemoryBindingStore(), {
    hooks: { createBridges: async () => [await openTeamMcp(f.opts(f.child))].filter(bridge => bridge !== undefined) },
  })
  try {
    const request = JSON.stringify({ serverName: TEAM_MCP_SERVER, method: 'tools/call',
      params: { name: 'team_task_get', arguments: { task_id: 'task-1' } } })
    const chunks = []
    for await (const chunk of adapter.stream({ provider: 'antigravity', model: 'gemini-3-pro', sessionId: f.child.id,
      messages: [{ id: 'start', role: 'user', content: `[MCP_CALL] ${request}` }] } as any)) chunks.push(chunk)
    const body = JSON.parse(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''))
    assert.equal(JSON.parse(body.result.content[0].text).description, 'Details for Team A')
  } finally { await adapter.dispose() }
})

test('team guidance matches the role and never names tools it cannot call', async () => {
  const f = fixture()
  // Off: no board, no guidance.
  assert.equal(teamGuidanceFor(f.ctx as any, f.child as any, 'off'), undefined)
  // Outside loopback there is no bridge, so there is no guidance either.
  f.ctx.setService('webServer', { host: '0.0.0.0' })
  assert.equal(teamGuidanceFor(f.ctx as any, f.child as any, 'collaborate'), undefined)
  assert.equal(teamGuidanceFor(f.ctx as any, f.root as any, 'collaborate'), undefined)
  f.ctx.setService('webServer', { host: '127.0.0.1' })

  const teammate = teamGuidanceFor(f.ctx as any, f.child as any, 'collaborate')
  assert.ok(teammate)
  assert.match(teammate, /You are a teammate/)
  assert.match(teammate, /team_task_create/)
  assert.match(teammate, /blocked_by/)
  assert.match(teammate, /team_message_send/)
  // Teammates must not be told they can reassign.
  assert.ok(!/action "reassign"/.test(teammate))

  // The Lead owns the board, so its text is the Lead's, and it does mention
  // reassignment — the one capability that actually differs.
  const lead = teamGuidanceFor(f.ctx as any, f.root as any, 'collaborate')
  assert.ok(lead)
  assert.match(lead, /You are the Lead/)
  assert.match(lead, /reassign/)
  assert.match(lead, /team_message_send/)

  // Neither role may be pointed at a tool an ACP session does not have.
  for (const text of [teammate, lead]) {
    for (const absent of ['wait_agent', 'list_agents', '`subagent`']) {
      assert.ok(!text.includes(absent), `guidance must not mention ${absent}`)
    }
  }

  const readOnly = teamGuidanceFor(f.ctx as any, f.child as any, 'read-only')
  assert.ok(readOnly)
  assert.match(readOnly, /read-only/)
  assert.ok(!readOnly.includes('team_task_create'), 'read-only guidance must not advertise creation')
  assert.ok(!readOnly.includes('team_message_send'), 'read-only has no message channel either')
})
