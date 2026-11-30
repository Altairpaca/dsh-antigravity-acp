import assert from 'node:assert/strict'
import test from 'node:test'
import { isLocalDeployment } from '../src/host/deployment.js'

function context(host) {
  return { get: name => name === 'webServer' && host !== undefined ? { host } : undefined }
}

test('treats an in-process Host and loopback listeners as local', () => {
  assert.equal(isLocalDeployment(context()), true)
  for (const host of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isLocalDeployment(context(host)), true, host)
  }
})

test('rejects non-loopback listener addresses', () => {
  for (const host of ['192.0.2.20', '10.0.0.2', '::2', '::ffff:192.0.2.20', '0.0.0.0']) {
    assert.equal(isLocalDeployment(context(host)), false, host)
  }
})
