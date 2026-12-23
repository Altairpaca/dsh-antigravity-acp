import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import semver from 'semver'

interface Manifest {
  engines?: { dsh?: string }
  peerDependencies?: Record<string, string>
}

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Manifest
const SUPPORTED = ['0.3.0-rc.1', '0.3.0-rc.5', '0.3.0', '0.3.9', '0.4.0-alpha.1', '0.4.0-beta.1', '0.4.0', '0.4.9']
const UNSUPPORTED = ['0.2.2-rc.5', '0.5.0-alpha.1', '0.5.0']

describe('DSH compatibility manifest ranges', () => {
  it('admits the 0.3.x and 0.4.x runlines in engines.dsh, including 0.4 prereleases and stable', () => {
    const range = pkg.engines?.dsh
    assert.ok(range, 'engines.dsh must decide plugin-runtime compatibility')
    for (const version of SUPPORTED) assert.ok(semver.satisfies(version, range), `engines.dsh must accept ${version}`)
    for (const version of UNSUPPORTED) assert.ok(!semver.satisfies(version, range), `engines.dsh must reject ${version}`)
  })

  it('keeps every DSH peer range aligned with engines.dsh', () => {
    const peers = Object.entries(pkg.peerDependencies ?? {}).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    assert.ok(peers.length > 0)
    for (const [name, range] of peers) {
      for (const version of SUPPORTED) assert.ok(semver.satisfies(version, range), `${name} must accept ${version}`)
      for (const version of UNSUPPORTED) assert.ok(!semver.satisfies(version, range), `${name} must reject ${version}`)
    }
  })

  it('accepts the Cordis line shipped by both DSH 0.3 and 0.4 hosts', () => {
    const range = pkg.peerDependencies?.['@deepseek-ai/cordis']
    assert.ok(range)
    for (const version of ['4.2.1', '4.2.2-alpha.3', '4.2.2']) assert.ok(semver.satisfies(version, range), `cordis must accept ${version}`)
    assert.ok(!semver.satisfies('4.3.0', range), 'cordis must stay on the 4.2 line')
  })
})
