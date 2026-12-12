#!/usr/bin/env node
/**
 * Faithful mock ACP server matching verified `agy acp 1.5.25` wire contracts.
 * Communicates over stdio using NDJSON JSON-RPC 2.0.
 */
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

type MockMcpSpec = { name: string; url?: string; headers?: Array<{ name: string; value: string }>;
  command?: string; args?: string[]; env?: Array<{ name: string; value: string }> }

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface MockSessionState {
  sessionId: string
  cwd: string
  title: string
  mode: string
  model: string
  thoughtLevel: string
  systemPromptAppend: string
  additionalDirectories: string[]
  mcpServers: MockMcpSpec[]
  turns: string[]
  usedTokens: number
  contextWindow: number
  tier: string
  activePrompt?: {
    requestId: string | number
    resolveEarly: (stopReason: string, withUsage?: boolean) => void
    timer?: ReturnType<typeof setTimeout>
  }
}

const LOG_PATH = process.env.MOCK_ACP_LOG
const NATIVE_COMMANDS = [
  { name: 'plan', description: 'Create an execution plan before coding', input: { hint: '<task>' } },
  { name: 'compact', description: 'Compact session context silently' },
  { name: 'goal', description: 'Run a long-running goal loop', input: { hint: '<goal>' } },
  { name: 'schedule', description: 'Schedule a recurring task' },
  { name: 'browser', description: 'Automate browser actions' },
  { name: 'grill-me', description: 'Interactive design interview' },
  { name: 'teamwork', description: 'Coordinate multi-agent teamwork' },
  { name: 'learn', description: 'Persist a lesson' },
  { name: 'boost', description: 'Deep reasoning mode' },
  { name: 'review', description: 'Review current diff' },
  { name: 'status', description: 'Show session status' },
  { name: 'help', description: 'Show available commands' },
  { name: 'clear', description: 'Clear current view' },
]

const sessions = new Map<string, MockSessionState>()
const pendingClientRequests = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (err: Error) => void }
>()
let nextSessionSeq = 1
let nextClientRpcId = 10_000

function logEvent(entry: Record<string, unknown>): void {
  if (!LOG_PATH) return
  try {
    appendFileSync(LOG_PATH, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    // ignore test log write errors
  }
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function respond(id: string | number, result: unknown): void {
  send({ id, result })
}

function respondError(id: string | number, code: number, message: string): void {
  send({ id, error: { code, message } })
}

function notifyUpdate(sessionId: string, update: Record<string, unknown>): void {
  send({
    method: 'session/update',
    params: { sessionId, update },
  })
}

function requestClient(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = nextClientRpcId++
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject })
    send({ id, method, params })
  })
}

function configOptionsFor(session: MockSessionState) {
  return [
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      currentValue: session.model,
      options: [
        { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
        { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
        { value: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6' },
      ],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      name: 'Thinking Level',
      currentValue: session.thoughtLevel,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

function sessionResponsePayload(session: MockSessionState) {
  return {
    sessionId: session.sessionId,
    configOptions: configOptionsFor(session),
    modes: {
      currentModeId: session.mode,
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept Edits' },
        { id: 'plan', name: 'Plan' },
      ],
    },
    _meta: {
      antigravity: {
        tier: session.tier,
        contextWindow: session.contextWindow,
      },
    },
  }
}

async function callMcpServer(
  server: MockMcpSpec,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  if (server.command) {
    const child = spawn(server.command, server.args ?? [], { stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, ...Object.fromEntries((server.env ?? []).map(({ name, value }) => [name, value])) } })
    const lines = createInterface({ input: child.stdout })
    try {
      const reply = new Promise<string>((resolve, reject) => {
        lines.once('line', resolve)
        child.once('error', reject)
        child.once('exit', () => reject(new Error('stdio MCP exited before its reply')))
      })
      child.stdin.write(payload + '\n')
      return JSON.parse(await reply)
    } finally { lines.close(); child.stdin.end(); child.kill() }
  }
  if (!server.url) throw new Error(`MCP server "${server.name}" has no url or command`)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  for (const h of server.headers ?? []) {
    headers[h.name] = h.value
  }
  const response = await fetch(server.url, {
    method: 'POST',
    headers,
    body: payload,
  })
  return response.json()
}

function extractText(blocks: Array<Record<string, unknown>>): string {
  return blocks
    .filter(b => b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text as string)
    .join('\n')
}

async function handlePrompt(id: string | number, params: Record<string, unknown>): Promise<void> {
  const sessionId = String(params.sessionId ?? '')
  const session = sessions.get(sessionId)
  if (!session) {
    respondError(id, -32602, `Unknown session: ${sessionId}`)
    return
  }

  const promptBlocks = Array.isArray(params.prompt) ? (params.prompt as Array<Record<string, unknown>>) : []
  const text = extractText(promptBlocks).trim()
  logEvent({ method: 'session/prompt', sessionId, text, blockTypes: promptBlocks.map(b => b.type) })

  // Verified agy 1.5.25 concurrent mid-turn steer behavior:
  // If Prompt A is running when Prompt B arrives on the same session, Prompt A resolves within ~8ms
  // with `{ stopReason: 'end_turn' }` (NO usage), and Prompt B takes over and finishes with full usage.
  if (session.activePrompt) {
    const previous = session.activePrompt
    session.activePrompt = undefined
    if (previous.timer) clearTimeout(previous.timer)
    setTimeout(() => {
      previous.resolveEarly('end_turn', false)
    }, 8)
  }

  session.turns.push(text)

  // Silent /compact command: emits 0 agent_message_chunk, updates usage_update, ends turn cleanly.
  if (text === '/compact' || text.startsWith('/compact ')) {
    session.usedTokens = Math.max(512, Math.floor(session.usedTokens * 0.25))
    notifyUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: session.usedTokens,
      size: session.contextWindow,
      _meta: { antigravity: { tier: session.tier } },
    })
    respond(id, {
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 },
    })
    return
  }

  // Server-expanded /plan command
  if (text === '/plan' || text.startsWith('/plan ')) {
    const goal = text.slice(5).trim() || 'default task'
    notifyUpdate(sessionId, {
      sessionUpdate: 'plan',
      entries: [
        { id: 'p1', content: `Analyze ${goal}`, status: 'completed', priority: 'high' },
        { id: 'p2', content: `Implement ${goal}`, status: 'in_progress', priority: 'high' },
        { id: 'p3', content: `Verify ${goal}`, status: 'pending', priority: 'medium' },
      ],
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Plan prepared for: ${goal}` },
    })
    session.usedTokens += 350
    notifyUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: session.usedTokens,
      size: session.contextWindow,
      _meta: { antigravity: { tier: session.tier } },
    })
    respond(id, {
      stopReason: 'end_turn',
      usage: { inputTokens: 200, outputTokens: 150, totalTokens: 350 },
    })
    return
  }

  // Echo _meta.antigravity.systemPrompt.append
  if (text.includes('[ECHO_APPEND]')) {
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `APPEND:${session.systemPromptAppend || '(none)'}` },
    })
    respond(id, { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 } })
    return
  }

  // Echo prompt block structure + additionalDirectories
  if (text.includes('[ECHO_BLOCKS]')) {
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: JSON.stringify({
          blocks: promptBlocks.map(b => ({
            type: b.type,
            uri: (b.resource as Record<string, unknown> | undefined)?.uri,
            mimeType: b.mimeType ?? (b.resource as Record<string, unknown> | undefined)?.mimeType,
          })),
          additionalDirectories: session.additionalDirectories,
          mode: session.mode,
        }),
      },
    })
    respond(id, { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 50, totalTokens: 100 } })
    return
  }

  // Call attached MCP server directly from mock ACP server
  if (text.startsWith('[MCP_CALL]')) {
    const specRaw = text.slice('[MCP_CALL]'.length).trim()
    const spec = JSON.parse(specRaw) as {
      serverName?: string
      method: string
      params?: Record<string, unknown>
    }
    const target = spec.serverName
      ? session.mcpServers.find(s => s.name === spec.serverName)
      : session.mcpServers[0]
    if (!target) {
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify({ error: 'NO_MCP_SERVER' }) },
      })
      respond(id, { stopReason: 'end_turn' })
      return
    }
    try {
      const mcpResult = await callMcpServer(target, spec.method, spec.params ?? {})
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(mcpResult) },
      })
      respond(id, { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 80, totalTokens: 160 } })
    } catch (error) {
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify({ error: String(error) }) },
      })
      respond(id, { stopReason: 'end_turn' })
    }
    return
  }

  // Permission request test
  if (text.includes('[PERMISSION]')) {
    const decision = (await requestClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'tc_perm_1',
        title: 'Run shell command: npm test',
        kind: 'execute',
        rawInput: { command: 'npm test' },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    })) as { outcome?: { outcome?: string; optionId?: string } }
    if (decision?.outcome?.optionId === 'allow_once') {
      notifyUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Permission granted and command succeeded.' },
      })
    }
    respond(id, { stopReason: 'end_turn' })
    return
  }

  // Elicitation roundtrip test: the REAL agy 1.5.27 `ask_question` form. Every
  // question is one `q<N>` property plus a `q<N>_other` free-text companion, and
  // the choices are `oneOf: [{const, title}]` — not `enum`. Captured verbatim
  // from `agy acp` so the mapping is tested against the shape agy actually sends.
  if (text.includes('[ELICIT_AGY]')) {
    const answer = (await requestClient('elicitation/create', {
      sessionId,
      toolCallId: 'call_mock_ask_question',
      mode: 'form',
      message: 'The agent has 3 questions.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: '这个仓库计划使用什么技术栈？',
            oneOf: [
              { const: '1', title: '(Recommended) TypeScript / Node.js' },
              { const: '2', title: 'Python' },
              { const: '3', title: 'Go' },
              { const: '4', title: 'Rust' },
            ],
          },
          q1_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: 这个仓库计划使用什么技术栈？',
          },
          q2: {
            type: 'string',
            title: '是否需要同时编写测试？',
            oneOf: [
              { const: '1', title: '(Recommended) 是，编写单元测试' },
              { const: '2', title: '是，编写单元测试与集成测试' },
              { const: '3', title: '暂不编写测试' },
            ],
          },
          q2_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: 是否需要同时编写测试？',
          },
          q3: {
            type: 'string',
            title: '确认需求后，是否现在就开始修改代码？',
            oneOf: [
              { const: '1', title: '(Recommended) 先给出方案，确认后再动手改代码' },
              { const: '2', title: '回答后立即开始修改代码' },
              { const: '3', title: '仅做分析/设计，暂不修改代码' },
            ],
          },
          q3_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: 确认需求后，是否现在就开始修改代码？',
          },
        },
      },
    })) as Record<string, unknown>
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `ELICIT_RESULT:${JSON.stringify(answer)}` },
    })
    respond(id, { stopReason: 'end_turn' })
    return
  }

  // Legacy/foreign form shape: plain `description` + `enum`/`boolean` properties.
  if (text.includes('[ELICIT]')) {
    const answer = (await requestClient('elicitation/create', {
      sessionId,
      mode: 'form',
      message: 'Please select deployment environment',
      requestedSchema: {
        type: 'object',
        properties: {
          env: { type: 'string', enum: ['staging', 'production'], description: 'Target environment' },
          confirm: { type: 'boolean', description: 'Confirm action' },
        },
        required: ['env'],
      },
    })) as Record<string, unknown>
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `ELICIT_RESULT:${JSON.stringify(answer)}` },
    })
    respond(id, { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 } })
    return
  }

  // Slow or cancelable prompt (for mid-turn steer and soft cancel tests)
  if (text.includes('[SLOW]') || text.includes('[CANCELABLE]')) {
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Thinking through initial step...' },
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Part 1 before steer. ' },
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_slow_1',
      title: 'Inspecting workspace files',
      kind: 'read',
      status: 'in_progress',
      locations: [{ path: `${session.cwd}/README.md`, line: 1 }],
    })

    await new Promise<void>(resolve => {
      let settled = false
      const settle = (stopReason: string, withUsage = false) => {
        if (settled) return
        settled = true
        if (session.activePrompt?.requestId === id) {
          session.activePrompt = undefined
        }
        if (withUsage) {
          session.usedTokens += 240
          notifyUpdate(sessionId, {
            sessionUpdate: 'usage_update',
            used: session.usedTokens,
            size: session.contextWindow,
            _meta: { antigravity: { tier: session.tier } },
          })
          respond(id, {
            stopReason,
            usage: { inputTokens: 160, outputTokens: 80, totalTokens: 240 },
          })
        } else {
          respond(id, { stopReason })
        }
        resolve()
      }
      const timer = setTimeout(() => {
        notifyUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_slow_1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Read 42 lines' } }],
        })
        notifyUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Finished slow work.' },
        })
        settle('end_turn', true)
      }, text.includes('[CANCELABLE]') ? 5_000 : 800)
      session.activePrompt = { requestId: id, resolveEarly: settle, timer }
    })
    return
  }

  // agy keeps its step list through the ACP tool `update_steps`, not through
  // ACP `plan`: every announcement is a NEW tool call carrying the WHOLE list as
  // `{steps: [{status, title}]}` with statuses `done`/`in_progress`/`pending`.
  // A real session sends the same call once `in_progress` and once `completed`
  // with the identical payload, and the completed update carries no `name`.
  if (text.includes('[UPDATE_STEPS]')) {
    const step = (status: string, title: string) => ({ status, title })
    const initial = [
      step('done', 'Read the ACP logs'),
      step('done', 'Map update_steps to plan entries'),
      step('in_progress', 'Write the native todo mirror'),
      step('pending', 'Add regression tests'),
      step('pending', 'Run typecheck and tests'),
      step('pending', 'Ship the release'),
    ]
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_steps_1',
      name: 'update_steps',
      title: 'Run update_steps',
      kind: 'other',
      status: 'in_progress',
      rawInput: { steps: initial },
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_steps_1',
      status: 'completed',
    })
    const progressed = [
      step('done', 'Read the ACP logs'),
      step('done', 'Map update_steps to plan entries'),
      step('done', 'Write the native todo mirror'),
      step('in_progress', 'Add regression tests'),
      step('pending', 'Run typecheck and tests'),
      step('pending', 'Ship the release'),
    ]
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_steps_2',
      name: 'update_steps',
      title: 'Run update_steps',
      kind: 'other',
      status: 'in_progress',
      rawInput: { steps: progressed },
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_steps_2',
      status: 'completed',
      rawInput: { steps: progressed },
    })
    // Wire-name variants must still be recognised, and an empty list clears the
    // native list (todo/write is a whole-list replacement).
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_steps_3',
      name: 'mcp__antigravity__update_steps',
      title: 'update-steps',
      kind: 'other',
      status: 'in_progress',
      rawInput: { steps: [] },
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Steps synced.' },
    })
    respond(id, { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 } })
    return
  }

  // Rich multi-segment prompt: thought -> text1 -> tool(with diff) -> plan -> text2 -> usage + title
  if (text.includes('[RICH]')) {
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Pure model reasoning only.' },
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Checking file first. ' },
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_edit_1',
      title: 'Edit src/app.ts',
      kind: 'edit',
      status: 'in_progress',
      locations: [{ path: `${session.cwd}/src/app.ts`, line: 12 }],
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_edit_1',
      status: 'completed',
      content: [
        {
          type: 'diff',
          path: `${session.cwd}/src/app.ts`,
          oldText: 'const x = 1',
          newText: 'const x = 2',
        },
      ],
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Update app.ts', status: 'completed', priority: 'high' },
        { content: 'Run tests', status: 'in_progress', priority: 'medium' },
      ],
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Done updating file.' },
    })
    session.title = 'Rich Timeline Session'
    notifyUpdate(sessionId, {
      sessionUpdate: 'session_info_update',
      title: session.title,
    })
    session.usedTokens += 512
    notifyUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: session.usedTokens,
      size: session.contextWindow,
      _meta: { antigravity: { tier: session.tier } },
    })
    respond(id, {
      stopReason: 'end_turn',
      usage: { inputTokens: 312, outputTokens: 200, totalTokens: 512 },
    })
    return
  }

  // Aggregate usage: PromptResponse.usage carries agy's session-cumulative
  // token totals (including multi-million cache reads across internal calls),
  // while usage_update announces the true window occupancy.
  if (text.includes('[USAGE_AGGREGATE]')) {
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Aggregate usage turn.' },
    })
    session.usedTokens = 5_000
    notifyUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: session.usedTokens,
      size: session.contextWindow,
    })
    respond(id, {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 900,
        outputTokens: 100,
        totalTokens: 1_000_000,
        cachedReadTokens: 7_000_000,
        cachedWriteTokens: 12_000,
      },
    })
    return
  }

  // Same cumulative totals, but agy never sent usage_update this turn.
  if (text.includes('[USAGE_NO_UPDATE]')) {
    notifyUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'No usage_update turn.' },
    })
    respond(id, {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 4_200_000,
        outputTokens: 100,
        totalTokens: 4_200_100,
        cachedReadTokens: 3_000_000,
      },
    })
    return
  }

  // Default echo response (also serves as Prompt B after steer or follow-up after cancel)
  const turnNo = session.turns.length
  notifyUpdate(sessionId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: `Reasoning for turn ${turnNo}.` },
  })
  notifyUpdate(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: `Echo(${turnNo}): ${text}` },
  })
  session.usedTokens += 180
  notifyUpdate(sessionId, {
    sessionUpdate: 'usage_update',
    used: session.usedTokens,
    size: session.contextWindow,
    _meta: { antigravity: { tier: session.tier } },
  })
  if (turnNo === 1 && !session.title) {
    session.title = `Session: ${text.slice(0, 32)}`
    notifyUpdate(sessionId, {
      sessionUpdate: 'session_info_update',
      title: session.title,
    })
  }
  respond(id, {
    stopReason: 'end_turn',
    usage: { inputTokens: 120, outputTokens: 60, totalTokens: 180 },
  })
}

async function handleMessage(msg: JsonRpcRequest): Promise<void> {
  // Response to server-initiated request (permission / elicitation)
  if (msg.method === undefined && msg.id !== undefined) {
    const pending = pendingClientRequests.get(Number(msg.id))
    if (pending) {
      pendingClientRequests.delete(Number(msg.id))
      if (msg.error) pending.reject(new Error(msg.error.message))
      else pending.resolve(msg.result)
    }
    return
  }

  const { id, method, params = {} } = msg
  logEvent({ method, params })

  if (method === 'initialize' && id !== undefined) {
    respond(id, {
      protocolVersion: 1,
      agentInfo: { name: 'agy-mock', version: '1.5.25' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { fork: {}, list: {}, load: {}, resume: {} },
      },
    })
    return
  }

  if (method === 'session/new' && id !== undefined) {
    const sessionId = `agy_sess_${nextSessionSeq++}`
    const cwd = String(params.cwd ?? process.cwd())
    const meta = (params._meta as Record<string, unknown> | undefined)?.antigravity as
      | Record<string, unknown>
      | undefined
    const appendText = String((meta?.systemPrompt as Record<string, unknown> | undefined)?.append ?? '')
    const additionalDirectories = Array.isArray(meta?.additionalDirectories)
      ? meta.additionalDirectories.map(String)
      : []
    const mcpServers = Array.isArray(params.mcpServers)
      ? (params.mcpServers as MockSessionState['mcpServers'])
      : []

    const session: MockSessionState = {
      sessionId,
      cwd,
      title: '',
      mode: 'default',
      model: 'gemini-3-pro',
      thoughtLevel: 'high',
      systemPromptAppend: appendText,
      additionalDirectories,
      mcpServers,
      turns: [],
      usedTokens: 0,
      contextWindow: 1_048_576,
      tier: 'ultra',
    }
    sessions.set(sessionId, session)

    // Emit non-prompt updates right at session creation (just like real agy 1.5.25!)
    respond(id, sessionResponsePayload(session))
    notifyUpdate(sessionId, {
      sessionUpdate: 'available_commands_update',
      availableCommands: NATIVE_COMMANDS,
    })
    notifyUpdate(sessionId, {
      sessionUpdate: 'current_mode_update',
      currentModeId: session.mode,
    })
    return
  }

  if (method === 'session/resume' && id !== undefined) {
    const sessionId = String(params.sessionId ?? '')
    let session = sessions.get(sessionId)
    if (!session) {
      const cwd = String(params.cwd ?? process.cwd())
      const meta = (params._meta as Record<string, unknown> | undefined)?.antigravity as
        | Record<string, unknown>
        | undefined
      const appendText = String((meta?.systemPrompt as Record<string, unknown> | undefined)?.append ?? '')
      session = {
        sessionId,
        cwd,
        title: `Resumed ${sessionId}`,
        mode: 'default',
        model: 'gemini-3-pro',
        thoughtLevel: 'high',
        systemPromptAppend: appendText,
        additionalDirectories: [],
        mcpServers: Array.isArray(params.mcpServers)
          ? (params.mcpServers as MockSessionState['mcpServers'])
          : [],
        turns: [],
        usedTokens: 1024,
        contextWindow: 1_048_576,
        tier: 'ultra',
      }
      sessions.set(sessionId, session)
    }
    respond(id, sessionResponsePayload(session))
    notifyUpdate(sessionId, {
      sessionUpdate: 'available_commands_update',
      availableCommands: NATIVE_COMMANDS,
    })
    return
  }

  if (method === 'session/load' && id !== undefined) {
    const sessionId = String(params.sessionId ?? '')
    const session = sessions.get(sessionId)
    if (!session) {
      respondError(id, -32602, `Session not found: ${sessionId}`)
      return
    }
    respond(id, sessionResponsePayload(session))
    notifyUpdate(sessionId, {
      sessionUpdate: 'session_info_update',
      title: session.title || `Loaded ${sessionId}`,
    })
    return
  }

  if (method === 'session/list' && id !== undefined) {
    const filterCwd = typeof params.cwd === 'string' ? params.cwd : undefined
    const list = [...sessions.values()]
      .filter(s => !filterCwd || s.cwd === filterCwd)
      .map(s => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        title: s.title || `Untitled ${s.sessionId}`,
        updatedAt: new Date().toISOString(),
      }))
    respond(id, { sessions: list })
    return
  }

  if (method === 'session/fork' && id !== undefined) {
    const parentId = String(params.sessionId ?? '')
    const parent = sessions.get(parentId)
    if (!parent) {
      respondError(id, -32602, `Cannot fork unknown session: ${parentId}`)
      return
    }
    const childId = `agy_fork_${nextSessionSeq++}`
    const child: MockSessionState = {
      ...parent,
      sessionId: childId,
      cwd: String(params.cwd ?? parent.cwd),
      title: parent.title ? `${parent.title} (fork)` : `Fork of ${parentId}`,
      turns: [...parent.turns],
      additionalDirectories: [...parent.additionalDirectories],
      mcpServers: Array.isArray(params.mcpServers) && params.mcpServers.length > 0
        ? (params.mcpServers as MockSessionState['mcpServers'])
        : [...parent.mcpServers],
      activePrompt: undefined,
    }
    sessions.set(childId, child)
    respond(id, sessionResponsePayload(child))
    notifyUpdate(childId, {
      sessionUpdate: 'available_commands_update',
      availableCommands: NATIVE_COMMANDS,
    })
    return
  }

  if (method === 'session/set_config_option' && id !== undefined) {
    const session = sessions.get(String(params.sessionId ?? ''))
    if (!session) {
      respondError(id, -32602, 'Unknown session')
      return
    }
    if (params.configId === 'model') session.model = String(params.value)
    if (params.configId === 'thought_level') session.thoughtLevel = String(params.value)
    respond(id, { configOptions: configOptionsFor(session) })
    return
  }

  if (method === 'session/set_mode' && id !== undefined) {
    const session = sessions.get(String(params.sessionId ?? ''))
    if (!session) {
      respondError(id, -32602, 'Unknown session')
      return
    }
    const modeId = String(params.modeId ?? '')
    if (!['default', 'accept-edits', 'plan'].includes(modeId)) {
      respondError(id, -32602, `Unsupported mode: ${modeId}`)
      return
    }
    session.mode = modeId
    notifyUpdate(session.sessionId, {
      sessionUpdate: 'current_mode_update',
      currentModeId: modeId,
    })
    respond(id, {})
    return
  }

  if (method === 'session/prompt' && id !== undefined) {
    // Do NOT await synchronously so concurrent prompt B can arrive while prompt A is open!
    void handlePrompt(id, params)
    return
  }

  if (method === 'session/cancel') {
    const session = sessions.get(String(params.sessionId ?? ''))
    if (session?.activePrompt) {
      const active = session.activePrompt
      session.activePrompt = undefined
      if (active.timer) clearTimeout(active.timer)
      // Verified agy 1.5.25 soft cancel: ~15ms clean return with stopReason: 'cancelled', session remains reusable.
      setTimeout(() => {
        active.resolveEarly('cancelled', false)
      }, 15)
    }
    return
  }

  if (id !== undefined) {
    respondError(id, -32601, `Method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const parsed = JSON.parse(trimmed) as JsonRpcRequest
    void handleMessage(parsed)
  } catch (error) {
    process.stderr.write(`mock-acp-server parse error: ${String(error)}\n`)
  }
})
