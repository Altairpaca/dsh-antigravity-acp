import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PLUGIN_RECORD_TYPES } from '../../shared/constants.ts'
import type { SubagentRoleRoute } from '../../shared/types.ts'
import type { AcpMcpServerSpec } from '../acp-process.ts'
import { isLocalDeployment } from '../deployment.ts'
import { emitPluginRecord, type SessionLogTarget } from '../event-mapper.ts'
import type { SessionBridgeLike } from '../native-session.ts'

const MAX_BODY_BYTES = 64 * 1024
const MAX_CHILDREN = 64
const MAX_CONCURRENT_CALLS = 16
const MAX_OUTPUT_CHARS = 12 * 1024
const MAX_WAIT_MS = 10_000
const NEVER_ABORTED = new AbortController().signal

interface TrackedChild {
  readonly runId: string
  readonly role: string
  readonly routeLabel: string
  status: 'running' | 'completed' | 'failed' | 'aborted'
  outputText?: string
  error?: string
  readonly resultPromise: Promise<void>
  readonly dispose?: () => Promise<void>
}

export interface SubagentBridgeRuntimeLike {
  startActivation(spec: {
    parent: unknown
    provider: string
    prompt: Array<{ type: 'text'; text: string }>
    maxDepth?: number
    role?: string
    label?: string
    delivery?: 'parent' | 'caller'
    agentOptions?: {
      provider?: string
      model?: string
      reasoningEffort?: string
    }
    signal?: AbortSignal
  }): Promise<{
    childId?: string
    name?: string
    id?: string
    result: Promise<{
      output?: readonly { type: string; text?: string }[]
      stopReason?: string
      diagnostic?: string
    }>
    dispose?: () => Promise<void>
  }>
  sendMessage?(
    sender: unknown,
    targetId: string,
    content: Array<{ type: 'text'; text: string }>,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>
}

export interface OpenSubagentMcpBridgeOptions {
  readonly ctx: {
    get?(service: string): unknown
    subagents?: SubagentBridgeRuntimeLike
  }
  readonly agent: {
    readonly id: string
    readonly session?: SessionLogTarget
  }
  readonly routes: ReadonlyMap<string, SubagentRoleRoute>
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

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function jsonToolResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  }
}

/**
 * Upgraded Antigravity → DSH loopback HTTP JSON-RPC 2.0 MCP bridge.
 *
 * Key properties:
 * - Multi-role DSH subagent routing (`routes` map keyed by role, with `'default'` fallback)
 * - Strictly returns pure structured JSON (no implicit prompt injection!)
 * - Loopback-only (`127.0.0.1:0/mcp`) with 256-bit Bearer token + Host/Origin validation
 * - Persists `plugin:antigravity/subagent` timeline cards onto the parent DSH session
 */
export async function openSubagentMcpBridge(
  options: OpenSubagentMcpBridgeOptions,
): Promise<SessionBridgeLike> {
  if (!isLocalDeployment(options.ctx)) {
    throw new Error('DSH subagent MCP bridge requires a loopback-only DSH listener.')
  }
  const subagents = (typeof options.ctx.get === 'function'
    ? options.ctx.get('subagents')
    : options.ctx.subagents) as SubagentBridgeRuntimeLike | undefined
  if (!subagents) {
    throw new Error('DSH subagents service is unavailable.')
  }
  if (options.routes.size === 0) {
    throw new Error('No DSH subagent routes are configured.')
  }

  const token = randomBytes(32).toString('hex')
  const children = new Map<string, TrackedChild>()
  let activePromptSignal: AbortSignal | undefined
  let inflightCalls = 0
  let closed = false

  const resolveRoleRoute = (requestedRole?: string): SubagentRoleRoute | undefined => {
    const key = requestedRole?.trim().toLowerCase()
    if (key && options.routes.has(key)) return options.routes.get(key)
    return options.routes.get('default') ?? [...options.routes.values()][0]
  }

  const toolsList = [
    {
      name: 'list_subagent_roles',
      description: 'List configured DSH subagent roles and their provider/model routes.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'start_subagent',
      description: 'Delegate a task to a DSH subagent selected by role. Returns structured JSON.',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Task description for the subagent' },
          role: { type: 'string', description: 'Configured subagent role (e.g. researcher, reviewer, default)' },
          waitMs: { type: 'number', description: 'Optional wait timeout in milliseconds (max 10000)' },
        },
        required: ['task'],
        additionalProperties: false,
      },
    },
    {
      name: 'send_subagent_message',
      description: 'Send a follow-up message to an existing child subagent run by runId.',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['runId', 'message'],
        additionalProperties: false,
      },
    },
    {
      name: 'subagent_status',
      description: 'Inspect structured JSON status and output of one or all delegated DSH subagents.',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  ]

  async function handleToolCall(name: string, args: Record<string, unknown>) {
    if (name === 'list_subagent_roles') {
      return jsonToolResult({
        ok: true,
        roles: [...options.routes.values()].map(r => ({
          role: r.role,
          provider: r.provider,
          model: r.model,
          ...(r.reasoningEffort ? { reasoningEffort: r.reasoningEffort } : {}),
        })),
      })
    }

    if (name === 'start_subagent') {
      if (children.size >= MAX_CHILDREN) {
        return jsonToolResult({ ok: false, error: 'MAX_CHILDREN_REACHED' }, true)
      }
      const task = typeof args.task === 'string' ? args.task.trim() : ''
      if (!task) {
        return jsonToolResult({ ok: false, error: 'EMPTY_TASK' }, true)
      }
      const requestedRole = typeof args.role === 'string' ? args.role.trim().toLowerCase() : undefined
      const route = resolveRoleRoute(requestedRole)
      if (!route) {
        return jsonToolResult({ ok: false, error: 'ROUTE_NOT_FOUND', role: requestedRole }, true)
      }

      const routeLabel = `${route.provider}/${route.model}${route.reasoningEffort ? `@${route.reasoningEffort}` : ''}`
      const activation = await subagents!.startActivation({
        parent: options.agent,
        provider: 'spawn',
        label: `agy:${route.role}`.slice(0, 64),
        delivery: 'caller',
        prompt: [{ type: 'text', text: task }],
        maxDepth: 1,
        agentOptions: {
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
        },
        signal: activePromptSignal ?? NEVER_ABORTED,
      })

      // dsh-subagent@0.2.2-rc.5 publishes `childId`; older shapes used `id`.
      const runId = String(activation.childId ?? activation.id ?? '')
      const tracked: TrackedChild = {
        runId,
        role: route.role,
        routeLabel,
        status: 'running',
        dispose: activation.dispose,
        resultPromise: activation.result.then(
          res => {
            const text = (res.output ?? [])
              .filter(b => b.type === 'text' && b.text)
              .map(b => b.text!)
              .join('\n')
              .slice(0, MAX_OUTPUT_CHARS)
            tracked.outputText = text
            tracked.status = res.stopReason === 'aborted'
              ? 'aborted'
              : res.stopReason === 'error'
                ? 'failed'
                : 'completed'
            if (res.diagnostic) tracked.error = res.diagnostic
            emitPluginRecord(options.agent.session, PLUGIN_RECORD_TYPES.subagent, {
              turn: 1,
              step: 1,
              runId,
              role: route.role,
              route: routeLabel,
              provider: 'spawn',
              status: tracked.status,
              ...(text ? { summary: text.slice(0, 1000) } : {}),
              ...(tracked.error ? { error: tracked.error } : {}),
              updatedAt: Date.now(),
            })
          },
          err => {
            tracked.status = 'failed'
            tracked.error = err instanceof Error ? err.message : String(err)
            emitPluginRecord(options.agent.session, PLUGIN_RECORD_TYPES.subagent, {
              turn: 1,
              step: 1,
              runId,
              role: route.role,
              route: routeLabel,
              provider: 'spawn',
              status: 'failed',
              error: tracked.error,
              updatedAt: Date.now(),
            })
          },
        ),
      }
      children.set(runId, tracked)

      emitPluginRecord(options.agent.session, PLUGIN_RECORD_TYPES.subagent, {
        turn: 1,
        step: 1,
        runId,
        role: route.role,
        route: routeLabel,
        provider: 'spawn',
        status: 'running',
        updatedAt: Date.now(),
      })

      const waitMs = Math.min(
        MAX_WAIT_MS,
        typeof args.waitMs === 'number' && args.waitMs >= 0 ? args.waitMs : 2_000,
      )
      if (waitMs > 0) {
        await Promise.race([
          tracked.resultPromise,
          new Promise<void>(resolve => setTimeout(resolve, waitMs)),
        ])
      }

      return jsonToolResult({
        ok: true,
        runId,
        role: tracked.role,
        route: tracked.routeLabel,
        status: tracked.status,
        ...(tracked.outputText !== undefined ? { output: tracked.outputText } : {}),
        ...(tracked.error !== undefined ? { error: tracked.error } : {}),
      })
    }

    if (name === 'send_subagent_message') {
      const runId = typeof args.runId === 'string' ? args.runId.trim() : ''
      const message = typeof args.message === 'string' ? args.message.trim() : ''
      const child = children.get(runId)
      if (!child) {
        return jsonToolResult({ ok: false, error: 'UNKNOWN_RUN_ID', runId }, true)
      }
      if (!message) {
        return jsonToolResult({ ok: false, error: 'EMPTY_MESSAGE' }, true)
      }
      if (!subagents!.sendMessage) {
        return jsonToolResult({ ok: false, error: 'SEND_MESSAGE_UNSUPPORTED' }, true)
      }
      const reply = await subagents!.sendMessage(
        options.agent,
        runId,
        [{ type: 'text', text: message }],
        { signal: activePromptSignal },
      )
      return jsonToolResult({
        ok: true,
        runId,
        role: child.role,
        route: child.routeLabel,
        reply,
      })
    }

    if (name === 'subagent_status') {
      const runId = typeof args.runId === 'string' ? args.runId.trim() : undefined
      if (runId) {
        const child = children.get(runId)
        if (!child) return jsonToolResult({ ok: false, error: 'UNKNOWN_RUN_ID', runId }, true)
        return jsonToolResult({
          ok: true,
          runId: child.runId,
          role: child.role,
          route: child.routeLabel,
          status: child.status,
          ...(child.outputText !== undefined ? { output: child.outputText } : {}),
          ...(child.error !== undefined ? { error: child.error } : {}),
        })
      }
      return jsonToolResult({
        ok: true,
        runs: [...children.values()].map(c => ({
          runId: c.runId,
          role: c.role,
          route: c.routeLabel,
          status: c.status,
          ...(c.outputText !== undefined ? { output: c.outputText } : {}),
          ...(c.error !== undefined ? { error: c.error } : {}),
        })),
      })
    }

    return jsonToolResult({ ok: false, error: 'UNKNOWN_TOOL', tool: name }, true)
  }

  const server: Server = createServer(async (req, res) => {
    if (closed) {
      writeJson(res, 503, { jsonrpc: '2.0', error: { code: -32000, message: 'Bridge closed' } })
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
      writeJson(res, 429, { error: 'Too many concurrent MCP calls' })
      return
    }

    inflightCalls += 1
    try {
      const raw = await readBody(req, MAX_BODY_BYTES)
      const rpc = JSON.parse(raw) as {
        id?: string | number
        method?: string
        params?: Record<string, unknown>
      }
      const { id, method, params = {} } = rpc

      if (method === 'initialize') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'dsh-subagents', version: '0.1.0' },
          },
        })
        return
      }
      if (method === 'tools/list') {
        writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools: toolsList } })
        return
      }
      if (method === 'tools/call') {
        const toolName = String(params.name ?? '')
        const toolArgs = (params.arguments && typeof params.arguments === 'object'
          ? params.arguments
          : {}) as Record<string, unknown>
        const result = await handleToolCall(toolName, toolArgs)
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
    name: 'dsh-subagents',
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
      await Promise.allSettled([...children.values()].map(c => c.dispose?.()))
      children.clear()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
