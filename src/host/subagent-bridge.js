import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { z } from 'zod'
import manifest from '../../package.json' with { type: 'json' }

const HOST = '127.0.0.1'
const PATH = '/mcp'
const MCP_NAME = 'dsh_subagents'
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_RESULT_CHARS = 12 * 1024
const MAX_CHILDREN = 64
const MAX_TOOL_CALLS = 16
const MAX_WAIT_MS = 10_000
const NATIVE_BACKEND = 'spawn'

const text = max => z.string().min(1).max(max).refine(value => value.trim().length > 0)
const childId = z.uuid()
const tools = {
  start_subagent: {
    description: 'Start a native DSH child in the current DSH workspace. Give it a self-contained task. Returns a child id. Call subagent_status to collect the result.',
    input: z.strictObject({
      description: text(120),
      prompt: text(24_000),
      name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine(value => value !== 'lead').optional(),
    }),
  },
  send_subagent_message: {
    description: 'Continue an idle child previously started by this session. Returns a delivery receipt. Call subagent_status to collect the result.',
    input: z.strictObject({ childId, message: text(24_000) }),
  },
  subagent_status: {
    description: 'Read a child’s current status and bounded final reply for its latest activation. Optionally wait up to 10 seconds for a pending reply.',
    input: z.strictObject({ childId, waitMs: z.number().int().min(0).max(MAX_WAIT_MS).optional() }),
  },
}
const toolList = Object.entries(tools).map(([name, { description, input }]) => {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(input, { io: 'input' })
  return { name, description, inputSchema }
})

class BridgeError extends Error {}

function validateRoute(route) {
  if (typeof route?.provider !== 'string' || !route.provider.trim()
    || typeof route.model !== 'string' || !route.model.trim()
    || /antigravity|(^|[-_/])agy($|[-_/])/i.test(route.provider)) {
    throw new BridgeError('Antigravity delegation requires an explicit non-Antigravity DSH provider and model.')
  }
  return Object.freeze({ provider: route.provider.trim(), model: route.model.trim() })
}

function json(response, status, data) {
  if (response.destroyed) return
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

function rpcError(response, id, code, message, status = 200) {
  json(response, status, { jsonrpc: '2.0', id, error: { code, message } })
}

async function readJson(request) {
  if (Number(request.headers['content-length']) > MAX_REQUEST_BYTES) {
    request.resume()
    throw new BridgeError('Request exceeds the byte limit.')
  }
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_REQUEST_BYTES) throw new BridgeError('Request exceeds the byte limit.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function toolResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  }
}

function finalText(blocks) {
  let text = ''
  for (const block of blocks ?? []) {
    if (block.type !== 'text' || typeof block.text !== 'string' || !block.text) continue
    const available = MAX_RESULT_CHARS - text.length
    const prefix = text ? '\n\n' : ''
    if (prefix.length + block.text.length > available) {
      const remaining = (prefix + block.text.slice(0, available)).slice(0, available)
      return { text: text + remaining, truncated: true }
    }
    text += prefix + block.text
  }
  return { text }
}

function settle(record, stopReason, output) {
  record.status = 'settled'
  record.result = { stopReason, ...finalText(output) }
  for (const ready of record.waiters) ready()
}

function waitForResult(record, ms, signal) {
  if (record.status === 'settled' || !ms) return
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      record.waiters.delete(ready)
      signal.removeEventListener('abort', abort)
    }
    const ready = () => { finish(); resolve() }
    const abort = () => { finish(); reject(signal.reason) }
    const timer = setTimeout(ready, ms)
    record.waiters.add(ready)
    signal.addEventListener('abort', abort, { once: true })
  })
}

function statusOf(record) {
  return {
    childId: record.childId,
    name: record.name,
    status: record.status === 'settled' ? record.status : 'running',
    ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
    ...(record.result ?? {}),
  }
}

/** Host-owned, stateless MCP endpoint with capability scoped to one live agy parent. */
export async function openSubagentBridge({ ctx, agent, route, agentPreset }) {
  const agentOptions = validateRoute(route)
  const subagents = ctx.get('subagents')
  const llm = ctx.get('llm')
  const agents = ctx.get('agents')
  if (subagents?.getProvider(NATIVE_BACKEND)?.continuable !== true || !llm || !agents
    || !ctx.get('sessionPersistence') || !ctx.get('sessionQuery')) {
    throw new BridgeError('Native DSH subagents and Session persistence are required for Antigravity delegation.')
  }
  const assertParent = () => {
    if (agents.get(agent.id) !== agent || subagents.rootOf(agent) !== agent) {
      throw new BridgeError('Antigravity delegation requires the exact live DSH root Agent.')
    }
  }
  assertParent()

  const records = new Map()
  const authorization = Buffer.from(`Bearer ${randomBytes(32).toString('base64url')}`)
  const lifetime = new AbortController()
  let activePrompt
  let pendingStarts = 0
  let activeCalls = 0
  let baseUrl
  let closing

  const ownRecord = info => {
    if (info.local && info.provider === NATIVE_BACKEND && info.parentSessionId === agent.id) return records.get(info.id)
    return undefined
  }
  // Initial completion has an exact activation promise. A follow-up has only an inbox receipt,
  // so bind its eventual result to the relay-owned child and the new native residency's run id.
  const stopStart = agent.ctx.on('subagent/start', info => {
    const record = ownRecord(info)
    if (record?.following && record.status === 'running' && record.runId === undefined) record.runId = info.runId
  })
  const stopEnd = agent.ctx.on('subagent/end', info => {
    const record = ownRecord(info)
    if (record?.following && record.runId === info.runId) settle(record, info.stopReason, info.lastAssistantMessage)
  })

  async function invoke(name, input, signal) {
    signal.throwIfAborted()
    assertParent()
    if (name === 'start_subagent') {
      const maxDepth = Math.min(1, subagents.resolveMaxDepth())
      if (!(maxDepth > 0)) throw new BridgeError('Native DSH delegation is disabled by the Host depth policy.')
      if (records.size + pendingStarts >= MAX_CHILDREN) throw new BridgeError('This Antigravity connection has reached its child limit.')
      pendingStarts += 1
      try {
        await llm.resolveCallConfig(agentOptions, signal)
        signal.throwIfAborted()
        const activation = await subagents.startActivation({
          childId: randomUUID(),
          provider: NATIVE_BACKEND,
          parent: agent,
          label: input.description,
          name: input.name,
          prompt: [{ type: 'text', text: input.prompt }],
          agentOptions,
          ...(agentPreset === undefined ? {} : { agentPreset }),
          maxDepth,
          signal,
          delivery: 'caller',
        })
        const record = { childId: activation.childId, name: activation.name, messageId: activation.messageId, status: 'running', waiters: new Set() }
        records.set(record.childId, record)
        void activation.result.then(
          result => settle(record, result.stopReason, result.output),
          () => settle(record, 'error'),
        )
        return statusOf(record)
      } finally {
        pendingStarts -= 1
      }
    }

    const record = records.get(input.childId)
    if (!record) throw new BridgeError('This Antigravity connection does not own that child.')
    if (name === 'subagent_status') {
      await waitForResult(record, input.waitMs, signal)
      signal.throwIfAborted()
      return statusOf(record)
    }
    if (record.status !== 'settled' || agents.get(record.childId)) {
      throw new BridgeError('The child is still working. Collect its result before sending another message.')
    }
    const previous = { status: record.status, result: record.result, following: record.following, runId: record.runId }
    Object.assign(record, { status: 'running', result: undefined, following: true, runId: undefined })
    try {
      record.messageId = await subagents.sendMessage(agent, record.childId, [{ type: 'text', text: input.message }], { signal })
    } catch (error) {
      Object.assign(record, previous)
      for (const ready of record.waiters) ready()
      throw error
    }
    return statusOf(record)
  }

  async function callTool(params, signal) {
    const { name } = params ?? {}
    if (typeof name !== 'string' || !Object.hasOwn(tools, name)) return toolResult({ error: 'Unknown tool.' }, true)
    const input = tools[name].input.safeParse(params?.arguments ?? {})
    if (!input.success) return toolResult({ error: 'Tool arguments do not match its input schema.' }, true)
    const prompt = activePrompt
    if (!prompt || prompt.signal.aborted) return toolResult({ error: 'A live Antigravity prompt is required.' }, true)
    if (activeCalls >= MAX_TOOL_CALLS) return toolResult({ error: 'Too many concurrent DSH bridge calls.' }, true)
    activeCalls += 1
    const toolSignal = AbortSignal.any([signal, prompt.signal, lifetime.signal])
    try {
      return toolResult(await invoke(name, input.data, toolSignal))
    } catch (error) {
      const message = toolSignal.aborted ? 'The DSH bridge call was cancelled.'
        : error instanceof BridgeError ? error.message : 'DSH could not complete the subagent operation. Check the selected model, permissions, and subagent limits.'
      return toolResult({ error: message }, true)
    } finally {
      activeCalls -= 1
    }
  }

  async function handle(request, response) {
    if (request.headers.host !== new URL(baseUrl).host
      || (request.headers.origin !== undefined && request.headers.origin !== baseUrl)) {
      response.writeHead(403).end()
      return
    }
    if (request.url !== PATH) { response.writeHead(404).end(); return }
    const supplied = Buffer.from(request.headers.authorization ?? '')
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      response.writeHead(401).end()
      return
    }
    if (request.method !== 'POST') { response.writeHead(405, { Allow: 'POST' }).end(); return }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
      response.writeHead(415).end()
      return
    }
    const controller = new AbortController()
    response.once('close', () => { if (!response.writableEnded) controller.abort() })
    let call
    try {
      call = await readJson(request)
    } catch (error) {
      if (error instanceof BridgeError) rpcError(response, null, -32600, error.message, 413)
      else rpcError(response, null, -32700, 'Invalid JSON.', 400)
      return
    }
    const id = call?.id
    if (call?.jsonrpc !== '2.0' || typeof call.method !== 'string'
      || (id !== undefined && typeof id !== 'string' && typeof id !== 'number')) {
      rpcError(response, null, -32600, 'Invalid JSON-RPC request.', 400)
      return
    }
    if (id === undefined) { response.writeHead(202).end(); return }
    let result
    switch (call.method) {
      case 'initialize': {
        const requested = call.params?.protocolVersion
        result = {
          protocolVersion: MCP_VERSIONS.includes(requested) ? requested : MCP_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: MCP_NAME, version: manifest.version },
        }
        break
      }
      case 'server/discover':
      case 'ping': result = {}; break
      case 'tools/list': result = { tools: toolList }; break
      case 'tools/call': result = await callTool(call.params, controller.signal); break
      default: rpcError(response, id, -32601, 'Unknown method.'); return
    }
    json(response, 200, { jsonrpc: '2.0', id, result })
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, (request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500).end()
      else if (!response.writableEnded) response.end()
    })
  })
  const close = () => {
    closing ??= (async () => {
      lifetime.abort()
      activePrompt?.abort()
      stopStart()
      stopEnd()
      if (server.listening) {
        await new Promise(resolve => {
          server.close(resolve)
          server.closeAllConnections()
        })
      }
    })()
    return closing
  }
  try {
    await once(server.listen(0, HOST), 'listening')
    baseUrl = `http://${HOST}:${server.address().port}`
    assertParent()
  } catch (error) {
    await close()
    throw error
  }

  return {
    mcpServer: {
      type: 'http',
      name: MCP_NAME,
      url: `${baseUrl}${PATH}`,
      headers: [{ name: 'Authorization', value: authorization.toString() }],
    },
    ownsChild: id => records.has(id),
    beginPrompt(signal) {
      lifetime.signal.throwIfAborted()
      signal?.throwIfAborted()
      if (activePrompt) throw new BridgeError('An Antigravity prompt is already active.')
      const prompt = new AbortController()
      activePrompt = prompt
      const abort = () => { prompt.abort(signal.reason) }
      signal?.addEventListener('abort', abort, { once: true })
      return () => {
        signal?.removeEventListener('abort', abort)
        prompt.abort()
        if (activePrompt === prompt) activePrompt = undefined
      }
    },
    close,
  }
}
