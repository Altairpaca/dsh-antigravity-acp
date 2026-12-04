import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { request } from 'node:http'
import test from 'node:test'
import { openSubagentBridge } from '../src/host/subagent-bridge.js'

const route = { provider: 'native-provider', model: 'native-model' }

function fixture(overrides = {}) {
  const events = new EventEmitter()
  const live = new Map()
  const calls = { routes: [], starts: [], messages: [], results: [] }
  const agent = {
    id: randomUUID(),
    ctx: {
      on(event, callback) {
        events.on(event, callback)
        return () => events.off(event, callback)
      },
    },
  }
  live.set(agent.id, agent)
  const services = {
    agents: live,
    llm: { async resolveCallConfig(config) { calls.routes.push(config) } },
    sessionPersistence: {},
    sessionQuery: {},
    subagents: {
      getProvider: name => name === 'spawn' ? { prepareContinuable() {} } : undefined,
      rootOf: () => agent,
      resolveMaxDepth: () => 4,
      async startActivation(spec) {
        calls.starts.push(spec)
        const outcome = Promise.withResolvers()
        calls.results.push(outcome)
        return { childId: spec.childId, name: spec.name ?? 'agent-1', messageId: 'start-receipt', result: outcome.promise }
      },
      async sendMessage(sender, id, blocks, { signal }) {
        calls.messages.push({ sender, id, blocks, signal })
        events.emit('subagent/start', eventFor(id, 'follow-up'))
        return 'follow-up-receipt'
      },
      ...overrides,
    },
  }
  const ctx = { get: name => services[name] }
  const open = (selection = route) => openSubagentBridge({ ctx, agent, route: selection, agentPreset: 'research' })
  const eventFor = (id, runId) => ({ id, runId, parentSessionId: agent.id, local: true, provider: 'spawn' })
  return { agent, calls, ctx, events, live, services, open, eventFor }
}

function mcp(bridge) {
  const { url, headers } = bridge.mcpServer
  const credential = Object.fromEntries(headers.map(({ name, value }) => [name, value]))
  let sequence = 0
  function post(data, { headers = {}, authorized = true, path = url } = {}) {
    return fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(authorized ? credential : {}),
        ...headers,
      },
      body: JSON.stringify(data),
    })
  }
  async function rpc(method, params) {
    const id = ++sequence
    const response = await post({ jsonrpc: '2.0', id, method, params })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.id, id)
    assert.equal(payload.jsonrpc, '2.0')
    assert(!payload.error, JSON.stringify(payload.error))
    return payload.result
  }
  async function tool(name, args) {
    const { isError, content } = await rpc('tools/call', { name, arguments: args })
    return { ...JSON.parse(content[0].text), isError: !!isError }
  }
  return { credential, post, rpc, tool }
}

const task = { description: 'Native test child', prompt: 'Analyze this workspace', name: 'reviewer' }

test('uses authenticated, local, stateless HTTP MCP for the agy handshake', async t => {
  const bridge = await fixture().open()
  t.after(() => bridge.close())
  assert.equal(bridge.mcpServer.type, 'http')
  const url = new URL(bridge.mcpServer.url)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.search, '')
  const client = mcp(bridge)
  const ping = { jsonrpc: '2.0', id: 0, method: 'ping' }
  assert.equal((await client.post(ping, { authorized: false })).status, 401)
  assert.equal((await client.post(ping, { headers: { Authorization: 'Bearer fake' } })).status, 401)
  assert.equal((await client.post(ping, { headers: { Origin: 'https://example.test' } })).status, 403)
  const badHost = request(url, { method: 'POST', headers: { ...client.credential, Host: 'example.test' } })
  const hostResponse = once(badHost, 'response')
  badHost.end()
  const [blocked] = await hostResponse
  blocked.resume()
  assert.equal(blocked.statusCode, 403)
  assert.equal((await fetch(url, { headers: client.credential })).status, 405)
  assert.equal((await client.post('x'.repeat(70_000))).status, 413)
  assert.deepEqual(await client.rpc('server/discover'), {})
  const initialized = await client.rpc('initialize', { protocolVersion: '2025-03-26' })
  assert.equal(initialized.protocolVersion, '2025-03-26')
  assert.deepEqual(initialized.capabilities, { tools: {} })
  assert.equal((await client.post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  assert.deepEqual(await client.rpc('ping'), {})
  const { tools } = await client.rpc('tools/list')
  assert.deepEqual(tools.map(tool => tool.name), ['start_subagent', 'send_subagent_message', 'subagent_status'])
  assert(tools.every(tool => tool.inputSchema.additionalProperties === false))
  // agy's Go JSON Schema validator accepts RE2 patterns, which do not support lookaround.
  assert.equal(tools[0].inputSchema.properties.name.pattern, '^[a-z][a-z0-9-]{0,31}$')
  assert.match((await client.tool('start_subagent', task)).error, /live Antigravity prompt/)
})

test('starts under the actual DSH root and follows up under the same parent', async t => {
  const state = fixture()
  const bridge = await state.open()
  t.after(() => bridge.close())
  const client = mcp(bridge)
  const end = bridge.beginPrompt()
  t.after(end)
  assert.throws(() => bridge.beginPrompt(), /already active/)
  assert.equal((await client.tool('start_subagent', { ...task, cwd: '../' })).isError, true)
  assert.equal((await client.tool('start_subagent', { ...task, provider: 'other' })).isError, true)
  assert.equal((await client.tool('start_subagent', { ...task, prompt: ' ' })).isError, true)
  assert.equal((await client.tool('start_subagent', { ...task, name: 'lead' })).isError, true)
  const started = await client.tool('start_subagent', task)
  assert.equal(started.isError, false)
  assert.equal(started.status, 'running')
  assert.equal(started.name, 'reviewer')
  assert.equal(started.messageId, 'start-receipt')
  assert.equal(bridge.ownsChild(started.childId), true)
  assert.deepEqual(state.calls.routes, [route])
  const { signal, ...startSpec } = state.calls.starts[0]
  assert.equal(signal.aborted, false)
  assert.deepEqual(startSpec, {
    childId: started.childId,
    provider: 'spawn',
    parent: state.agent,
    label: task.description,
    name: task.name,
    prompt: [{ type: 'text', text: task.prompt }],
    agentOptions: route,
    agentPreset: 'research',
    maxDepth: 1,
    delivery: 'caller',
  })
  const follow = { childId: started.childId, message: 'Review the follow-up' }
  assert.match((await client.tool('send_subagent_message', follow)).error, /still working/)
  assert.match((await client.tool('subagent_status', { childId: randomUUID() })).error, /does not own/)
  state.calls.results[0].resolve({ stopReason: 'completed', output: [
    { type: 'thinking', text: 'secret reasoning' },
    { type: 'text', text: 'a'.repeat(20_000) },
  ] })
  const finished = await client.tool('subagent_status', { childId: started.childId, waitMs: 100 })
  assert.equal(finished.status, 'settled')
  assert.equal(finished.stopReason, 'completed')
  assert.equal(finished.text, 'a'.repeat(12 * 1024))
  assert.equal(finished.truncated, true)
  const delivered = await client.tool('send_subagent_message', follow)
  assert.equal(delivered.status, 'running')
  assert.equal(delivered.messageId, 'follow-up-receipt')
  const { signal: followSignal, ...message } = state.calls.messages[0]
  assert.equal(followSignal.aborted, false)
  assert.deepEqual(message, {
    sender: state.agent,
    id: started.childId,
    blocks: [{ type: 'text', text: 'Review the follow-up' }],
  })
  const event = state.eventFor(started.childId, 'follow-up')
  state.events.emit('subagent/end', { ...event, runId: 'wrong-run', stopReason: 'completed' })
  state.events.emit('subagent/end', { ...event, parentSessionId: randomUUID(), stopReason: 'completed' })
  assert.equal((await client.tool('subagent_status', { childId: started.childId })).status, 'running')
  state.events.emit('subagent/end', { ...event, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Follow-up done' }] })
  const final = await client.tool('subagent_status', { childId: started.childId })
  assert.equal(final.status, 'settled')
  assert.equal(final.text, 'Follow-up done')
})

test('isolates credentials and owned children, and checks the exact live owner', async t => {
  const state = fixture()
  const first = await state.open()
  t.after(() => first.close())
  const second = await state.open()
  t.after(() => second.close())
  const firstClient = mcp(first)
  const secondClient = mcp(second)
  t.after(first.beginPrompt())
  t.after(second.beginPrompt())
  const { childId } = await firstClient.tool('start_subagent', task)
  assert.match((await secondClient.tool('send_subagent_message', { childId, message: 'foreign child' })).error, /does not own/)
  assert.equal((await secondClient.post({ jsonrpc: '2.0', id: 0, method: 'ping' }, { headers: firstClient.credential })).status, 401)
  state.live.set(state.agent.id, { ...state.agent })
  assert.match((await firstClient.tool('subagent_status', { childId })).error, /exact live DSH root/)
  await first.close()
  assert.equal(state.events.listenerCount('subagent/end'), 1)
  await second.close()
  assert.equal(state.events.listenerCount('subagent/end'), 0)
})

test('rejects recursive routes, missing local providers, and disabled delegation', async t => {
  const state = fixture({ resolveMaxDepth: () => 0 })
  for (const invalid of [{}, { provider: 'antigravity-native', model: 'model' }, { provider: 'official-agy', model: 'model' }]) {
    await assert.rejects(state.open(invalid), /explicit non-Antigravity/)
  }
  await assert.rejects(fixture({ getProvider: () => ({ start() {} }) }).open(), /Native DSH subagents/)
  await assert.rejects(fixture({ rootOf: () => ({}) }).open(), /exact live DSH root/)
  const bridge = await state.open()
  t.after(() => bridge.close())
  t.after(bridge.beginPrompt())
  assert.match((await mcp(bridge).tool('start_subagent', task)).error, /disabled by the Host/)
  assert.equal(state.calls.starts.length, 0)
})

test('cancels pending admission with the agy prompt and allows the next prompt', async t => {
  const state = fixture()
  const entered = new EventEmitter()
  state.services.llm.resolveCallConfig = (_config, signal) => {
    entered.emit('started')
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  const bridge = await state.open()
  t.after(() => bridge.close())
  const client = mcp(bridge)
  const controller = new AbortController()
  const end = bridge.beginPrompt(controller.signal)
  t.after(end)
  const admission = once(entered, 'started')
  const reply = client.tool('start_subagent', task)
  await admission
  controller.abort()
  assert.match((await reply).error, /cancelled/)
  assert.equal(state.calls.starts.length, 0)
  end()

  state.services.llm.resolveCallConfig = async () => {}
  const secondEnd = bridge.beginPrompt()
  const { childId } = await client.tool('start_subagent', task)
  secondEnd()
  state.calls.results[0].resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Finished after prompt' }] })
  t.after(bridge.beginPrompt())
  assert.equal((await client.tool('subagent_status', { childId, waitMs: 100 })).text, 'Finished after prompt')
})
