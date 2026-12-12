import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/**
 * Official release channel used by https://antigravity.google/cli/install.sh:
 * one JSON manifest per platform, each carrying the download URL and the
 * sha512 of that exact payload. We deliberately do not pipe a remote shell
 * script into bash; the plugin speaks to the same endpoint directly.
 */
export const CLI_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'

export interface CliPlatformProbe {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly android?: boolean
  readonly musl?: boolean
}

/** Alpine/Termux style musl userland, where Google publishes a separate build. */
export function detectMusl(): boolean {
  return (
    existsSync('/lib/libc.musl-x86_64.so.1')
    || existsSync('/lib/libc.musl-aarch64.so.1')
    || existsSync('/lib/ld-musl-x86_64.so.1')
    || existsSync('/lib/ld-musl-aarch64.so.1')
  )
}

/** Termux and other Android userlands need the Bionic build. */
export function detectAndroid(): boolean {
  if (process.env.ANDROID_ROOT) return true
  if (process.env.PREFIX?.includes('com.termux')) return true
  return existsSync('/system/bin/app_process')
}

/**
 * Map the running host onto an official manifest key (`linux_amd64`, …).
 * Returns null for platforms Google does not publish a CLI build for.
 */
export function detectCliPlatform(probe: CliPlatformProbe = {}): string | null {
  const platform = probe.platform ?? process.platform
  const arch = normalizeArch(probe.arch ?? process.arch)
  if (!arch) return null
  if (platform === 'darwin') return `darwin_${arch}`
  if (platform === 'win32') return `windows_${arch}`
  if (platform === 'linux') {
    if (probe.android ?? detectAndroid()) return `android_${arch}`
    if (probe.musl ?? detectMusl()) return `linux_${arch}_musl`
    return `linux_${arch}`
  }
  return null
}

function normalizeArch(raw: string): 'amd64' | 'arm64' | null {
  if (raw === 'x64' || raw === 'amd64' || raw === 'x86_64') return 'amd64'
  if (raw === 'arm64' || raw === 'aarch64') return 'arm64'
  return null
}

export function cliManifestUrl(platformId: string): string {
  return `${CLI_MANIFEST_BASE}/manifests/${platformId}.json`
}

/** Default location used by Google's own installer for this OS. */
export function defaultCliTarget(input: {
  readonly platform?: NodeJS.Platform
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
} = {}): string {
  const platform = input.platform ?? process.platform
  const home = input.home ?? homedir()
  const env = input.env ?? process.env
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    return join(local, 'agy', 'bin', 'agy.exe')
  }
  return join(home, '.local', 'bin', 'agy')
}

/**
 * Where an install would write right now.
 *
 * Updating the exact file the configured `binaryPath` resolves to is the only
 * choice that takes effect, so an existing install wins. A fresh install goes
 * to the same place Google's installer uses.
 */
export function resolveCliTarget(input: {
  readonly resolvedPath: string | null
  readonly platform?: NodeJS.Platform
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
}): string {
  const resolved = input.resolvedPath?.trim()
  if (resolved && isAbsolute(resolved) && existsSync(resolved)) return resolved
  return defaultCliTarget(input)
}

/**
 * Compare two dotted numeric versions. Returns null when either side is not a
 * plain release version (the caller then reports "unknown" instead of guessing).
 */
export function compareVersions(left: string | null | undefined, right: string | null | undefined): number | null {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return null
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

export function parseVersion(value: string | null | undefined): number[] | null {
  const match = /^v?(\d+(?:\.\d+){0,3})(?:[-+][0-9A-Za-z.-]+)?$/.exec(value?.trim() ?? '')
  if (!match) return null
  return match[1]!.split('.').map(part => Number(part))
}
