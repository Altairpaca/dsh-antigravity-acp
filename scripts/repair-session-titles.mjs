#!/usr/bin/env node
/**
 * Repair Antigravity provider `session/title` records written before the fix.
 *
 * DSH 0.3.0-rc.4 strictly admits stored V4 session logs: a `session/title`
 * whose `source.kind` is not `user` must cite distinct earlier human
 * `user/message` seqs in `messageSeqs`. The Antigravity plugin used to append
 * provider titles with `messageSeqs: []`, which makes the conversation refuse
 * to load ("stored session is corrupt: session/title messageSeqs must be empty
 * exactly for a user title").
 *
 * DSH stores a zstd session log as a container of independently compressed
 * frames (the first frame is exactly the header line). This script preserves
 * every untouched frame byte-for-byte and only recompresses frames whose
 * lines changed, keeping the on-disk container valid for DSH's readers.
 *
 * Usage:
 *   node scripts/repair-session-titles.mjs                 # dry run
 *   node scripts/repair-session-titles.mjs --apply         # backup + rewrite
 *   node scripts/repair-session-titles.mjs --root <dir> --backup <dir>
 *
 * Original files are copied to --backup (default /tmp/dsh-title-repair-<time>)
 * before an atomic rewrite. Restore by copying them back.
 */
import { copyFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}
const apply = process.argv.includes('--apply')
const root = arg('--root', join(homedir(), '.dsh', 'sessions'))
const backupDir = arg('--backup', join(tmpdir(), `dsh-title-repair-${new Date().toISOString().replace(/[-:.TZ]/g, '')}`))

function findLogs(dir, depth = 0, out = []) {
  if (depth > 4) return out
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) findLogs(full, depth + 1, out)
    else if (/^session\.v4\.jsonl(\.zstd)?$/.test(entry.name)) out.push(full)
  }
  return out
}

/** Structural frame scan matching DSH's concatenated-frame container. */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) throw new Error(`incomplete zstd frame header at byte ${start}`)
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error(`reserved zstd frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (offset > buffer.length) throw new Error(`incomplete zstd frame header at byte ${start}`)
    for (;;) {
      if (buffer.length - offset < 3) throw new Error(`incomplete zstd block at byte ${offset}`)
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error(`reserved zstd block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) throw new Error(`incomplete zstd block at byte ${offset}`)
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) throw new Error(`incomplete zstd checksum at byte ${offset}`)
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

function hasText(content) {
  if (typeof content === 'string') return content.trim().length > 0
  if (!Array.isArray(content)) return false
  return content.some(block => block && typeof block === 'object'
    && block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
}

const files = findLogs(root).sort()
let scanned = 0
let changedFiles = 0
let repairedEvents = 0
let userFallbackEvents = 0
const report = []

for (const file of files) {
  const compressed = file.endsWith('.zstd')
  const raw = readFileSync(file)
  let groups
  try {
    if (compressed) {
      const frames = scanZstdFrames(raw)
      if (frames.length === 0) throw new Error('no zstd frames')
      groups = frames.map(frame => {
        const frameBytes = raw.subarray(frame.start, frame.end)
        const text = zstdDecompressSync(frameBytes).toString('utf8')
        return { original: frameBytes, lines: text.split('\n') }
      })
    } else {
      groups = [{ original: raw, lines: raw.toString('utf8').split('\n') }]
    }
  } catch (error) {
    report.push(`skip (cannot decode) ${file}: ${error.message}`)
    continue
  }
  scanned += 1
  const entries = []
  let parseable = true
  for (let g = 0; g < groups.length; g += 1) {
    for (let i = 0; i < groups[g].lines.length; i += 1) {
      const line = groups[g].lines[i]
      if (line.trim() === '') continue
      try { entries.push({ g, i, event: JSON.parse(line) }) } catch { parseable = false; break }
    }
    if (!parseable) break
  }
  if (!parseable) {
    report.push(`skip (unparsable JSON line) ${file}`)
    continue
  }

  const events = entries.map(entry => entry.event).filter(event => event && typeof event === 'object')
  const humanSeqsBefore = (seq) => events
    .filter(event => event.type === 'user/message'
      && typeof event.seq === 'number' && event.seq < seq
      && event.data && event.data.source && event.data.source.kind === 'user'
      && hasText(event.data.content))
    .map(event => event.seq)

  const dirty = new Set()
  const titles = []
  for (const entry of entries) {
    const event = entry.event
    if (!event || event.type !== 'session/title') continue
    const data = event.data
    if (!data || typeof data !== 'object') continue
    if (!Array.isArray(data.messageSeqs) || !data.source || typeof data.source !== 'object') continue
    if (data.source.kind === 'user' || data.messageSeqs.length > 0) continue
    const candidates = humanSeqsBefore(event.seq)
    let next
    if (candidates.length > 0) {
      next = { ...data, messageSeqs: candidates }
      repairedEvents += 1
    } else {
      // No human message exists in this log (a DSH subagent session starts from
      // an agent-message). The only format-valid title with no human reference
      // is an explicit user title: cite none and pin the title text as user.
      next = { ...data, messageSeqs: [], source: { kind: 'user' } }
      userFallbackEvents += 1
    }
    titles.push({ seq: event.seq, before: data.messageSeqs, after: next.messageSeqs, from: data.source.kind, to: next.source.kind })
    groups[entry.g].lines[entry.i] = JSON.stringify({ ...event, data: next })
    dirty.add(entry.g)
  }
  if (titles.length === 0) continue
  changedFiles += 1
  report.push(file)
  for (const title of titles) {
    report.push(`  seq ${title.seq}: ${title.from} [${title.before.join(',')}] -> ${title.to} [${title.after.join(',')}]`)
  }
  if (!apply) continue
  const backup = join(backupDir, relative(root, file))
  mkdirSync(join(backup, '..'), { recursive: true })
  copyFileSync(file, backup)
  const mode = statSync(file).mode & 0o777
  let nextRaw
  if (compressed) {
    const parts = groups.map((group, g) => {
      if (!dirty.has(g)) return group.original
      const text = group.lines.join('\n')
      return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
    })
    nextRaw = Buffer.concat(parts)
  } else {
    nextRaw = Buffer.from(groups[0].lines.join('\n'), 'utf8')
  }
  const temp = `${file}.repair-${process.pid}.tmp`
  writeFileSync(temp, nextRaw, { mode })
  chmodSync(temp, mode)
  renameSync(temp, file)
}

console.log(`scanned ${scanned} session log(s); ${changedFiles} need repair; ${repairedEvents} provider title(s) cite human messages${userFallbackEvents ? `; ${userFallbackEvents} subagent title(s) become user titles` : ''}`)
for (const line of report) console.log(line)
if (!apply && changedFiles > 0) console.log('dry run only; rerun with --apply to rewrite (originals backed up under ' + backupDir + ')')
if (apply && changedFiles > 0) console.log('originals backed up under ' + backupDir)
