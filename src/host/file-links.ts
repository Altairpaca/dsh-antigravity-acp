import { fileURLToPath } from 'node:url'

/**
 * Rewrite `file://` URIs into workspace-friendly local file paths while
 * normalizing `#L10-20` line ranges to `#L10-L20`.
 */
export function rewriteFileUri(raw: string): string {
  if (!raw.startsWith('file://')) return raw
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return raw
  }
  let fsPath: string
  try {
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
      fsPath = `//${url.hostname}${decodeURIComponent(url.pathname)}`
    } else if (/^\/[A-Za-z]:\//.test(url.pathname)) {
      fsPath = decodeURIComponent(url.pathname.slice(1))
    } else {
      fsPath = fileURLToPath(new URL(`${url.protocol}//${url.host}${url.pathname}`))
    }
  } catch {
    fsPath = decodeURIComponent(url.pathname)
  }
  if (!url.hash) return fsPath
  const normalizedHash = url.hash.replace(/^#L(\d+)-(\d+)$/, '#L$1-L$2')
  return `${fsPath}${normalizedHash}`
}

const FILE_URI_IN_LINK_RE = /(!?\[[^\]]*\]\()(<)?(file:\/\/[^)\s>]+)(>)?(\))/g
const FILE_URI_AUTOLINK_RE = /<(file:\/\/[^>\s]+)>/g
const FILE_URI_REF_DEF_RE = /^(\s*\[[^\]]+\]:\s*)(<)?(file:\/\/[^\s>]+)(>)?/gm

/**
 * Streaming Markdown `file://` link rewriter that avoids corrupting fenced code
 * blocks and inline code spans across chunk boundaries.
 */
export class MarkdownFileLinkRewriter {
  private buffer = ''
  private inFence = false
  private fenceChar = ''
  private fenceLen = 0

  push(chunk: string): string {
    if (!chunk) return ''
    this.buffer += chunk
    const lastNewline = this.buffer.lastIndexOf('\n')
    if (lastNewline === -1) {
      // Hold incomplete line until newline or flush so links split across chunks rewrite intact.
      return ''
    }
    const ready = this.buffer.slice(0, lastNewline + 1)
    this.buffer = this.buffer.slice(lastNewline + 1)
    return this.rewriteLines(ready)
  }

  flush(): string {
    if (!this.buffer) return ''
    const rest = this.buffer
    this.buffer = ''
    return this.rewriteLines(rest)
  }

  private rewriteLines(text: string): string {
    const lines = text.split(/(?<=\n)/)
    const out: string[] = []
    for (const line of lines) {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
      if (fenceMatch) {
        const marker = fenceMatch[1]!
        if (!this.inFence) {
          this.inFence = true
          this.fenceChar = marker[0]!
          this.fenceLen = marker.length
        } else if (marker[0] === this.fenceChar && marker.length >= this.fenceLen) {
          this.inFence = false
          this.fenceChar = ''
          this.fenceLen = 0
        }
        out.push(line)
        continue
      }
      if (this.inFence) {
        out.push(line)
        continue
      }
      out.push(this.rewriteLineOutsideInlineCode(line))
    }
    return out.join('')
  }

  private rewriteLineOutsideInlineCode(line: string): string {
    if (!line.includes('file://')) return line
    // Split on inline backtick code spans so `file://...` inside code stays untouched.
    const parts = line.split(/(`+[^`]*`+)/g)
    for (let i = 0; i < parts.length; i += 2) {
      let segment = parts[i]!
      if (!segment.includes('file://')) continue
      segment = segment.replace(
        FILE_URI_IN_LINK_RE,
        (_m, pre: string, lt: string | undefined, uri: string, gt: string | undefined, post: string) =>
          `${pre}${lt ?? ''}${rewriteFileUri(uri)}${gt ?? ''}${post}`,
      )
      segment = segment.replace(
        FILE_URI_AUTOLINK_RE,
        (_m, uri: string) => `<${rewriteFileUri(uri)}>`,
      )
      segment = segment.replace(
        FILE_URI_REF_DEF_RE,
        (_m, pre: string, lt: string | undefined, uri: string, gt: string | undefined) =>
          `${pre}${lt ?? ''}${rewriteFileUri(uri)}${gt ?? ''}`,
      )
      parts[i] = segment
    }
    return parts.join('')
  }
}
