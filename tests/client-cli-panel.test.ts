import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test, type TestContext } from 'node:test'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * The Antigravity CLI card, exercised against the REAL built client bundle.
 *
 * The card owns two behaviours that cannot be checked from copied markup:
 * it must issue the exact Host routes (`cli-status`, `cli-install`,
 * `cli-login-*`) with the exact bodies, and it must stop polling the moment the
 * install/login is over or the card is unmounted. Both are pinned here with a
 * fake Host.
 */

const require = createRequire(import.meta.url)
const bundle = readFileSync(process.env.AGY_CLIENT_TEST_BUNDLE ?? new URL('../lib/client.js', import.meta.url), 'utf8')
const texts = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8')).ui as Record<string, string>

function translate(key: string, values?: Record<string, unknown>): string {
  return (texts[key] ?? key).replace(/\{(\w+)\}/g, (_match, token: string) => String(values?.[token] ?? `{${token}}`))
}

const SIGN_IN_URL = 'https://accounts.example.test/o/oauth2/auth?client_id=agy&state=xyz'

interface CliStatusShape {
  binary: Record<string, unknown>
  release: Record<string, unknown>
  platform: Record<string, unknown>
  auth: Record<string, unknown>
  install: Record<string, unknown>
  login: Record<string, unknown>
}

const CLI_IDLE_INSTALL = {
  active: false, stage: 'idle', startedAt: null, finishedAt: null, fromVersion: null, toVersion: null,
  receivedBytes: 0, totalBytes: null, errorCode: null, targetPath: null,
}
const CLI_IDLE_LOGIN = { phase: 'idle', url: null, startedAt: null, finishedAt: null, account: null, errorCode: null, message: null }

/** A strict, decode-able payload; every test starts from here and patches it. */
function cliStatus(patch: Partial<CliStatusShape> = {}): CliStatusShape {
  return {
    binary: { configured: 'agy', path: null, available: false, version: null, errorCode: null, ...patch.binary },
    release: { latestVersion: '1.4.2', updateAvailable: false, checkedAt: 1_000, errorCode: null, ...patch.release },
    platform: { id: 'linux-x64', installable: true, targetPath: '/home/u/.local/bin/agy', ...patch.platform },
    auth: { available: true, signedIn: null, account: null, method: null, checkedAt: null, errorCode: null, ...patch.auth },
    install: { ...CLI_IDLE_INSTALL, ...patch.install },
    login: { ...CLI_IDLE_LOGIN, ...patch.login },
  }
}

const INSTALLED_BINARY = { path: '/usr/local/bin/agy', available: true, version: '1.2.0' }
const DOWNLOADING = {
  active: true, stage: 'downloading', startedAt: 1_000, finishedAt: null, fromVersion: '1.2.0', toVersion: '1.4.2',
  receivedBytes: 1_234_567, totalBytes: 10_485_760, errorCode: null, targetPath: '/home/u/.local/bin/agy',
}

interface Request { path: string; method: string; body: unknown; url: string }
interface State {
  status: CliStatusShape
  statusFailure: number | null
  loginStartFailure: number | null
  submittedCodes: string[]
  copied: string[]
  installResponse: 'downloading' | 'done'
}

interface Fixture {
  host: HTMLElement
  root: ReturnType<typeof createRoot>
  requests: Request[]
  state: State
  text(): string
  query<T extends Element = HTMLElement>(selector: string): T | null
  get<T extends Element = HTMLElement>(selector: string): T
  byText(text: string): HTMLButtonElement
  click(element: HTMLElement): Promise<void>
  type(input: HTMLInputElement, value: string): Promise<void>
  settle(ms?: number): Promise<void>
  unmount(): Promise<void>
  cliRequests(): Request[]
}

async function fixture(context: TestContext, startup: Partial<State> = {}): Promise<Fixture> {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1:3080/', pretendToBeVisual: true })
  const { document } = dom.window
  const globals = { document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })

  // jsdom has no `oninput` support probe, so React 19 installs its legacy
  // propertychange polyfill and calls `attachEvent` on focusin. Provide the
  // no-op shims a real browser would not reach, then drive values with the
  // keyup path that polyfill listens to.
  const elementPrototype = dom.window.HTMLElement.prototype as unknown as Record<string, unknown>
  if (typeof elementPrototype.attachEvent !== 'function') elementPrototype.attachEvent = () => {}
  if (typeof elementPrototype.detachEvent !== 'function') elementPrototype.detachEvent = () => {}

  const state: State = {
    status: cliStatus(),
    statusFailure: null,
    loginStartFailure: null,
    submittedCodes: [],
    copied: [],
    installResponse: 'downloading',
    ...startup,
  }
  const requests: Request[] = []
  const cleanups: Array<() => void> = []
  const slots = new Map<string, { options: any; component: any }>()
  const require = createRequire(import.meta.url)

  const json = (value: unknown, status = 200) => Response.json(value, { status })

  const sandbox: Record<string, unknown> = {
    window: {
      __ModuleLoader__: {
        load(entry: any) {
          const client = entry.factory(require)
          client.apply({
            slots: {
              inject(_name: string, register: () => () => void) { const off = register(); cleanups.push(off); return off },
              register(options: any, component: any) {
                slots.set(options.name, { options, component })
                return () => slots.delete(options.name)
              },
            },
            locale: { register: () => () => {}, bind: () => translate },
            get: () => undefined,
            effect(register: () => () => void) { cleanups.push(register()) },
          })
        },
      },
    },
    document,
    navigator: { clipboard: { async writeText(text: string) { state.copied.push(text) } } },
    fetch: async (input: URL | string, options?: RequestInit) => {
      const url = new URL(String(input))
      const query: Request = {
        path: url.pathname.split('/').at(-1)!,
        method: options?.method ?? 'GET',
        body: typeof options?.body === 'string' ? JSON.parse(options.body) : undefined,
        url: url.href,
      }
      requests.push(query)
      switch (query.path) {
        case 'catalog-status':
          return json({ status: 'ready', source: 'acp', checkedAt: 1, updatedAt: 1, cliVersion: '1.2.0', defaultModel: null, models: [], errorCode: null })
        case 'usage-status':
        case 'usage-refresh':
          return json({ status: 'idle', checkedAt: null, updatedAt: null, errorCode: null, description: null, groups: [] })
        case 'cli-status':
          if (state.statusFailure !== null) return json({ error: 'CLI_STATUS_FAILED' }, state.statusFailure)
          return json(state.status)
        case 'cli-install':
          if (state.installResponse === 'done') {
            state.status = {
              ...state.status,
              binary: { ...state.status.binary, available: true, version: '1.4.2', path: '/home/u/.local/bin/agy' },
              release: { ...state.status.release, updateAvailable: false },
              install: { ...DOWNLOADING, active: false, stage: 'done', finishedAt: 2_000, receivedBytes: 10_485_760 },
            }
          } else {
            state.status = { ...state.status, install: { ...DOWNLOADING } }
          }
          return json({ install: state.status.install })
        case 'cli-login-start':
          if (state.loginStartFailure !== null) return json({ error: 'LOGIN_START_FAILED' }, state.loginStartFailure)
          state.status = {
            ...state.status,
            login: {
              phase: 'waiting-code', url: SIGN_IN_URL, startedAt: 1_000, finishedAt: null,
              account: null, errorCode: null, message: 'Waiting for the browser callback.',
            },
          }
          return json({ login: state.status.login, auth: state.status.auth })
        case 'cli-login-code':
          state.submittedCodes.push((query.body as { code: string }).code)
          state.status = {
            ...state.status,
            auth: { ...state.status.auth, signedIn: true, account: 'user@example.test', method: 'oauth', checkedAt: 3_000 },
            login: {
              phase: 'succeeded', url: null, startedAt: 1_000, finishedAt: 3_000,
              account: 'user@example.test', errorCode: null, message: null,
            },
          }
          return json({ login: state.status.login, auth: state.status.auth })
        case 'cli-login-cancel':
          state.status = {
            ...state.status,
            login: { ...CLI_IDLE_LOGIN, phase: 'cancelled', finishedAt: 3_000 },
          }
          return json({ login: state.status.login, auth: state.status.auth })
        default:
          return json({ error: 'UNEXPECTED_REQUEST' }, 404)
      }
    },
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }

  vm.runInNewContext(bundle, sandbox)
  const entry = slots.get('settings.section')
  assert.ok(entry, 'the plugin registered its Settings section')
  assert.equal(entry.options.id, 'antigravity')

  const host = document.getElementById('root')!
  const root = createRoot(host)
  let mounted = true
  const SessionlessSection = () => React.createElement(entry.component, {
    t: translate,
    useSessions: (selector: (state: { byId: Record<string, never> }) => unknown) => selector({ byId: {} }),
  })

  context.after(async () => {
    if (mounted) await act(async () => root.unmount())
    for (const cleanup of cleanups.reverse()) cleanup()
    dom.window.close()
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  await act(async () => { root.render(React.createElement(SessionlessSection)) })
  // The card schedules its first GET on the next task; let it fire and settle.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

  const query = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector)
  const settle = async (ms = 20) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) }) }
  return {
    host, root, requests, state, query,
    text: () => host.textContent ?? '',
    get<T extends Element = HTMLElement>(selector: string) {
      const element = query<T>(selector)
      assert.ok(element, `missing ${selector}; screen was: ${host.textContent}`)
      return element
    },
    byText(text: string) {
      const element = [...host.querySelectorAll('button')].find(button => button.textContent?.trim() === text)
      assert.ok(element, `missing button "${text}"; screen was: ${host.textContent}`)
      return element as HTMLButtonElement
    },
    async click(element: HTMLElement) { await act(async () => { element.click() }) },
    async type(input: HTMLInputElement, value: string) {
      const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        setValue.call(input, value)
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
        input.dispatchEvent(new dom.window.KeyboardEvent('keyup', { bubbles: true }))
      })
    },
    settle,
    async unmount() { mounted = false; await act(async () => root.unmount()) },
    cliRequests: () => requests.filter(request => request.path.startsWith('cli-')),
  }
}

test('an uninstalled CLI offers Install and reports download progress', async t => {
  const f = await fixture(t)
  assert.match(f.text(), /Not installed/)

  const install = f.byText('Install CLI')
  assert.equal(install.disabled, false)
  await f.click(install)
  await f.settle()

  const posted = f.requests.find(request => request.path === 'cli-install')
  assert.ok(posted, 'a cli-install POST was sent')
  assert.equal(posted.method, 'POST')
  assert.deepEqual(posted.body, {}, 'cli-install takes an empty body')
  assert.match(f.text(), /Downloading/)

  // Downloaded/total in MB, plus a real progressbar with the right ratio.
  assert.match(f.text(), /1\.2 MB \/ 10\.0 MB/)
  const bar = f.get('[role="progressbar"]')
  assert.equal(bar.getAttribute('aria-valuemin'), '0')
  assert.equal(bar.getAttribute('aria-valuemax'), '100')
  assert.equal(bar.getAttribute('aria-valuenow'), '12')

  // A finished install re-read through Refresh shows the installed version.
  f.state.status = {
    ...f.state.status,
    binary: { ...f.state.status.binary, available: true, version: '1.4.2', path: '/home/u/.local/bin/agy' },
    release: { ...f.state.status.release, updateAvailable: false },
    install: { ...DOWNLOADING, active: false, stage: 'done', finishedAt: 2_000, receivedBytes: 10_485_760 },
  }
  await f.click(f.byText('Refresh'))
  await f.settle()
  assert.match(f.text(), /Antigravity CLI 1\.4\.2 installed\./)
})

test('an update label names the latest official version', async t => {
  const f = await fixture(t, {
    status: cliStatus({
      binary: INSTALLED_BINARY,
      release: { latestVersion: '1.4.2', updateAvailable: true, checkedAt: 1_000, errorCode: null },
    }),
  })
  const update = f.byText('Update to 1.4.2')
  assert.equal(update.disabled, false)
  assert.match(f.text(), /1\.4\.2/)
})

test('an unsupported platform disables installation and says why', async t => {
  const f = await fixture(t, {
    status: cliStatus({ platform: { id: null, installable: false, targetPath: '/home/u/.local/bin/agy' } }),
  })
  assert.equal(f.byText('Install CLI').disabled, true)
  assert.match(f.text(), /Automatic install is not supported on this platform/)
})

test('drives the official login flow: start, link, copy, code, confirmation', async t => {
  const f = await fixture(t, { status: cliStatus({ binary: INSTALLED_BINARY, auth: { signedIn: false } }) })
  assert.match(f.text(), /Not signed in/)

  await f.click(f.byText('Sign in with agy'))
  await f.settle()
  const start = f.requests.find(request => request.path === 'cli-login-start')
  assert.ok(start, 'a cli-login-start POST was sent')
  assert.equal(start.method, 'POST')
  assert.deepEqual(start.body, {})

  // The exact URL agy printed is shown, read-only and selectable.
  const link = f.get<HTMLInputElement>('input[aria-label="Sign-in link"]')
  assert.equal(link.value, SIGN_IN_URL)
  assert.equal(link.readOnly, true)
  assert.match(f.text(), /Waiting for the browser callback\./)

  // Copy uses the clipboard and confirms; nothing else is written.
  await f.click(f.byText('Copy link'))
  await f.settle()
  assert.deepEqual(f.state.copied, [SIGN_IN_URL])
  assert.ok(f.byText('Copied'))

  const codeInput = f.get<HTMLInputElement>('input[aria-label="Authorization code"]')
  assert.equal(codeInput.placeholder, 'Paste the authorization code or the full callback URL')
  await f.type(codeInput, '  auth-code-123  ')
  await f.click(f.byText('Submit code'))
  await f.settle()

  const submitted = f.requests.find(request => request.path === 'cli-login-code')
  assert.ok(submitted, 'a cli-login-code POST was sent')
  assert.equal(submitted.method, 'POST')
  assert.deepEqual(submitted.body, { code: 'auth-code-123' }, 'the code is trimmed, not rewritten')
  assert.match(f.text(), /Signed in successfully\./)
  assert.match(f.text(), /user@example\.test/)
})

test('Enter submits the authorization code as well', async t => {
  const f = await fixture(t, { status: cliStatus({ binary: INSTALLED_BINARY, auth: { signedIn: false } }) })
  await f.click(f.byText('Sign in with agy'))
  await f.settle()

  const codeInput = f.get<HTMLInputElement>('input[aria-label="Authorization code"]')
  await f.type(codeInput, 'code-via-enter')
  await act(async () => {
    codeInput.dispatchEvent(new (f.host.ownerDocument.defaultView as any).KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await f.settle()

  const submitted = f.requests.find(request => request.path === 'cli-login-code')
  assert.ok(submitted)
  assert.deepEqual(submitted.body, { code: 'code-via-enter' })
})

test('a failed status read shows an error and a working retry', async t => {
  const f = await fixture(t, { statusFailure: 401 })
  assert.match(f.text(), /Could not read the Antigravity CLI status\./)

  f.state.statusFailure = null
  f.state.status = cliStatus()
  await f.click(f.byText('Retry'))
  await f.settle()

  assert.doesNotMatch(f.text(), /Could not read the Antigravity CLI status\./)
  assert.ok(f.byText('Install CLI'), 'the card recovered after the retry')
  assert.ok(f.requests.filter(request => request.path === 'cli-status').length >= 2, 'retry re-read the status')
})

test('a refused login start reports the localized error and the code', async t => {
  const f = await fixture(t, { status: cliStatus({ binary: INSTALLED_BINARY }), loginStartFailure: 500 })
  await f.click(f.byText('Sign in with agy'))
  await f.settle()

  const alert = f.get('[role="alert"]')
  assert.match(alert.textContent ?? '', /Could not start the agy sign-in\./)
  assert.match(alert.textContent ?? '', /LOGIN_START_FAILED/)
  assert.ok(f.byText('Try again'), 'a retry is offered after a refused start')
})

test('polls only while a login/install is active and stops after unmount', async t => {
  const f = await fixture(t, {
    status: cliStatus({
      binary: INSTALLED_BINARY,
      install: { ...DOWNLOADING, totalBytes: null, receivedBytes: 4_194_304 },
    }),
  })
  const before = f.cliRequests().filter(request => request.path === 'cli-status').length
  assert.ok(before >= 1, 'the card read the status on mount')

  // One interval tick (1000 ms) re-reads the same GET while downloading.
  await f.settle(1_150)
  const during = f.cliRequests().filter(request => request.path === 'cli-status').length
  assert.ok(during > before, `polling advanced while downloading (${before} -> ${during})`)

  // Without a total size only the downloaded figure is shown.
  assert.match(f.text(), /4\.0 MB downloaded/)
  assert.equal(f.query('[role="progressbar"]'), null, 'no progressbar without a total size')

  await f.unmount()
  const afterUnmount = f.cliRequests().filter(request => request.path === 'cli-status').length
  await new Promise(resolve => setTimeout(resolve, 1_300))
  const settled = f.cliRequests().filter(request => request.path === 'cli-status').length
  assert.equal(settled, afterUnmount, 'the poll timer is cleared on unmount')
})
