import assert from 'node:assert/strict'
import { Verifier } from 'bip322-js'

export interface SignatureOracleInput {
  address: string
  message: string
  signature: string
  otherKeyAddress: string
}

export function formatSentinelSignedMessage(messageId: string, messageText: string): string {
  const suffix = messageId.split('_').at(-1)
  assert.ok(suffix !== undefined && suffix !== '', `Invalid signed-message ID: ${messageId}`)
  return `${messageText} ID=${suffix}`
}

export function verifyStoredSignatureOracle(input: SignatureOracleInput): void {
  const { address, message, signature, otherKeyAddress } = input
  assert.ok(address.trim() !== '', 'Signature oracle requires a non-empty bound address')
  assert.ok(message.trim() !== '', 'Signature oracle requires a non-empty stored message')
  assert.ok(signature.trim() !== '', 'Signature oracle requires a non-empty stored signature')
  assert.notEqual(
    otherKeyAddress,
    address,
    'Signature oracle otherKeyAddress must differ from the bound signing address',
  )

  const valid = Verifier.verifySignature(address, message, signature, false)
  assert.equal(valid, true, `Stored signature failed BIP-322 verification against bound address ${address}`)

  const alteredMessage = `${message} (altered)`
  const alteredValid = Verifier.verifySignature(address, alteredMessage, signature, false)
  assert.equal(alteredValid, false, 'Stored signature unexpectedly verified against an altered message')

  const otherKeyValid = Verifier.verifySignature(otherKeyAddress, message, signature, false)
  assert.equal(
    otherKeyValid,
    false,
    `Stored signature unexpectedly verified against another key's address (${otherKeyAddress})`,
  )
}
