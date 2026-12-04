import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

function find(node, predicate) {
  if (node === null || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const match = find(child, predicate)
    if (match) return match
  }
  return undefined
}

async function loadClient() {
  let definition
  const source = await readFile(new URL('../src/client/index.js', import.meta.url), 'utf8')
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: value => { definition = value } } },
  })
  const hooks = []
  let hookIndex = 0
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
    }),
    useState: initial => {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], value => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }]
    },
    useRef: initial => ({ current: initial }),
    useEffect: () => {},
  }
  const ReactDOM = { createPortal: (node, container) => ({ node, container }) }
  const entry = definition.factory(name => {
    if (name === 'react-dom') return ReactDOM
    if (name !== 'react') throw new Error(`Unexpected module request: ${name}`)
    return React
  })
  return {
    definition,
    plugin: { ...entry, apply: ctx => entry.apply({ inject: () => {}, ...ctx }) },
    beginRender: () => { hookIndex = 0 },
  }
}

const acceptedValue = {
  generateTitle: true,
  showToolUpdates: true,
  binaryPath: 'agy',
  discoveryWorkspace: '/tmp/discovery',
  sandbox: true,
  allowNonLocalhost: false,
  requestTimeoutMs: 30000,
  stopGraceMs: 5000,
  contextWindow: 110000,
  maxPromptBytes: 180000,
}

function mountEditor(registration, ReactHooks, value = acceptedValue, writable = true) {
  let snapshot = { status: 'ready', value, writable, revision: 7 }
  return (update = {}) => {
    snapshot = { ...snapshot, ...update }
    const section = registration.component({
      ...registration.inject(),
      useSettings: selector => selector(snapshot),
    })
    const editor = find(section, node => node.type?.name === 'Editor')
    assert(editor, 'Settings section must render its editor')
    assert.equal(editor.props.key, undefined, 'Revision changes must not remount the draft editor')
    ReactHooks.beginRender()
    return editor.type(editor.props)
  }
}

test('client registers an independent localized settings section and disposes it', async () => {
  const { definition, plugin } = await loadClient()
  assert.equal(definition.id, 'dsh-antigravity-native')
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'configForms'])
  let registration
  let registered = false
  let registrationDisposer
  const form = { mutate: async () => true }
  const effects = []
  const ctx = {
    locale: {
      register: () => () => {},
      bind: () => key => key === 'nav' ? 'Antigravity' : key,
    },
    configForms: {
      get: id => { assert.equal(id, 'antigravity-native'); return form },
      whileServed: (namespaces, register) => {
        assert.deepEqual([...namespaces], ['antigravity-native'])
        registrationDisposer = register()
        return () => registrationDisposer()
      },
    },
    slots: {
      inject: (_name, register) => register(),
      register: (options, component) => {
        registration = { ...options, component }
        registered = true
        return () => { registered = false }
      },
    },
    effect: effect => { effects.push(effect()) },
  }
  plugin.apply(ctx)
  assert.equal(registration.name, 'settings.section')
  assert.equal(registration.id, 'antigravity-native')
  assert.equal(registration.label(), 'Antigravity')
  assert.equal(registration.inject().hooks.settings, form)
  assert.equal(registered, true)
  for (const dispose of effects.reverse()) dispose()
  assert.equal(registered, false)
})

test('settings editor disables only discovery editing when titles are off', async () => {
  const { plugin, beginRender } = await loadClient()
  let registration
  const form = { mutate: async () => true }
  plugin.apply({
    locale: { register: () => () => {}, bind: () => key => key },
    configForms: { get: () => form, whileServed: (_namespaces, register) => register() },
    slots: {
      inject: (_name, register) => register(),
      register: (options, component) => { registration = { ...options, component }; return () => {} },
    },
    effect: effect => effect(),
  })
  const render = mountEditor(registration, { beginRender })
  let tree = render()
  let discovery = find(tree, node => node.props?.id === 'antigravity-discoveryWorkspace')
  assert.equal(discovery.props.disabled, false)
  assert.equal(discovery.props.readOnly, false)
  const titleSwitch = find(tree, node => node.props?.id === 'antigravity-generateTitle')
  assert.equal(titleSwitch.props.checked, true)
  const switchControl = find(titleSwitch.type(titleSwitch.props), node => node.props?.role === 'switch')
  switchControl.props.onClick()
  tree = render()
  discovery = find(tree, node => node.props?.id === 'antigravity-discoveryWorkspace')
  assert.equal(discovery.props.disabled, false)
  assert.equal(discovery.props.readOnly, true)
  assert.equal(discovery.props.value, '/tmp/discovery')
  assert.equal(discovery.props.hint, 'discoveryWorkspaceLockedHint')
  const binary = find(tree, node => node.props?.id === 'antigravity-binaryPath')
  assert.equal(binary.props.disabled, false)
  for (const key of ['requestTimeoutMs', 'stopGraceMs', 'contextWindow', 'maxPromptBytes']) {
    assert(find(tree, node => node.props?.id === `antigravity-${key}`), `Missing numeric field ${key}`)
  }
  assert(find(tree, node => node.props?.id === 'antigravity-sandbox'))
  const toolSwitch = find(tree, node => node.props?.id === 'antigravity-showToolUpdates')
  assert(toolSwitch)
  assert.equal(toolSwitch.props.checked, true)
  const remoteSwitch = find(tree, node => node.props?.id === 'antigravity-allowNonLocalhost')
  assert(remoteSwitch)
  assert.equal(remoteSwitch.props.checked, false)
  tree = render({ writable: false })
  discovery = find(tree, node => node.props?.id === 'antigravity-discoveryWorkspace')
  assert.equal(discovery.props.readOnly, true)
  assert.equal(discovery.props.disabled, false)
  const readOnlyBinary = find(tree, node => node.props?.id === 'antigravity-binaryPath')
  assert.equal(readOnlyBinary.props.readOnly, true)
  assert.equal(readOnlyBinary.props.disabled, false)
  const lockedSwitch = find(tree, node => node.props?.id === 'antigravity-sandbox')
  assert.equal(lockedSwitch.props.disabled, true)
})

test('settings save writes changed fields and leaves the discovery path untouched', async () => {
  const { plugin, beginRender } = await loadClient()
  let registration
  const calls = []
  const form = {
    mutate: async (ops, revision) => { calls.push({ ops, revision }); return true },
  }
  plugin.apply({
    locale: { register: () => () => {}, bind: () => key => key },
    configForms: { get: () => form, whileServed: (_namespaces, register) => register() },
    slots: {
      inject: (_name, register) => register(),
      register: (options, component) => { registration = { ...options, component }; return () => {} },
    },
    effect: effect => effect(),
  })
  const render = mountEditor(registration, { beginRender })
  let tree = render()
  const titleSwitch = find(tree, node => node.props?.id === 'antigravity-generateTitle')
  find(titleSwitch.type(titleSwitch.props), node => node.props?.role === 'switch').props.onClick()
  tree = render()
  const submit = find(tree, node => node.type === 'button' && node.props?.type === 'submit')
  assert.equal(submit.props.disabled, false)
  tree.props.onSubmit({ preventDefault: () => {} })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].revision, 7)
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].ops.find(op => op.path[0] === 'generateTitle'))), {
    op: 'set', path: ['generateTitle'], value: false,
  })
  assert.equal(calls[0].ops.some(op => op.path[0] === 'discoveryWorkspace'), false)
  assert.equal(calls[0].ops.length, 1)
})

test('a rejected save keeps drafts and retries with the recovered revision', async () => {
  const { plugin, beginRender } = await loadClient()
  let registration
  let accept = false
  const calls = []
  const form = {
    mutate: async (ops, revision) => { calls.push({ ops, revision }); return accept },
  }
  plugin.apply({
    locale: { register: () => () => {}, bind: () => key => key },
    configForms: { get: () => form, whileServed: (_namespaces, register) => register() },
    slots: {
      inject: (_name, register) => register(),
      register: (options, component) => { registration = { ...options, component }; return () => {} },
    },
    effect: effect => effect(),
  })
  const render = mountEditor(registration, { beginRender })
  let tree = render()
  const titleSwitch = find(tree, node => node.props?.id === 'antigravity-generateTitle')
  find(titleSwitch.type(titleSwitch.props), node => node.props?.role === 'switch').props.onClick()
  tree = render()
  tree.props.onSubmit({ preventDefault: () => {} })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].revision, 7)
  tree = render({ revision: 8, value: { ...acceptedValue, binaryPath: '/usr/local/bin/agy' } })
  assert.equal(find(tree, node => node.props?.role === 'alert')?.children[0], 'saveFailed')
  const retainedTitle = find(tree, node => node.props?.id === 'antigravity-generateTitle')
  assert.equal(retainedTitle.props.checked, false)
  const retainedBinary = find(tree, node => node.props?.id === 'antigravity-binaryPath')
  assert.equal(retainedBinary.props.value, '/usr/local/bin/agy')
  accept = true
  tree.props.onSubmit({ preventDefault: () => {} })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2)
  assert.equal(calls[1].revision, 8)
  assert.equal(calls[1].ops.find(op => op.path[0] === 'generateTitle').value, false)
  assert.equal(calls[1].ops.some(op => op.path[0] === 'binaryPath'), false)
  assert.equal(calls[1].ops.length, 1)
})

test('external updates merge with edits and expose same-field conflicts', async () => {
  const { plugin, beginRender } = await loadClient()
  let registration
  const calls = []
  const form = {
    mutate: async (ops, revision) => { calls.push({ ops, revision }); return true },
  }
  plugin.apply({
    locale: { register: () => () => {}, bind: () => key => key },
    configForms: { get: () => form, whileServed: (_namespaces, register) => register() },
    slots: {
      inject: (_name, register) => register(),
      register: (options, component) => { registration = { ...options, component }; return () => {} },
    },
    effect: effect => effect(),
  })
  const render = mountEditor(registration, { beginRender })
  let tree = render()
  const titleSwitch = find(tree, node => node.props?.id === 'antigravity-generateTitle')
  find(titleSwitch.type(titleSwitch.props), node => node.props?.role === 'switch').props.onClick()
  find(tree, node => node.props?.id === 'antigravity-binaryPath').props.onChange('/custom/agy')
  tree = render({
    revision: 8,
    value: { ...acceptedValue, binaryPath: '/external/agy', requestTimeoutMs: 45000 },
  })
  assert.equal(find(tree, node => node.props?.id === 'antigravity-generateTitle').props.checked, false)
  assert.equal(find(tree, node => node.props?.id === 'antigravity-binaryPath').props.value, '/custom/agy')
  assert.equal(find(tree, node => node.props?.id === 'antigravity-requestTimeoutMs').props.value, '45000')
  assert(find(tree, node => node.children?.includes('externalChange')), 'Same-field external change must be visible')
  tree.props.onSubmit({ preventDefault: () => {} })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].revision, 8)
  assert.equal(calls[0].ops.length, 2)
  assert.equal(calls[0].ops.find(op => op.path[0] === 'binaryPath').value, '/custom/agy')
  assert.equal(calls[0].ops.some(op => op.path[0] === 'requestTimeoutMs'), false)
})

test('enabling title generation requires confirmation before staging a save', async () => {
  const { plugin, beginRender } = await loadClient()
  let registration
  const calls = []
  const form = {
    mutate: async (ops, revision) => { calls.push({ ops, revision }); return true },
  }
  plugin.apply({
    locale: { register: () => () => {}, bind: () => key => key },
    configForms: { get: () => form, whileServed: (_namespaces, register) => register() },
    slots: {
      inject: (_name, register) => register(),
      register: (options, component) => { registration = { ...options, component }; return () => {} },
    },
    effect: effect => effect(),
  })
  const render = mountEditor(registration, { beginRender }, { ...acceptedValue, generateTitle: false })
  let tree = render()
  let titleSwitch = find(tree, node => node.props?.id === 'antigravity-generateTitle')
  assert.equal(titleSwitch.props.checked, false)
  find(titleSwitch.type(titleSwitch.props), node => node.props?.role === 'switch').props.onClick()
  tree = render()
  titleSwitch = find(tree, node => node.props?.id === 'antigravity-generateTitle')
  assert.equal(titleSwitch.props.checked, false)
  let dialog = find(tree, node => node.type?.name === 'TitleRiskDialog')
  assert(dialog, 'Opening title generation must present its risk dialog')
  dialog.props.onCancel()
  tree = render()
  assert.equal(find(tree, node => node.props?.id === 'antigravity-generateTitle').props.checked, false)
  assert.equal(find(tree, node => node.type?.name === 'TitleRiskDialog'), undefined)
  titleSwitch = find(tree, node => node.props?.id === 'antigravity-generateTitle')
  find(titleSwitch.type(titleSwitch.props), node => node.props?.role === 'switch').props.onClick()
  tree = render()
  dialog = find(tree, node => node.type?.name === 'TitleRiskDialog')
  dialog.props.onConfirm()
  tree = render()
  assert.equal(find(tree, node => node.props?.id === 'antigravity-generateTitle').props.checked, true)
  assert.equal(calls.length, 0, 'Confirmation alone must not write configuration')
  tree.props.onSubmit({ preventDefault: () => {} })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.deepEqual([...calls[0].ops.map(op => op.path[0])], ['generateTitle'])
  assert.equal(calls[0].ops[0].value, true)
})
