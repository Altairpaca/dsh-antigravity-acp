import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { contextReadingOf, formatTokens, type ContextRow } from '../src/client/context-reading.ts'

/**
 * The Antigravity context meter's arithmetic.
 *
 * The user-visible bug was never one wrong number: it was that the figure the
 * ring reported could not be reconciled with the parts printed under it, and
 * that the figure itself could exceed the window (an observed 2.4M against a
 * 1.05M window, rendered as "100%"). These tests pin the two invariants that
 * make the panel trustworthy, plus the residual bucket that carries everything
 * agy counts and DSH cannot see.
 */

const sum = (rows: readonly ContextRow[]): number => rows.reduce((acc, row) => acc + row.tokens, 0)

describe('contextReadingOf: one self-consistent reading', () => {
  it('splits a provider total into DSH parts plus the agy-only residual', () => {
    // Real shape from a live session: DSH sees ~14k of a 402k agy occupancy.
    const reading = contextReadingOf(
      { contextWindow: 1_048_576, pressureTokens: 402_090 },
      { systemTokens: 2_430, toolsTokens: 800, messageTokens: 11_229 },
    )
    assert.ok(reading)
    assert.equal(reading.used, 402_090)
    assert.equal(reading.window, 1_048_576)
    assert.equal(reading.total, 402_090)
    assert.equal(reading.percent, 38)
    assert.equal(sum(reading.rows), reading.total)
    assert.deepEqual(reading.rows.map(row => row.key), ['messages', 'tools', 'system', 'builtin'])
    assert.equal(reading.rows.find(row => row.key === 'builtin')?.tokens, 402_090 - 14_459)
  })

  it('clamps an occupancy above the window instead of printing >100%', () => {
    // agy reported 2,396,197 against a 1,048,576 window on a live session.
    const reading = contextReadingOf(
      { contextWindow: 1_048_576, pressureTokens: 2_396_197 },
      { systemTokens: 12_371, toolsTokens: 0, messageTokens: 7_052 },
    )
    assert.ok(reading)
    assert.equal(reading.used, 1_048_576)
    assert.equal(reading.total, 1_048_576)
    assert.equal(reading.percent, 100)
    assert.equal(sum(reading.rows), reading.total)
  })

  it('never reports fewer tokens than the DSH surface it can see', () => {
    // A heuristic may price the surface ABOVE what the provider counted; the
    // parts must not disappear just to keep the provider number.
    const reading = contextReadingOf(
      { contextWindow: 100_000, pressureTokens: 1_000 },
      { systemTokens: 20_000, toolsTokens: 10_000, messageTokens: 15_000 },
    )
    assert.ok(reading)
    assert.equal(reading.total, 45_000)
    assert.equal(reading.percent, 45)
    assert.equal(reading.rows.find(row => row.key === 'builtin')?.tokens, 0)
    assert.equal(sum(reading.rows), reading.total)
  })

  it('scales a surface larger than the window into it, keeping the sum equal', () => {
    const reading = contextReadingOf(
      { contextWindow: 10_000, pressureTokens: 500 },
      { systemTokens: 20_000, toolsTokens: 10_000, messageTokens: 15_000 },
    )
    assert.ok(reading)
    // Rounding the scaled parts can lose a token or two; what must hold is
    // that the window is never exceeded, the parts sum to the total, and the
    // reading is a full one.
    assert.ok(reading.total <= 10_000 && reading.total >= 9_990, `total ${reading.total}`)
    assert.equal(reading.percent, 100)
    assert.equal(sum(reading.rows), reading.total)
    assert.ok(reading.rows.every(row => row.tokens >= 0))
  })

  it('requires a window: without one the meter has nothing to be a percentage of', () => {
    assert.equal(contextReadingOf({ pressureTokens: 1_000 }, { messageTokens: 1 }), undefined)
    assert.equal(contextReadingOf({ contextWindow: 0, pressureTokens: 1_000 }, undefined), undefined)
    assert.equal(contextReadingOf(undefined, undefined), undefined)
  })

  it('survives a missing or malformed breakdown', () => {
    const reading = contextReadingOf({ contextWindow: 1_000, pressureTokens: 250 }, undefined)
    assert.ok(reading)
    assert.equal(reading.total, 250)
    assert.equal(reading.percent, 25)
    assert.equal(reading.rows.find(row => row.key === 'builtin')?.tokens, 250)

    const malformed = contextReadingOf(
      { contextWindow: 1_000, pressureTokens: 250 },
      { systemTokens: 'nope', toolsTokens: -5, messageTokens: Number.NaN },
    )
    assert.ok(malformed)
    assert.equal(malformed.total, 250)
  })

  it('formats counts the way the native meter does', () => {
    assert.equal(formatTokens(0), '0')
    assert.equal(formatTokens(999), '999')
    assert.equal(formatTokens(1_500), '1.5K')
    assert.equal(formatTokens(402_090), '402K')
    assert.equal(formatTokens(1_048_576), '1.05M')
  })
})
