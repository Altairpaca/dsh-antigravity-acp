import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

if (!process.argv[2] || !process.env.DSH_INSTALL_DIR) {
  throw new Error('Usage: DSH_INSTALL_DIR=<CLI package directory> node compat/test-native-chat.mjs <staged ui-chat directory>')
}
const staged = resolve(process.argv[2])
const sourceRoot = pathToFileURL(join(staged, 'src', 'client') + '/').href
const req = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const ts = createRequire(import.meta.url)('typescript')
const dshRuntime = new Map(['@deepseek-ai/dsh-brand','@deepseek-ai/dsh-util-values'].map(spec => [spec, pathToFileURL(req.resolve(spec)).href]))
registerHooks({ resolve(spec, context, next) {
  return next(dshRuntime.get(spec) ?? spec, context)
}, load(url, context, next) {
  if (!url.endsWith('.ts') || !url.startsWith(sourceRoot)) return next(url, context)
  const { source } = next(url, { ...context, format: 'module' })
  return { format: 'module', source: ts.transpileModule(String(source), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText }
} })
const { ProcessState } = await import(new URL('conversation-nodes/process-groups.ts', sourceRoot).href)
const { assistantPartIdentity, readAssistantFragment } = await import(new URL('contract/assistant-fragments.ts', sourceRoot).href)
const { assistantDefinition } = await import(new URL('conversation-nodes/assistant.ts', sourceRoot).href)
const { observedToolBlock } = await import(new URL('chat/observed-tool.ts', sourceRoot).href)
const { processActivity } = await import(new URL('conversation-nodes/process-activity.ts', sourceRoot).href)
const turn = { turn: 1, status: 'open', data: { get: () => undefined } }
const step = { step: 1, status: 'open', data: { get: () => undefined } }
const location = { kind: 'step', turn, step }
const reasoning = text => ({ kind: 'reasoning', text })
const response = text => ({ kind: 'text', text })
const assistant = (blocks, source = 'dense') => ({ key:'a', id:'1:1', kind:'assistant-step', target:'chat', anchorSeq:3,
  location, visibility:'visible', assistantBlockIndices: source, data:{status:'running',turn:1,step:1,time:1,blocks} })
const tool = (key, index, extra = {}) => ({ key, kind:'acp', target:'chat', visibility:'visible',
  beforeAssistantBlock:index, location, ...extra })
const user = (key, groupTree) => ({ key, kind:'user', groupTree, target:'chat', visibility:'visible', location })

function harness() {
  const state = new ProcessState()
  let nodes = new Map(), groups = new Map(), entries = []
  function apply(batch, kind = 'replace') {
    const old = nodes
    nodes = new Map(batch.map(node => [node.key, node]))
    const order = [...nodes.keys()]
    const timeline = { turns: new Map([[1, turn]]) }
    state.accept({ kind, order, readNode: key => nodes.get(key), readTurn: () => order,
      readPosition(key) { const i = order.indexOf(key); return { turn:1, previous:order[i-1], next:order[i+1] } },
      timeline, ...(kind === 'apply' ? { changes: batch.filter(n => old.get(n.key) !== n).map(current => ({ current, previous: old.get(current.key) })),
        changedTurns:[], changedTurnOrders: order.join() === [...old.keys()].join() ? [] : [1] } : {}) })
    const update = state.output()
    if (update?.entries !== undefined) entries = update.entries
    if (update?.groups.kind === 'replace') groups = new Map(update.groups.snapshots.map(g => [g.key,g]))
    else if (update?.groups.kind === 'apply') {
      for (const key of update.groups.removes) groups.delete(key)
      for (const group of update.groups.upserts) groups.set(group.key, group)
    }
    return entries.flatMap(entry => entry.kind === 'node' ? [entry] : groups.get(entry.key).members)
  }
  return { apply }
}

function labels(refs) {
  return refs.map(ref => {
    const part = readAssistantFragment(ref.groupPart)
    return part === undefined ? [ref.key, ref.groupPart] : [ref.key, part.role, part.start, part.end]
  })
}

test('two consecutive thoughts coalesce between same-index overlapping tools without moving user rows', () => {
  const first = assistant([reasoning('a'),reasoning('b'),reasoning('c'),reasoning('d'),response('answer')])
  const second = harness().apply([user('user','input'),tool('t1',2),tool('t2',2), tool('t3',4),first])
  assert.deepEqual(labels(second), [['user',undefined],['a','reasoning',0,2],['t1',undefined],['t2',undefined], ['a','reasoning',2,4],['t3',undefined],['a','response',4,null]])
  assert.equal(readAssistantFragment(second.at(-1).groupPart).finalReply,true)
})

test('late assistant chunks preserve the fragment identity when a later Tool cuts it', () => {
  const h = harness(), t = tool('t1',1), u = user('u','input')
  const refsBefore = h.apply([u,assistant([reasoning('a'),reasoning('b')]),t])
  const tailBefore = refsBefore.at(-1)
  assert.deepEqual(labels(refsBefore),[['u',undefined],['a','reasoning',0,1],['t1',undefined],['a','reasoning',1,null]])
  const refsAfter = h.apply([u,assistant([reasoning('a'),reasoning('b'),reasoning('c')]),t, tool('t2',3)],'apply')
  assert.deepEqual(labels(refsAfter),[['u',undefined],['a','reasoning',0,1],['t1',undefined],['a','reasoning',1,3],['t2',undefined]])
  assert.equal(assistantPartIdentity(tailBefore.groupPart), assistantPartIdentity(refsAfter.at(-2).groupPart))
})

test('out-of-horizon hints await the native stream prefix, without moving the same Tool row twice', () => {
  const h = harness(), t = tool('t',2)
  assert.deepEqual(labels(h.apply([t,assistant([reasoning('a')])])),[['t',undefined],['a','reasoning']])
  assert.deepEqual(labels(h.apply([t,assistant([reasoning('a'),reasoning('b')])],'apply')),[['a','reasoning',0,2],['t',undefined]])
})

test('sparse indices survive and response stays outside reasoning, with one final reply', () => {
  const refs = harness().apply([assistant([reasoning('a'),response('prose'),reasoning('b'),response('answer')],[0,2,3,5]),tool('t1',4)])
  assert.deepEqual(labels(refs),[['a','reasoning',0,1],['a','response',1,2],['a','reasoning',2,3],['t1',undefined],['a','response',3,null]])
  assert.deepEqual(refs.filter(ref=>readAssistantFragment(ref.groupPart)?.finalReply).map(r=>readAssistantFragment(r.groupPart).start),[3])
})

test('cross-Step and interleaved steering fallback exactly as ordinary order', () => {
  const a = assistant([reasoning('a'),reasoning('b'),response('answer')])
  const matching = tool('acp',1)
  const anotherStep = tool('older',1,{location:{...location,step:{step:0}}})
  const steering = user('steering','input')
  assert.deepEqual(labels(harness().apply([matching,steering,anotherStep,a])),
    [['acp',undefined],['steering',undefined],['older',undefined],['a','reasoning'],['a','response']])
  assert.deepEqual(labels(harness().apply([a,{...matching,beforeAssistantBlock:undefined}])),
    [['a','reasoning'],['a','response'],['acp',undefined]])
})

function nativeAssistant(stream, content, interrupted = false) {
  const startEvent = { type:'step/start', seq:2,time:2,data:{turn:1,step:1} }
  const event = { type:'assistant/message', seq:9,time:9,data:{turn:1,step:1,message:{ content },stream, ...(interrupted ? { interrupted:true } : {})} }
  const start = { event:startEvent, role:'start', location }
  const context = { key:'a',kind:'assistant-step',id:'1:1',start,matches:[],current:new Map() }
  const initial = assistantDefinition.start(context,start)
  const match = { event, role:'update', location }
  const loaded = { ...context, state:assistantDefinition.update({...context,state:initial},match), matches:[start,match] }
  const canonical = assistantDefinition.buildLocationData(loaded,'step').value
  const resolved = { ...location, step:{ ...step,data:{ get:()=>canonical } } }
  return { canonical,node:assistantDefinition.buildViewNode({...loaded,start:{ ...start, location:resolved }}) }
}
const pack = (index,text) => ({ type:'reasoning-chunks',index,time0:1,dt:[0],texts:[text] })

test('native canonical data remains unchanged; interrupted logs recover sparse indexes only when independently verified', () => {
  const canonical = [{type:'reasoning',text:'first'},{type:'reasoning',text:'last'}]
  const good = nativeAssistant([pack(0,'first'), pack(3,'last')],canonical,true)
  assert.deepEqual(good.node.assistantBlockIndices,[0,3])
  assert.equal(good.node.data,good.canonical)
  assert.equal(Object.hasOwn(good.canonical,'assistantBlockIndices'),false)
  const bad = nativeAssistant([pack(0,'first'), pack(3,'mismatch')],canonical,true)
  assert.equal(Object.hasOwn(bad.node,'assistantBlockIndices'),false)
  const settled = nativeAssistant([pack(0,'first'),pack(1,'last')],canonical)
  assert.equal(settled.node.assistantBlockIndices,'dense')
})

test('native presentation preserves observed shell output, exit state and stable tool identity', () => {
  const receipt = { toolName: 'bash', args: { command: 'pwd', description: 'Check directory' } }
  const node = tool('plugin-owned-receipt', 1, { anchorSeq: 3 })
  const running = observedToolBlock({ ...receipt, state: 'in_progress' }, node)
  assert.equal(running.phase, 'start')
  assert.equal(running.args.text('command'), 'pwd')
  const done = observedToolBlock({ ...receipt, state: 'completed', output: '/tmp', exitCode: 7 }, node)
  assert.equal(done.callId, running.callId)
  assert.equal(done.content[0].text, '/tmp\n[exit code: 7]')
  const unknown = observedToolBlock({ ...receipt, state: 'completed', output: '/tmp' }, node)
  assert.equal(unknown, undefined, 'unknown exits are not forwarded to the rc.5 failed-state parser')
  const cancelled = observedToolBlock({ ...receipt, state: 'cancelled' }, node)
  assert.equal(cancelled.error.code, 'interrupted')
  assert.equal(observedToolBlock({ ...receipt, state: 'completed' }, { ...node, location: { kind: 'session' } }), undefined)
})

test('native process summary reflects ACP tool work, not merely reasoning', () => {
  const call = { name: 'bash', title: 'Check directory', status: 'running', time: 1 }
  const node = tool('a', 1, { observedToolActivity: call })
  const active = processActivity([node])
  assert.deepEqual(active.counts, [{ kind: 'commands', count: 1 }])
  assert.equal(active.running, 'commands')
  assert.equal(active.runningDetail, call.title)
  const done = processActivity([{ ...node, observedToolActivity: { ...call, status: 'settled' } }])
  assert.deepEqual(done.counts, active.counts)
  assert.equal(done.running, undefined)
})
