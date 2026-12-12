import { createHash, timingSafeEqual } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { access, chmod, copyFile, mkdir, mkdtemp, open, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { CliOperationError } from './cli-errors.ts'
import { cliManifestUrl } from './cli-platform.ts'

/** One official platform manifest, as served by Google's CLI auto-updater. */
export interface CliManifest {
  readonly version: string
  readonly url: string
  readonly sha512: string
}

export type CliInstallStage = 'downloading' | 'verifying' | 'extracting' | 'installing'

const MAX_RELEASE_BYTES = 2 * 1024 * 1024 * 1024
const MANIFEST_TIMEOUT_MS = 15_000
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/
const SHA512_PATTERN = /^[0-9a-fA-F]{128}$/

/** Hosts Google serves the CLI payload from today; sha512 from the manifest is the integrity anchor. */
export function isOfficialReleaseHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'storage.googleapis.com'
    || host.endsWith('.googleapis.com')
    || host === 'antigravity.google'
    || host.endsWith('.antigravity.google')
    || host.endsWith('.run.app')
}

export function parseCliManifest(value: unknown): CliManifest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliOperationError(502, 'CLI_RELEASE_FETCH_FAILED', 'release manifest is not an object')
  }
  const manifest = value as Record<string, unknown>
  const version = manifest.version
  const url = manifest.url
  const sha512 = manifest.sha512
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    throw new CliOperationError(502, 'CLI_RELEASE_FETCH_FAILED', 'release manifest has no valid version')
  }
  if (typeof url !== 'string' || !isHttpsReleaseUrl(url)) {
    throw new CliOperationError(502, 'CLI_RELEASE_FETCH_FAILED', 'release manifest has no valid download URL')
  }
  if (typeof sha512 !== 'string' || !SHA512_PATTERN.test(sha512)) {
    throw new CliOperationError(502, 'CLI_RELEASE_FETCH_FAILED', 'release manifest has no valid sha512')
  }
  return { version, url, sha512: sha512.toLowerCase() }
}

function isHttpsReleaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && isOfficialReleaseHost(url.hostname)
  } catch {
    return false
  }
}

/** Fetch and validate the manifest for one official platform key. */
export async function fetchCliManifest(options: {
  readonly platformId: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}): Promise<CliManifest> {
  const fetchImpl = options.fetchImpl ?? fetch
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? MANIFEST_TIMEOUT_MS)])
    : AbortSignal.timeout(options.timeoutMs ?? MANIFEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchImpl(cliManifestUrl(options.platformId), {
      redirect: 'follow',
      signal,
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    options.signal?.throwIfAborted()
    throw new CliOperationError(502, 'CLI_RELEASE_FETCH_FAILED', errorMessage(error))
  }
  if (!response.ok) {
    throw new CliOperationError(502, 'CLI_RELEASE_FETCH_FAILED', `manifest HTTP ${response.status}`)
  }
  let value: unknown
  try {
    value = await response.json()
  } catch (error) {
    throw new CliOperationError(502, 'CLI_RELEASE_FETCH_FAILED', errorMessage(error))
  }
  return parseCliManifest(value)
}

export interface CliInstallResult {
  readonly version: string
  readonly targetPath: string
  readonly bytes: number
}

export interface CliInstallStageEvent {
  readonly stage: CliInstallStage
  readonly receivedBytes?: number
  readonly totalBytes?: number | null
}

/**
 * Download the official payload, verify its sha512, unpack the `antigravity`
 * member, and atomically replace `targetPath`.
 *
 * Nothing touches the existing binary until the new payload is fully staged and
 * verified, so an interrupted update leaves the working CLI in place.
 */
export async function installCliRelease(options: {
  readonly manifest: CliManifest
  readonly targetPath: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly tempRoot?: string
  readonly onStage?: (event: CliInstallStageEvent) => void
}): Promise<CliInstallResult> {
  const targetPath = options.targetPath
  if (!targetPath) throw new CliOperationError(500, 'CLI_INSTALL_FAILED', 'empty install target')
  const targetDir = dirname(targetPath)
  try {
    await mkdir(targetDir, { recursive: true })
    await access(targetDir, constants.W_OK)
  } catch (error) {
    throw new CliOperationError(409, 'CLI_TARGET_UNWRITABLE', errorMessage(error))
  }

  const stagingDir = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'agy-cli-'))
  try {
    const archive = isTarGz(options.manifest.url)
    const payloadPath = join(stagingDir, archive ? 'payload.tar.gz' : 'payload.bin')
    options.onStage?.({ stage: 'downloading', receivedBytes: 0, totalBytes: null })
    const downloaded = await downloadPayload({
      url: options.manifest.url,
      destPath: payloadPath,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      onProgress: progress => options.onStage?.({ stage: 'downloading', ...progress }),
    })

    options.onStage?.({ stage: 'verifying', receivedBytes: downloaded.bytes, totalBytes: downloaded.bytes })
    if (!verifySha512(options.manifest.sha512, downloaded.sha512)) {
      throw new CliOperationError(502, 'CLI_CHECKSUM_MISMATCH', 'release checksum does not match the manifest')
    }

    options.signal?.throwIfAborted()
    options.onStage?.({ stage: 'extracting', receivedBytes: downloaded.bytes, totalBytes: downloaded.bytes })
    const stagedBinary = join(stagingDir, 'antigravity')
    if (archive) {
      await extractTarGzMember({ archivePath: payloadPath, member: 'antigravity', destPath: stagedBinary, signal: options.signal })
    } else {
      await copyFile(payloadPath, stagedBinary)
    }
    const info = await stat(stagedBinary)
    if (!info.isFile() || info.size === 0) {
      throw new CliOperationError(502, 'CLI_EXTRACT_FAILED', 'release payload has no binary')
    }

    options.signal?.throwIfAborted()
    options.onStage?.({ stage: 'installing', receivedBytes: downloaded.bytes, totalBytes: downloaded.bytes })
    await chmod(stagedBinary, 0o755)
    await replaceFile(stagedBinary, targetPath)

    return { version: options.manifest.version, targetPath, bytes: downloaded.bytes }
  } catch (error) {
    if (options.signal?.aborted) throw error
    if (error instanceof CliOperationError) throw error
    throw new CliOperationError(500, 'CLI_INSTALL_FAILED', errorMessage(error))
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function isTarGz(url: string): boolean {
  try {
    return new URL(url).pathname.endsWith('.tar.gz')
  } catch {
    return false
  }
}

/** Copy `source` next to `target` and rename it into place (same-filesystem atomic). */
async function replaceFile(source: string, target: string): Promise<void> {
  const tempTarget = join(dirname(target), `.${basename(target)}.new-${process.pid}-${Date.now()}`)
  try {
    await copyFile(source, tempTarget)
    await chmod(tempTarget, 0o755)
    const handle = await open(tempTarget, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(tempTarget, target)
    } catch (error) {
      // Windows cannot rename over a running/opened executable.
      if (process.platform !== 'win32') throw error
      await rm(target, { force: true })
      await rename(tempTarget, target)
    }
  } finally {
    await rm(tempTarget, { force: true }).catch(() => undefined)
  }
}

async function downloadPayload(options: {
  readonly url: string
  readonly destPath: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: { receivedBytes: number; totalBytes: number | null }) => void
}): Promise<{ bytes: number; sha512: string }> {
  const fetchImpl = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(options.url, { redirect: 'follow', signal: options.signal })
  } catch (error) {
    options.signal?.throwIfAborted()
    throw new CliOperationError(502, 'CLI_DOWNLOAD_FAILED', errorMessage(error))
  }
  if (!response.ok || !response.body) {
    throw new CliOperationError(502, 'CLI_DOWNLOAD_FAILED', `payload HTTP ${response.status}`)
  }
  const contentLength = Number(response.headers.get('content-length'))
  const totalBytes = Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : null
  if (totalBytes !== null && totalBytes > MAX_RELEASE_BYTES) {
    throw new CliOperationError(502, 'CLI_DOWNLOAD_FAILED', 'release payload is implausibly large')
  }

  const hash = createHash('sha512')
  let bytes = 0
  let lastReport = 0
  const hasher = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength
      hash.update(chunk)
      const now = Date.now()
      if (now - lastReport >= 120) {
        lastReport = now
        options.onProgress?.({ receivedBytes: bytes, totalBytes })
      }
      callback(null, chunk)
    },
  })
  try {
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      hasher,
      createWriteStream(options.destPath, { mode: 0o600 }),
      { signal: options.signal },
    )
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new CliOperationError(502, 'CLI_DOWNLOAD_FAILED', errorMessage(error))
  }
  if (bytes > MAX_RELEASE_BYTES) {
    throw new CliOperationError(502, 'CLI_DOWNLOAD_FAILED', 'release payload is implausibly large')
  }
  options.onProgress?.({ receivedBytes: bytes, totalBytes: totalBytes ?? bytes })
  return { bytes, sha512: hash.digest('hex') }
}

export function verifySha512(expectedHex: string, actualHex: string): boolean {
  try {
    const expected = Buffer.from(expectedHex, 'hex')
    const actual = Buffer.from(actualHex, 'hex')
    return expected.length === actual.length && expected.length === 64 && timingSafeEqual(expected, actual)
  } catch {
    return false
  }
}

export interface TarEntry {
  readonly name: string
  readonly size: number
  readonly type: string
  readonly dataOffset: number
}

/** Decode one 512-byte ustar header; null marks the end-of-archive zero block. */
export function parseTarHeader(block: Buffer, offset = 0): TarEntry | null {
  if (block.length < 512) return null
  let allZero = true
  for (let index = 0; index < 512; index += 1) {
    if (block[index] !== 0) {
      allZero = false
      break
    }
  }
  if (allZero) return null
  const name = readTarString(block, 0, 100)
  const prefix = readTarString(block, 345, 155)
  const size = parseTarOctal(block.subarray(124, 136))
  const type = String.fromCharCode(block[156] ?? 0)
  const fullName = prefix ? `${prefix}/${name}` : name
  return { name: fullName, size, type, dataOffset: offset + 512 }
}

function readTarString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8').trim()
}

function parseTarOctal(slice: Buffer): number {
  const text = slice.toString('ascii').replace(/\0.*$/, '').trim()
  if (text === '') return 0
  const value = Number.parseInt(text, 8)
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/**
 * Stream one member out of a .tar.gz into `destPath`.
 *
 * The payload is decompressed to a staging file first (disk, not memory: the
 * native binary is hundreds of MB), then only the requested member's bytes are
 * copied. Path traversal is impossible because the member is selected by name.
 */
export async function extractTarGzMember(options: {
  readonly archivePath: string
  readonly member: string
  readonly destPath: string
  readonly signal?: AbortSignal
}): Promise<void> {
  const tarPath = `${options.archivePath}.tar`
  try {
    await pipeline(
      createReadStream(options.archivePath),
      createGunzip(),
      createWriteStream(tarPath, { mode: 0o600 }),
      { signal: options.signal },
    )
    const entry = await findTarEntry(tarPath, options.member)
    if (!entry) throw new CliOperationError(502, 'CLI_EXTRACT_FAILED', `archive has no ${options.member} member`)
    if (entry.size <= 0) throw new CliOperationError(502, 'CLI_EXTRACT_FAILED', 'archive member is empty')
    await pipeline(
      createReadStream(tarPath, { start: entry.dataOffset, end: entry.dataOffset + entry.size - 1 }),
      createWriteStream(options.destPath, { mode: 0o755 }),
      { signal: options.signal },
    )
  } catch (error) {
    if (options.signal?.aborted) throw error
    if (error instanceof CliOperationError) throw error
    throw new CliOperationError(502, 'CLI_EXTRACT_FAILED', errorMessage(error))
  } finally {
    await rm(tarPath, { force: true }).catch(() => undefined)
  }
}

async function findTarEntry(tarPath: string, member: string): Promise<TarEntry | null> {
  const handle = await open(tarPath, 'r')
  try {
    const header = Buffer.alloc(512)
    let offset = 0
    let pendingLongName: string | null = null
    for (;;) {
      const { bytesRead } = await handle.read(header, 0, 512, offset)
      if (bytesRead < 512) return null
      const entry = parseTarHeader(header, offset)
      if (!entry) return null
      const blockSize = 512 + Math.ceil(entry.size / 512) * 512
      if (entry.type === 'L') {
        // GNU long name: the member name is the entry body.
        const nameBuffer = Buffer.alloc(entry.size)
        await handle.read(nameBuffer, 0, entry.size, entry.dataOffset)
        pendingLongName = nameBuffer.toString('utf8').replace(/\0.*$/, '')
        offset += blockSize
        continue
      }
      const name = pendingLongName ?? entry.name
      pendingLongName = null
      if (entry.type === '0' || entry.type === '\0' || entry.type === '') {
        const base = name.replace(/^\.\//, '')
        if (base === member || base.endsWith(`/${member}`)) return { ...entry, name: base }
      }
      offset += blockSize
    }
  } finally {
    await handle.close()
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
