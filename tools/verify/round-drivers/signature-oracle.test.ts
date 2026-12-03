import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { formatSentinelSignedMessage, verifyStoredSignatureOracle } from './signature-oracle'

const SECONDARY_P2WPKH_ADDRESS = 'bc1qannfxke2tfd4l7vhepehpvt05y83v3qsf6nfkk'
const PRIMARY_P2WPKH_ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const VECTOR_MESSAGE = 'This is an example of a signed message.'
const VECTOR_SIG_BASE64 = Buffer.from(
  '28b55d7600d9e9a7e2a49155ddf3cfdb8e796c207faab833010fa41fb7828889bc47cf62348a7aaa0923c0832a589fab541e8f12eb54fb711c90e2307f0f66b194',
  'hex',
).toString('base64')

describe('verifyStoredSignatureOracle', () => {
  it('accepts a valid Trezor signature and rejects altered-message and other-key negatives', () => {
    verifyStoredSignatureOracle({
      address: SECONDARY_P2WPKH_ADDRESS,
      message: VECTOR_MESSAGE,
      signature: VECTOR_SIG_BASE64,
      otherKeyAddress: PRIMARY_P2WPKH_ADDRESS,
    })
  })

  it('rejects a signature verified against the wrong bound address', () => {
    assert.throws(() => {
      verifyStoredSignatureOracle({
        address: PRIMARY_P2WPKH_ADDRESS,
        message: VECTOR_MESSAGE,
        signature: VECTOR_SIG_BASE64,
        otherKeyAddress: SECONDARY_P2WPKH_ADDRESS,
      })
    }, /failed BIP-322 verification/)
  })

  it('rejects a corrupted signature', () => {
    const corrupted = Buffer.from(VECTOR_SIG_BASE64, 'base64')
    corrupted[10] = (corrupted[10] ?? 0) ^ 0xff
    assert.throws(() => {
      verifyStoredSignatureOracle({
        address: SECONDARY_P2WPKH_ADDRESS,
        message: VECTOR_MESSAGE,
        signature: corrupted.toString('base64'),
        otherKeyAddress: PRIMARY_P2WPKH_ADDRESS,
      })
    })
  })

  it('formats Sentinel signed messages with the ID suffix', () => {
    assert.equal(formatSentinelSignedMessage('re_msg_abc123', 'I affirm control.'), 'I affirm control. ID=abc123')
  })
})
