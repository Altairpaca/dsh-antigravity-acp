#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { runInNewContext } from 'node:vm'
import { buildClient, chatId, chatVersion, expectedExternals } from './build-config.mjs'

const usage = `Usage: node compat/build-native-chat.mjs [options]
  --install-dir <dir>   Installed @deepseek-ai/dsh package (default DSH_INSTALL_DIR)
  --output <dir>        New output package directory in the project or /tmp (default a new temp dir)
  --tool-dir <dir>      Alternate resolver anchor for Rolldown and Lightning CSS
  --patch <file>        Chat patch (default compat/native-chat.patch)
  --no-patch            Build the pristine package for an independent smoke test
  --prepatched <dir>    Copy an already patched rc.5 Chat package instead (development only)
  --help                Print this usage`

const { values: opts } = parseArgs({ options: {
  'install-dir': { type: 'string' },
  output: { type: 'string' },
  'tool-dir': { type: 'string' },
  patch: { type: 'string' },
  'no-patch': { type: 'boolean' },
  prepatched: { type: 'string' },
  help: { type: 'boolean' },
} })

const json = async path => JSON.parse(await readFile(path, 'utf8'))
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const inside = (root, path) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function loadTool(name, version, requests) {
  for (const request of requests) {
    let entry
    try { entry = request.resolve(name) } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
      continue
    }
    for (let dir = dirname(entry); dir !== dirname(dir); dir = dirname(dir)) {
      let manifest
      try { manifest = await json(join(dir, 'package.json')) } catch (error) {
        if (error.code !== 'ENOENT') throw error
        continue
      }
      if (manifest.name !== name) continue
      if (manifest.version !== version) throw new Error(`Expected ${name}@${version}, got ${manifest.version}`)
      return request(entry)
    }
    throw new Error(`Cannot locate tool manifest for ${entry}`)
  }
  throw new Error(`Cannot resolve ${name}; point --tool-dir at a prepared local tool environment`)
}

// Capture the browser factory without attaching to a live Web process, then
// materialize its static module requests and style installation with test doubles.
function inspectFactory(source) {
  const registrations = []
  const styles = []
  const assets = new Set()
  const requested = new Set()
  const marker = () => {
    const value = () => value
    return new Proxy(value, { get: (target, property) => {
      if (property === 'memo' || property === 'forwardRef') return component => component
      if (property === 'createStore') return () => value
      return Reflect.get(target, property) ?? value
    } })
  }
  const modules = new Map([...expectedExternals].map(name => [name, marker()]))
  const fakeRequire = name => {
    if (!modules.has(name)) throw new Error(`Unrecognized factory request ${name}`)
    requested.add(name)
    return modules.get(name)
  }
  fakeRequire.asset = url => { assets.add(url); return `./${url}` }
  const document = {
    createElement(tag) { if (tag !== 'style') throw new Error(`Unexpected element ${tag}`); return { dataset: {} } },
    querySelector() { return null },
    head: { appendChild: style => styles.push(style) },
  }
  runInNewContext(source, {
    document,
    window: { __ModuleLoader__: { load: registration => registrations.push(registration) } },
  }, { timeout: 5000 })
  if (registrations.length !== 1 || registrations[0].id !== chatId || typeof registrations[0].factory !== 'function') {
    throw new Error('Chat client registered the wrong factory')
  }
  const exported = registrations[0].factory(fakeRequire)
  if (styles.some(style => style.dataset.plugin !== chatId || !style.dataset.pluginCss || !style.textContent)) {
    throw new Error('Chat client failed to publish a reloadable stylesheet')
  }
  return {
    exports: Object.keys(exported).sort(),
    inject: [...exported.inject],
    styles: styles.map(style => style.dataset.pluginCss),
    assets: [...assets].sort(),
    requires: [...requested].sort(),
  }
}

async function main() {
  if (opts.help) { console.log(usage); return }
  const anchor = opts['install-dir'] ?? process.env.DSH_INSTALL_DIR
  if (anchor === undefined) throw new Error('Specify --install-dir or set DSH_INSTALL_DIR')
  if (opts.patch && (opts['no-patch'] || opts.prepatched) || opts['no-patch'] && opts.prepatched) {
    throw new Error('--patch, --no-patch and --prepatched are mutually exclusive')
  }
  const installManifest = join(await realpath(anchor), 'package.json')
  const installedCli = await json(installManifest)
  if (installedCli.name !== '@deepseek-ai/dsh' || installedCli.version !== chatVersion) {
    throw new Error(`Expected @deepseek-ai/dsh@${chatVersion}, got ${installedCli.name}@${installedCli.version}`)
  }
  const cliRequire = createRequire(installManifest)
  const shippedApp = createRequire(cliRequire.resolve('@deepseek-ai/dsh-web-app/package.json'))
  const shippedManifest = shippedApp.resolve(`${chatId}/package.json`)
  const pristine = dirname(shippedManifest)
  const source = opts.prepatched ? await realpath(opts.prepatched) : pristine
  for (const root of new Set([pristine, source])) {
    const manifest = await json(join(root, 'package.json'))
    if (manifest.name !== chatId || manifest.version !== chatVersion || manifest.exports?.['./client']?.default !== './lib/client.js') {
      throw new Error(`Unsupported Chat package at ${root}`)
    }
  }
  const ownRequire = createRequire(import.meta.url)
  const toolRequests = opts['tool-dir']
    ? [createRequire(join(await realpath(opts['tool-dir']), 'package.json')), ownRequire]
    : [ownRequire]
  const rolldown = (await loadTool('rolldown', '1.0.0-rc.17', toolRequests)).rolldown
  const transformCss = (await loadTool('lightningcss', '1.32.0', toolRequests)).transform
  const project = await realpath(join(import.meta.dirname, '..'))
  const temp = await realpath('/tmp')
  let destination
  if (opts.output === undefined) destination = join(await mkdtemp(join(temp, 'agy-native-chat-')), 'ui-chat')
  else {
    const absolute = resolve(opts.output)
    const parent = await realpath(dirname(absolute))
    const allowed = (inside(project, parent) && !inside(join(project, 'node_modules'), parent)) || inside(temp, parent)
    if (!allowed) throw new Error('Output parent must be in the project or system temp directory, not node_modules')
    destination = join(parent, relative(dirname(absolute), absolute))
  }
  // mkdir without recursive intentionally refuses to overwrite an existing package.
  await mkdir(destination)
  // Copy a full package for Cordis binding, including unmodified host, locale and asset files.
  for (const name of await readdir(source)) {
    if (name === '.git' || name === 'node_modules') continue
    await cp(join(source, name), join(destination, name), {
      recursive: true, dereference: true, force: false, errorOnExist: true,
    })
  }
  if (!opts['no-patch'] && !opts.prepatched) {
    const patch = await realpath(opts.patch ?? join(import.meta.dirname, 'native-chat.patch'))
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
    const gitOptions = { cwd: destination, encoding: 'utf8', env: {
      ...env, GIT_OPTIONAL_LOCKS: '0', GIT_CEILING_DIRECTORIES: dirname(destination),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    } }
    const apply = (...args) => {
      const result = spawnSync('git', ['apply', ...args, '--', patch], gitOptions)
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(`Chat patch did not apply: ${result.stderr.trim()}`)
      return result.stdout
    }
    const paths = apply('--numstat', '-z').split('\0').filter(Boolean)
    if (paths.length === 0 || paths.some(info => !/^\d+\t\d+\tsrc\/client\/[\w./-]+\.(?:tsx?|css)$/u.test(info))) {
      throw new Error('The Chat patch may change only text sources under src/client')
    }
    apply('--check', '--whitespace=error')
    apply('--whitespace=error')
  }
  const pristineRequire = createRequire(shippedManifest)
  const resolveInstalled = (specifier, importer) => {
    const path = importer && isAbsolute(importer) && !inside(destination, importer)
      ? createRequire(importer).resolve(specifier)
      : pristineRequire.resolve(specifier)
    return path
  }
  const result = await buildClient({ rolldown, transformCss, sourceDir: destination, outputDir: join(destination, 'lib'), resolveInstalled })
  const originalClient = join(pristine, 'lib/client.js')
  const builtClient = join(destination, 'lib/client.js')
  const original = inspectFactory(await readFile(originalClient, 'utf8'))
  const actual = inspectFactory(await readFile(builtClient, 'utf8'))
  if (JSON.stringify(original) !== JSON.stringify(actual)) {
    throw new Error(`rc.5 factory compatibility differs:\noriginal ${JSON.stringify(original)}\nactual   ${JSON.stringify(actual)}`)
  }
  const map = await json(join(destination, 'lib/client.js.map'))
  if (map.version !== 3 || !map.sources.some(path => path.endsWith('/src/client/index.ts') || path.endsWith('/src/client/apply.ts'))
      || !map.sourcesContent?.some(text => typeof text === 'string' && text.length > 0)) {
    throw new Error('Expected a Chat TS source map with original source content')
  }
  for (const file of ['package.json', 'lib/index.js', ...actual.assets.map(url => 'lib/assets/' + decodeURIComponent(url.split('/').at(-1)))]) {
    if (await hash(join(destination, file)) !== await hash(join(pristine, file))) {
      throw new Error(`The rebuild changed a shipped non-client file: ${file}`)
    }
  }
  process.stdout.write(`${JSON.stringify({ package: destination, client: builtClient, sha256: await hash(builtClient),
    bytes: (await stat(builtClient)).size, ...result, compatibility: 'factory smoke passed' }, null, 2)}\n`)
}

try { await main() } catch (error) { console.error(error); process.exitCode = 1 }
