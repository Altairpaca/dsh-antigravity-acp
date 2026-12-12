import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { gzipSync as gzip } from 'node:zlib'
import type { CliManifest } from '../../src/host/cli-install.ts'

export const NO_BROWSER_URL = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com&code_challenge=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz'

export const VALID_MANIFEST = {
  version: '9.9.9',
  url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/9.9.9/linux-x64/cli_linux_x64.tar.gz',
  sha512: 'a'.repeat(128),
}

export function tarHeader(name: string, size: number): Buffer {
  const block = Buffer.alloc(512)
  block.write(name, 0, 100, 'utf8')
  block.write('0000644\0', 100)
  block.write('0000000\0', 108)
  block.write('0000000\0', 116)
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124)
  block.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136)
  block.write('        ', 148)
  block.write('0', 156)
  block.write('ustar\0', 257)
  block.write('00', 263)
  let checksum = 0
  for (const byte of block) checksum += byte
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148)
  return block
}

/** Build a real ustar + gzip payload containing exactly the given members. */
export function tarGz(files: Record<string, string>): Buffer {
  const chunks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const payload = Buffer.from(content, 'utf8')
    chunks.push(tarHeader(name, payload.byteLength), payload)
    const pad = (512 - (payload.byteLength % 512)) % 512
    if (pad) chunks.push(Buffer.alloc(pad))
  }
  chunks.push(Buffer.alloc(1024))
  return gzip(Buffer.concat(chunks))
}

export function sha512(buffer: Buffer): string {
  return createHash('sha512').update(buffer).digest('hex')
}

/** Fake fetch serving one manifest plus one release payload. */
export function releaseFetch(
  payload: Buffer,
  manifest: Record<string, unknown>,
  options: { readonly platformId?: string; readonly contentLength?: number } = {},
): typeof fetch {
  const platformId = options.platformId ?? 'linux_amd64'
  return async input => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith(`/manifests/${platformId}.json`)) return Response.json(manifest)
    if (url === manifest.url) {
      return new Response(payload, {
        headers: { 'content-length': String(options.contentLength ?? payload.byteLength) },
      })
    }
    return new Response('missing', { status: 404 })
  }
}

export function manifestFor(tarGzPayload: Buffer, url = VALID_MANIFEST.url): CliManifest {
  return { version: '9.9.9', url, sha512: sha512(tarGzPayload) }
}

export interface FakeChild {
  readonly stdin: PassThrough & { end(): void }
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  terminate(): void
  waitForExit(): Promise<boolean>
  emitStdout(text: string): void
  emitStderr(text: string): void
  exit(code: number): void
  readonly stdinText: () => string
  readonly terminated: () => boolean
}

export function fakeChild(): FakeChild {
  const stdinChunks: string[] = []
  const stdin = new PassThrough()
  stdin.on('data', chunk => stdinChunks.push(String(chunk)))
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let settle: (value: { exitCode: number | null; signal: NodeJS.Signals | null }) => void = () => {}
  const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolve => { settle = resolve })
  let terminated = false
  return {
    stdin,
    stdout,
    stderr,
    done,
    terminate() { terminated = true },
    async waitForExit() { return true },
    emitStdout(text: string) { stdout.emit('data', Buffer.from(text)) },
    emitStderr(text: string) { stderr.emit('data', Buffer.from(text)) },
    exit(code: number) {
      stdout.end()
      stderr.end()
      settle({ exitCode: code, signal: null })
    },
    stdinText: () => stdinChunks.join(''),
    terminated: () => terminated,
  }
}

export interface ScriptedRuntime {
  readonly runtime: {
    resolveExecutable(path: string): Promise<string>
    spawn(spec: { argv: string[]; cwd: string; stdio: unknown; graceMs?: number }): FakeChild
  }
  readonly children: FakeChild[]
  readonly argv: string[][]
}

/**
 * A CLI runtime that answers `--version` and `login --status` immediately and
 * leaves `login --no-browser` to the test (the flow writes the sign-in URL).
 */
export function scriptedRuntime(input: {
  readonly version?: string
  readonly signedIn?: { account?: string; method?: string } | false
  readonly resolvedPath?: (path: string) => string
}): ScriptedRuntime {
  const children: FakeChild[] = []
  const argv: string[][] = []
  return {
    children,
    argv,
    runtime: {
      async resolveExecutable(path: string) {
        return input.resolvedPath ? input.resolvedPath(path) : path
      },
      spawn(spec) {
        children.push(fakeChild())
        argv.push([...spec.argv])
        const child = children.at(-1)!
        const args = spec.argv.slice(1)
        setImmediate(() => {
          if (args[0] === '--version' && args.length === 1) {
            child.emitStdout(`${input.version ?? '1.5.29'}\n`)
            child.exit(0)
            return
          }
          if (args[0] === 'login' && args[1] === '--status') {
            if (input.signedIn === false) {
              child.emitStdout('Not signed in\n')
              child.exit(1)
            } else {
              child.emitStdout(`Signed in as ${input.signedIn?.account ?? 'user@example.com'} (${input.signedIn?.method ?? 'Google OAuth'}).\n`)
              child.exit(0)
            }
          }
        })
        return child
      },
    },
  }
}
