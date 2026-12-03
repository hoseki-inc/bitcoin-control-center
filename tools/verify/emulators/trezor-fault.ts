export const TREZOR_FAULTS = [
  'ok',
  'suite-cancel',
  'suite-deny',
  'suite-down',
  'bad-sig',
  'no-xpub',
  'missing-path',
  'invalid-path',
] as const

export type TrezorFault = (typeof TREZOR_FAULTS)[number]

export function isTrezorFault(value: string): value is TrezorFault {
  return TREZOR_FAULTS.some((candidate) => candidate === value)
}

export const TREZOR_QUARANTINE_REASONS = ['cancel-failed', 'unknown-screen'] as const
export type TrezorQuarantineReason = (typeof TREZOR_QUARANTINE_REASONS)[number]

export interface TrezorQuarantineState {
  generation: number
  reason: TrezorQuarantineReason
  detail: string
}

export interface TrezorFaultResponse {
  error: string
  code?: string
}

export function faultErrorForCall(fault: TrezorFault): TrezorFaultResponse | null {
  switch (fault) {
    case 'suite-cancel':
      return { error: 'Action cancelled in Trezor Suite', code: 'Method_Cancel' }
    case 'suite-deny':
      return { error: 'Permissions not granted', code: 'Method_PermissionsNotGranted' }
    case 'suite-down':
      return { error: 'popup-blocked', code: 'Handshake_Error' }
    case 'ok':
    case 'bad-sig':
    case 'no-xpub':
    case 'missing-path':
    case 'invalid-path':
      return null
  }
}

export function corruptSignatureBase64(signature: string): string {
  const bytes = Buffer.from(signature, 'base64')
  if (bytes.length === 0) {
    return Buffer.alloc(65, 0xaa).toString('base64')
  }
  const mutated = Buffer.from(bytes)
  const last = mutated.length - 1
  mutated[last] = (mutated[last] ?? 0) ^ 0xff
  return mutated.toString('base64')
}
