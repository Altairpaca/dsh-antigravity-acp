import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CliOperationError } from '../src/host/cli-errors.ts'
import { CliManager } from '../src/host/cli-manager.ts'
import { CliLoginFlow, extractSignInUrl, sanitizeLoginMessage, type CliLoginFlowOptions } from '../src/host/cli-login.ts'
import type { CliLoginStatus } from '../src/shared/types.ts'
import { NO_BROWSER_URL, manifestFor, scriptedRuntime, tarGz } from './helpers/cli-fixtures.ts'

const REAL_OUTPUT = `Open this URL in a browser to sign in with Google:

  ${NO_BROWSER_URL}

Paste the authorization code (or full callback URL) and press Enter:
`

test('extracts the official sign-in URL from the real CLI output', () => {
  assert.equal(extractSignInUrl(REAL_OUTPUT), NO_BROWSER_URL)
  assert.equal(extractSignInUrl('nothing here'), null)
  // The CLI rotates the link; the newest one is the only usable one.
  const rotated = `${REAL_OUTPUT}\nThe sign-in link changed. Open the new one above, then paste its code.\n\n  https://accounts.google.com/o/oauth2/auth?state=new\n`
  assert.equal(extractSignInUrl(rotated), 'https://accounts.google.com/o/oauth2/auth?state=new')
})

test('diagnostic messages never leak URLs or token-like strings', () => {
  const message = sanitizeLoginMessage(`Error: login cancelled: no authorization code was entered\nhttps://accounts.google.com/o/oauth2/auth?code=${'a'.repeat(80)}`)
  assert.ok(message)
  assert.equal(message.includes('http'), false)
  assert.equal(message.includes('a'.repeat(80)), false)
  assert.equal(sanitizeLoginMessage('   '), null)
})

async function waitFor<T>(read: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 3_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function flowFixture(scripted = scriptedRuntime({}), extra: Partial<CliLoginFlowOptions> = {}) {
  const flow = new CliLoginFlow({
    ...extra,
    runtime: scripted.runtime as never,
    binaryPath: () => 'agy',
    cwd: () => '/tmp',
    verify: async () => ({
      available: true,
      signedIn: true,
      account: 'user@example.com',
      method: 'Google OAuth',
      checkedAt: Date.now(),
      errorCode: null,
    }),
  })
  return { flow, scripted }
}

function phase(flow: CliLoginFlow): CliLoginStatus['phase'] {
  return flow.state().phase
}

test('login flow exposes the CLI URL, forwards the code, and confirms the account', async () => {
  const { flow, scripted } = flowFixture()
  const started = await flow.start()
  assert.equal(started.phase, 'starting')
  const child = scripted.children.at(-1)!
  child.emitStdout(REAL_OUTPUT)
  await waitFor(() => phase(flow) === 'waiting-code')
  assert.equal(flow.state().url, NO_BROWSER_URL)

  await flow.submit('4/0Avalid-code')
  assert.equal(phase(flow), 'submitting')
  assert.equal(child.stdinText(), '4/0Avalid-code\n')

  child.exit(0)
  const done = await waitFor(() => (phase(flow) === 'succeeded' ? flow.state() : undefined))
  assert.equal(done.account, 'user@example.com')
  assert.equal(done.errorCode, null)
})

test('a rejected code fails the flow with a redacted message', async () => {
  const { flow, scripted } = flowFixture()
  await flow.start()
  const child = scripted.children.at(-1)!
  child.emitStdout(REAL_OUTPUT)
  await waitFor(() => phase(flow) === 'waiting-code')
  await flow.submit('4/0Abad')
  child.emitStderr(`Failed to exchange code https://accounts.google.com/o/oauth2/auth?code=${'b'.repeat(60)}\n`)
  child.exit(1)
  const failed = await waitFor(() => (phase(flow) === 'failed' ? flow.state() : undefined))
  assert.equal(failed.errorCode, 'LOGIN_FAILED')
  assert.ok(failed.message)
  assert.equal(failed.message!.includes('b'.repeat(60)), false)
})

test('a stale flow rejects codes, and cancel terminates the child', async () => {
  const { flow, scripted } = flowFixture()
  await flow.start()
  await assert.rejects(flow.submit('code'), (error: unknown) => error instanceof CliOperationError && error.code === 'LOGIN_NOT_WAITING_CODE')
  await assert.rejects(flow.submit('has space'), (error: unknown) => error instanceof CliOperationError && error.code === 'LOGIN_CODE_INVALID')

  const child = scripted.children.at(-1)!
  child.emitStdout(REAL_OUTPUT)
  await waitFor(() => phase(flow) === 'waiting-code')
  assert.equal(await flow.cancel().then(state => state.phase), 'cancelled')
  assert.equal(child.terminated(), true)
  assert.equal((await flow.start()).phase, 'starting')
})

test('a login that never answers the code times out', async () => {
  const { flow, scripted } = flowFixture(scriptedRuntime({}), { codeTimeoutMs: 60 })
  await flow.start()
  const child = scripted.children.at(-1)!
  child.emitStdout(REAL_OUTPUT)
  await waitFor(() => phase(flow) === 'waiting-code')
  await flow.submit('4/0Aslow')
  const failed = await waitFor(() => (phase(flow) === 'failed' ? flow.state() : undefined), 5_000)
  assert.equal(failed.errorCode, 'LOGIN_TIMEOUT')
  await flow.dispose()
})

test('manager status reports binary, release, platform, and auth in one snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-manager-'))
  try {
    const scripted = scriptedRuntime({ version: '1.5.29', signedIn: { account: 'user@example.com', method: 'Google OAuth' } })
    const manager = new CliManager({
      runtime: scripted.runtime as never,
      binaryPath: () => 'agy',
      cwd: () => dir,
      platform: () => ({ platform: 'linux', arch: 'x64', android: false, musl: false }),
      home: () => dir,
      env: () => ({}) as NodeJS.ProcessEnv,
      fetchImpl: async () => Response.json({ version: '1.5.30', url: 'https://storage.googleapis.com/x/cli_linux_x64.tar.gz', sha512: 'a'.repeat(128) }),
    })
    const status = await manager.status()
    assert.equal(status.binary.available, true)
    assert.equal(status.binary.version, '1.5.29')
    assert.equal(status.release.latestVersion, '1.5.30')
    assert.equal(status.release.updateAvailable, true)
    assert.equal(status.platform.id, 'linux_amd64')
    assert.equal(status.platform.installable, true)
    assert.equal(status.auth.signedIn, true)
    assert.equal(status.auth.account, 'user@example.com')
    assert.equal(status.install.stage, 'idle')
    assert.equal(status.login.phase, 'idle')
    await manager.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('manager installs the release it advertises and refuses a second concurrent install', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-manager-install-'))
  try {
    const binaryPath = join(dir, 'bin', 'agy')
    await mkdir(join(dir, 'bin'), { recursive: true })
    await writeFile(binaryPath, 'old-binary')
    const payload = tarGz({ antigravity: 'new-binary' })
    const manifest = manifestFor(payload)
    const scripted = scriptedRuntime({ version: '1.5.29', resolvedPath: () => binaryPath })
    let openGate: (() => void) | undefined
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const fetchImpl: typeof fetch = async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/manifests/linux_amd64.json')) return Response.json(manifest)
      await gate
      return new Response(payload, { headers: { 'content-length': String(payload.byteLength) } })
    }
    const manager = new CliManager({
      runtime: scripted.runtime as never,
      binaryPath: () => 'agy',
      cwd: () => dir,
      platform: () => ({ platform: 'linux', arch: 'x64', android: false, musl: false }),
      home: () => dir,
      env: () => ({}) as NodeJS.ProcessEnv,
      fetchImpl,
      tempRoot: dir,
    })
    const started = await manager.startInstall()
    assert.equal(started.install.active, true)
    await assert.rejects(manager.startInstall(), (error: unknown) => error instanceof CliOperationError && error.code === 'CLI_INSTALL_IN_PROGRESS')
    openGate?.()
    const done = await waitFor(async () => {
      const status = await manager.status()
      return status.install.stage === 'done' ? status : undefined
    })
    assert.equal(done.install.active, false)
    assert.equal(done.install.fromVersion, '1.5.29')
    assert.equal(done.install.toVersion, '9.9.9')
    assert.equal(await readFile(binaryPath, 'utf8'), 'new-binary')
    await manager.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('manager refuses to install on a platform Google does not publish', async () => {
  const scripted = scriptedRuntime({})
  const manager = new CliManager({
    runtime: scripted.runtime as never,
    binaryPath: () => 'agy',
    cwd: () => '/tmp',
    platform: () => ({ platform: 'freebsd', arch: 'x64' }),
    home: () => '/tmp',
    fetchImpl: async () => new Response('', { status: 500 }),
  })
  await assert.rejects(manager.startInstall(), (error: unknown) => error instanceof CliOperationError && error.code === 'CLI_PLATFORM_UNSUPPORTED')
  await manager.dispose()
})

test('dispose cancels an in-flight sign-in', async () => {
  const scripted = scriptedRuntime({})
  const manager = new CliManager({
    runtime: scripted.runtime as never,
    binaryPath: () => 'agy',
    cwd: () => '/tmp',
    platform: () => ({ platform: 'linux', arch: 'x64', android: false, musl: false }),
    home: () => '/tmp',
    fetchImpl: async () => Response.json({ version: '1.5.30', url: 'https://storage.googleapis.com/x/a.tar.gz', sha512: 'a'.repeat(128) }),
  })
  const started = await manager.startLogin()
  assert.equal(started.login.phase, 'starting')
  await manager.dispose()
  const status = await manager.status()
  assert.equal(status.login.phase, 'cancelled')
})
