import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { TREZOR_FAULTS, corruptSignatureBase64, faultErrorForCall } from './trezor-fault'

describe('trezor-fault', () => {
  it('maps pre-call Suite faults to the exact Connect error codes trezor-service maps', () => {
    assert.equal(faultErrorForCall('ok'), null)
    assert.equal(faultErrorForCall('suite-cancel')?.code, 'Method_Cancel')
    assert.equal(faultErrorForCall('suite-deny')?.code, 'Method_PermissionsNotGranted')
    assert.deepEqual(faultErrorForCall('suite-down'), { error: 'popup-blocked', code: 'Handshake_Error' })
    assert.equal(faultErrorForCall('bad-sig'), null)
    assert.equal(faultErrorForCall('no-xpub'), null)
    assert.equal(faultErrorForCall('missing-path'), null)
    assert.equal(faultErrorForCall('invalid-path'), null)
    assert.equal(TREZOR_FAULTS.length, 8)
  })

  it('corrupts a base64 signature deterministically without changing its byte length', () => {
    const valid = Buffer.alloc(65, 0x11).toString('base64')
    const corrupted = corruptSignatureBase64(valid)
    assert.notEqual(corrupted, valid)
    assert.equal(Buffer.from(corrupted, 'base64').length, 65)
    assert.equal(Buffer.from(corruptSignatureBase64(''), 'base64').length, 65)
  })
})
