import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const sessionId = 'session-1'
const options = [
  { id: 'model', category: 'model', type: 'select', currentValue: 'model-a', options: [
    { value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' },
  ] },
  { id: 'thinking', category: 'thought_level', type: 'select', currentValue: 'medium', options: [
    { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' },
  ] },
]
const pending = new Map()
let permissionResponse
const remembered = new Map()
const reader = createInterface({ input: process.stdin })
const write = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const update = update => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

reader.on('line', line => {
  const request = JSON.parse(line)
  if (request.id === 'permission-1') {
    permissionResponse?.(request.result?.outcome)
    return
  }
  if (!request.method) return
  if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${request.method}\n`)
  if (request.method === 'session/cancel') {
    pending.get(request.params.sessionId)?.({ stopReason: 'cancelled' })
    return
  }
  const { id } = request
  if (request.method === 'initialize') {
    if (process.env.FAKE_AGY_INITIALIZE_LOG) appendFileSync(process.env.FAKE_AGY_INITIALIZE_LOG, JSON.stringify(request.params))
    return write({ jsonrpc: '2.0', id, result: {
      protocolVersion: 1,
      agentInfo: { name: 'Fake Antigravity', version: '1.0.0' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: process.env.FAKE_AGY_DISABLE_IMAGE !== '1',
          audio: false,
          embeddedContext: true,
        },
        sessionCapabilities: { list: {}, resume: {} },
      },
    } })
  }
  if (request.method === 'session/new' || request.method === 'session/resume') {
    return write({ jsonrpc: '2.0', id, result: { sessionId, title: 'Fake session', configOptions: structuredClone(options) } })
  }
  if (request.method === 'session/set_config_option') {
    const option = options.find(item => item.id === request.params.configId)
    option.currentValue = request.params.value
    return write({ jsonrpc: '2.0', id, result: { configOptions: structuredClone(options) } })
  }
  if (request.method === 'session/prompt') {
    const blocks = request.params.prompt
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n')
    const images = blocks.filter(block => block.type === 'image')
    const respond = result => {
      pending.delete(request.params.sessionId)
      write({ jsonrpc: '2.0', id, result })
    }
    pending.set(request.params.sessionId, respond)
    if (process.env.FAKE_AGY_PROMPT_LOG) appendFileSync(process.env.FAKE_AGY_PROMPT_LOG, `${text}\n---\n`)
    if (process.env.FAKE_AGY_PROMPT_JSON_LOG) appendFileSync(process.env.FAKE_AGY_PROMPT_JSON_LOG, `${JSON.stringify(blocks)}\n`)
    if (text.includes('tools')) {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking files first.' } })
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        kind: 'execute',
        name: 'run_command',
        title: 'ls -la',
        status: 'in_progress',
      })
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        kind: 'execute',
        name: 'run_command',
        title: 'ls -la',
        status: 'completed',
        rawOutput: { exit_code: 0 },
      })
      update({
        sessionUpdate: 'plan',
        entries: [{ content: 'Inspect workspace', priority: 'high', status: 'completed' }],
      })
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tools done' } })
      return respond({ stopReason: 'end_turn' })
    }
    if (text.includes('permission')) {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering the requested action.' } })
      permissionResponse = outcome => {
        if (outcome?.outcome !== 'selected') return respond({ stopReason: 'cancelled' })
        const denied = outcome.optionId === 'deny'
        if (!denied || !text.includes('no reply')) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: denied ? 'skipped denied action' : 'allowed' } })
        }
        respond({ stopReason: 'end_turn' })
      }
      write({ jsonrpc: '2.0', id: 'permission-1', method: 'session/request_permission', params: {
        sessionId,
        toolCall: { toolCallId: 'tool-1', title: 'Run fake tool', status: 'pending', kind: 'execute' },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
      } })
      return
    }
    if (images.length) {
      const summary = images.map(block => `${block.mimeType}:${block.data}`).join(',')
      const responseText = text ? `images:${summary}|${text}` : `images:${summary}`
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: responseText } })
      return respond({ stopReason: 'end_turn' })
    }
    if (text.includes('remember')) remembered.set('token', 'NATIVE_OCEAN_42')
    const responseText = text.includes('what token') ? remembered.get('token') : text.includes('second') ? 'second response' : 'first response'
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: responseText } })
    return respond({ stopReason: 'end_turn' })
  }
  if (request.method === 'authenticate') {
    return write({ jsonrpc: '2.0', id, error: { code: -1, message: 'Authentication must not be called' } })
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } })
})
