import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DEFAULT_CONFIG, snapshotConfig } from '../src/host/config.ts'
import { NativeAcpSession } from '../src/host/native-session.ts'
import { createMockSubprocessRuntime } from './helpers/fake-dsh.ts'

const WINDOW = 1_048_576

async function finalUsageFor(prompt: string): Promise<Record<string, number>> {
  const runtime = createMockSubprocessRuntime()
  const config = snapshotConfig({ ...DEFAULT_CONFIG, binaryPath: 'mock-agy' })
  const session = await NativeAcpSession.start({ runtime, config, agent: undefined, cwd: process.cwd() })
  try {
    const usages: Array<Record<string, number>> = []
    for await (const chunk of session.prompt(prompt)) {
      if (chunk.type === 'usage') usages.push(chunk.usage as unknown as Record<string, number>)
    }
    assert.ok(usages.length > 0, 'expected at least one usage sample')
    return usages.at(-1)!
  } finally {
    await session.close()
  }
}

describe('P1: context pressure reporting for cumulative ACP usage', () => {
  it('reports agy usage_update occupancy, never the cumulative cache totals', async () => {
    const usage = await finalUsageFor('[USAGE_AGGREGATE] turn')
    assert.equal(usage.inputTokens, 5_000)
    assert.equal(usage.outputTokens, 0)
    assert.equal(usage.totalTokens, 5_000)
    assert.equal(usage.cacheReadTokens, undefined)
    assert.equal(usage.cacheWriteTokens, undefined)
  })

  it('clamps a cumulative prompt total to the window when no usage_update arrived', async () => {
    const usage = await finalUsageFor('[USAGE_NO_UPDATE] turn')
    assert.equal(usage.inputTokens, WINDOW)
    assert.equal(usage.totalTokens, WINDOW)
    assert.equal(usage.cacheReadTokens, undefined)
  })
})
