import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { test } from 'node:test'
import { CliOperationError } from '../src/host/cli-errors.ts'
import {
  compareVersions,
  defaultCliTarget,
  detectCliPlatform,
  parseVersion,
  resolveCliTarget,
} from '../src/host/cli-platform.ts'
import {
  extractTarGzMember,
  fetchCliManifest,
  installCliRelease,
  parseCliManifest,
  parseTarHeader,
  verifySha512,
} from '../src/host/cli-install.ts'
import { parseAuthStatusOutput, parseCliVersion } from '../src/host/cli-probe.ts'
import { VALID_MANIFEST, releaseFetch, sha512, tarGz, tarHeader } from './helpers/cli-fixtures.ts'

// ---------------------------------------------------------------------------
// Platform + version helpers
// ---------------------------------------------------------------------------

test('maps the running OS onto an official manifest key', () => {
  assert.equal(detectCliPlatform({ platform: 'linux', arch: 'x64', android: false, musl: false }), 'linux_amd64')
  assert.equal(detectCliPlatform({ platform: 'linux', arch: 'arm64', android: false, musl: false }), 'linux_arm64')
  assert.equal(detectCliPlatform({ platform: 'linux', arch: 'x64', android: false, musl: true }), 'linux_amd64_musl')
  assert.equal(detectCliPlatform({ platform: 'linux', arch: 'arm64', android: true, musl: false }), 'android_arm64')
  assert.equal(detectCliPlatform({ platform: 'darwin', arch: 'arm64' }), 'darwin_arm64')
  assert.equal(detectCliPlatform({ platform: 'darwin', arch: 'x64' }), 'darwin_amd64')
  assert.equal(detectCliPlatform({ platform: 'win32', arch: 'x64' }), 'windows_amd64')
  assert.equal(detectCliPlatform({ platform: 'win32', arch: 'arm64' }), 'windows_arm64')
  assert.equal(detectCliPlatform({ platform: 'freebsd', arch: 'x64' }), null)
  assert.equal(detectCliPlatform({ platform: 'linux', arch: 'ia32' }), null)
})

test('target selection follows the official installer, preferring the file that would actually run', async () => {
  assert.equal(defaultCliTarget({ platform: 'linux', home: '/home/u' }), '/home/u/.local/bin/agy')
  assert.equal(
    defaultCliTarget({ platform: 'win32', home: 'C:\\Users\\u', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' } }),
    join('C:\\Users\\u\\AppData\\Local', 'agy', 'bin', 'agy.exe'),
  )
  assert.equal(resolveCliTarget({ resolvedPath: null, platform: 'linux', home: '/home/u' }), '/home/u/.local/bin/agy')

  const dir = await mkdtemp(join(tmpdir(), 'agy-target-'))
  try {
    const existing = join(dir, 'agy')
    await writeFile(existing, 'old')
    assert.equal(resolveCliTarget({ resolvedPath: existing, platform: 'linux', home: '/home/u' }), existing)
    assert.equal(resolveCliTarget({ resolvedPath: join(dir, 'missing'), platform: 'linux', home: '/home/u' }), '/home/u/.local/bin/agy')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('version comparison is dotted-numeric and refuses to guess on unknown formats', () => {
  assert.equal(compareVersions('1.5.29', '1.5.30'), -1)
  assert.equal(compareVersions('1.5.30', '1.5.30'), 0)
  assert.equal(compareVersions('1.6', '1.5.99'), 1)
  assert.equal(compareVersions('v1.5.29', '1.5.29'), 0)
  assert.equal(compareVersions('nightly', '1.5.29'), null)
  assert.equal(compareVersions(null, '1.5.29'), null)
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3])
  assert.equal(parseVersion('1.2.3.4.5'), null)
})

// ---------------------------------------------------------------------------
// Manifest + checksum
// ---------------------------------------------------------------------------

test('parses the official manifest and rejects malformed or non-official payloads', () => {
  assert.deepEqual(parseCliManifest(VALID_MANIFEST), {
    version: '9.9.9',
    url: VALID_MANIFEST.url,
    sha512: 'a'.repeat(128),
  })
  const bad = [
    null,
    [],
    { ...VALID_MANIFEST, version: '' },
    { ...VALID_MANIFEST, version: '9.9.9/evil' },
    { ...VALID_MANIFEST, url: 'http://storage.googleapis.com/x.tar.gz' },
    { ...VALID_MANIFEST, url: 'https://evil.example.com/x.tar.gz' },
    { ...VALID_MANIFEST, url: 'https://user:pass@storage.googleapis.com/x.tar.gz' },
    { ...VALID_MANIFEST, sha512: 'not-a-hash' },
  ]
  for (const value of bad) {
    assert.throws(() => parseCliManifest(value), (error: unknown) => {
      return error instanceof CliOperationError && error.code === 'CLI_RELEASE_FETCH_FAILED'
    })
  }
})

test('fetchCliManifest surfaces HTTP and JSON failures as one stable code', async () => {
  const ok = await fetchCliManifest({
    platformId: 'linux_amd64',
    fetchImpl: async () => Response.json(VALID_MANIFEST),
  })
  assert.equal(ok.version, '9.9.9')

  await assert.rejects(
    fetchCliManifest({ platformId: 'linux_amd64', fetchImpl: async () => new Response('nope', { status: 503 }) }),
    (error: unknown) => error instanceof CliOperationError && error.code === 'CLI_RELEASE_FETCH_FAILED',
  )
  await assert.rejects(
    fetchCliManifest({ platformId: 'linux_amd64', fetchImpl: async () => new Response('{', { status: 200 }) }),
    (error: unknown) => error instanceof CliOperationError && error.code === 'CLI_RELEASE_FETCH_FAILED',
  )
})

test('sha512 verification is strict', () => {
  const hash = 'b'.repeat(128)
  assert.equal(verifySha512(hash, hash), true)
  assert.equal(verifySha512(hash, 'b'.repeat(127)), false)
  assert.equal(verifySha512(hash, 'c'.repeat(128)), false)
  assert.equal(verifySha512('zz', 'zz'), false)
})

// ---------------------------------------------------------------------------
// tar.gz extraction
// ---------------------------------------------------------------------------

test('tar headers are decoded from real ustar blocks', () => {
  const header = tarHeader('antigravity', 11)
  const entry = parseTarHeader(header, 0)
  assert.ok(entry)
  assert.equal(entry.name, 'antigravity')
  assert.equal(entry.size, 11)
  assert.equal(entry.dataOffset, 512)
  assert.equal(parseTarHeader(Buffer.alloc(512)), null)
})

test('extracts only the requested member from a .tar.gz', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-tar-'))
  try {
    const archive = join(dir, 'payload.tar.gz')
    await writeFile(archive, tarGz({ 'README.txt': 'docs', antigravity: 'fake-binary' }))
    const dest = join(dir, 'agy')
    await extractTarGzMember({ archivePath: archive, member: 'antigravity', destPath: dest })
    assert.equal(await readFile(dest, 'utf8'), 'fake-binary')

    await assert.rejects(
      extractTarGzMember({ archivePath: archive, member: 'missing', destPath: join(dir, 'nope') }),
      (error: unknown) => error instanceof CliOperationError && error.code === 'CLI_EXTRACT_FAILED',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// End-to-end install pipeline (small fake payload, real filesystem)
// ---------------------------------------------------------------------------

test('installs a verified release atomically and reports stages', async () => {
  const payload = Buffer.from('#!/bin/sh\necho fake agy\n')
  const manifest = { ...VALID_MANIFEST, url: 'https://storage.googleapis.com/antigravity-public/fake/cli_linux_x64.tar.gz' }
  const dir = await mkdtemp(join(tmpdir(), 'agy-install-'))
  const targetDir = join(dir, 'bin')
  try {
    const manifestWithHash = {
      ...manifest,
      sha512: sha512(tarGz({ antigravity: payload.toString('utf8') })),
    }
    const stages: string[] = []
    const result = await installCliRelease({
      manifest: parseCliManifest(manifestWithHash),
      targetPath: join(targetDir, 'agy'),
      fetchImpl: releaseFetch(tarGz({ antigravity: payload.toString('utf8') }), manifestWithHash),
      tempRoot: dir,
      onStage: event => stages.push(event.stage),
    })
    assert.equal(result.version, '9.9.9')
    assert.equal(result.targetPath, join(targetDir, 'agy'))
    const installed = await readFile(join(targetDir, 'agy'))
    assert.equal(installed.toString('utf8'), payload.toString('utf8'))
    const mode = (await stat(join(targetDir, 'agy'))).mode & 0o777
    assert.ok(mode & 0o100, 'installed binary is executable')
    for (const stage of ['downloading', 'verifying', 'extracting', 'installing']) {
      assert.ok(stages.includes(stage), `missing stage ${stage}: ${stages.join(',')}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a checksum mismatch never touches the existing binary', async () => {
  const payload = tarGz({ antigravity: 'new-binary' })
  const manifest = {
    ...VALID_MANIFEST,
    url: 'https://storage.googleapis.com/antigravity-public/fake/cli_linux_x64.tar.gz',
    sha512: 'c'.repeat(128),
  }
  const dir = await mkdtemp(join(tmpdir(), 'agy-mismatch-'))
  try {
    const target = join(dir, 'agy')
    await writeFile(target, 'working-binary')
    await assert.rejects(
      installCliRelease({
        manifest: parseCliManifest(manifest),
        targetPath: target,
        fetchImpl: releaseFetch(payload, manifest),
        tempRoot: dir,
      }),
      (error: unknown) => error instanceof CliOperationError && error.code === 'CLI_CHECKSUM_MISMATCH',
    )
    assert.equal(await readFile(target, 'utf8'), 'working-binary')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Windows .exe payloads are copied directly and an unwritable target is reported', async () => {
  const payload = Buffer.from('MZ fake windows binary')
  const manifest = {
    version: '9.9.9',
    url: 'https://storage.googleapis.com/antigravity-public/fake/cli_windows_x64.exe',
    sha512: sha512(payload),
  }
  const dir = await mkdtemp(join(tmpdir(), 'agy-win-'))
  try {
    const target = join(dir, 'agy.exe')
    await installCliRelease({
      manifest: parseCliManifest(manifest),
      targetPath: target,
      fetchImpl: releaseFetch(payload, manifest),
      tempRoot: dir,
    })
    assert.equal(await readFile(target, 'utf8'), payload.toString('utf8'))

    const locked = join(dir, 'locked')
    await mkdir(locked, { recursive: true })
    chmodSync(locked, 0o500)
    try {
      await assert.rejects(
        installCliRelease({
          manifest: parseCliManifest(manifest),
          targetPath: join(locked, 'agy.exe'),
          fetchImpl: releaseFetch(payload, manifest),
          tempRoot: dir,
        }),
        (error: unknown) => error instanceof CliOperationError && error.code === 'CLI_TARGET_UNWRITABLE',
      )
    } finally {
      chmodSync(locked, 0o700)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Login output parsing
// ---------------------------------------------------------------------------

const NO_BROWSER_OUTPUT = `Open this URL in a browser to sign in with Google:

  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com&code_challenge=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz

Paste the authorization code (or full callback URL) and press Enter:
`

test('recognises the real CLI version and sign-in status lines', () => {
  assert.equal(parseCliVersion('1.5.29\n'), '1.5.29')
  assert.equal(parseCliVersion('agy version 1.5.30'), '1.5.30')
  assert.equal(parseCliVersion('garbage'), null)
  assert.deepEqual(parseAuthStatusOutput('Signed in as altairpaca@gmail.com (Google OAuth).\n', 0), {
    signedIn: true, account: 'altairpaca@gmail.com', method: 'Google OAuth',
  })
  assert.deepEqual(parseAuthStatusOutput('Not signed in\n', 1), { signedIn: false, account: null, method: null })
  assert.equal(parseAuthStatusOutput('', 0).signedIn, true)
  assert.equal(parseAuthStatusOutput('', null).signedIn, null)
})
