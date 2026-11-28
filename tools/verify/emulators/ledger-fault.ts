import { Err, Ok, type Result } from '@hoseki/packages/result'

export const LEDGER_FAULTS = ['ok', 'locked', 'wrong-app', 'bad-sig'] as const
export type LedgerFault = (typeof LEDGER_FAULTS)[number]

export const QUARANTINE_REASONS = ['continuation-lost', 'abandoned-screen', 'upstream-uncertain'] as const
export type QuarantineReason = (typeof QUARANTINE_REASONS)[number]

export const SW_OK = 0x9000
export const SW_REJECTED = 0x6985
export const SW_INTERRUPT = 0xe000
export const SW_LOCKED = 0x5515
export const SW_WRONG_APP = 0x6d00

export const SW_LOCKED_BUF = Buffer.from([0x55, 0x15])
export const SW_WRONG_APP_BUF = Buffer.from([0x6d, 0x00])

export const isLedgerFault = (value: string | undefined): value is LedgerFault =>
  LEDGER_FAULTS.some((mode) => mode === value)

/** True for app-bitcoin-new SIGN_MESSAGE (`E1 10 ...`). */
export const isSignMessageApdu = (apdu: Buffer): boolean => apdu.length >= 4 && apdu[0] === 0xe1 && apdu[1] === 0x10

export const isValidContinuationApdu = (apdu: Buffer): boolean =>
  apdu.length >= 5 &&
  apdu[0] === 0xf8 &&
  apdu[1] === 0x01 &&
  apdu[2] === 0x00 &&
  apdu[3] === 0x00 &&
  apdu.length === 5 + (apdu[4] ?? -1)

export function mutateBadSignature(answer: Buffer): Result<Buffer, string> {
  const sw = answer.length >= 2 ? answer.readUInt16BE(answer.length - 2) : 0
  const header = answer[0]
  const r = answer.subarray(1, 33)
  const s = answer.subarray(33, 65)
  const hasNonZero = (buf: Buffer): boolean => buf.some((byte) => byte !== 0)
  if (answer.length !== 67 || sw !== SW_OK || (header !== 31 && header !== 32) || !hasNonZero(r) || !hasNonZero(s)) {
    return Err(
      `bad-sig expected 67-byte compact signature (header 31..32, non-zero r/s, SW 9000); got len=${answer.length} header=${header ?? 'none'} sw=${sw.toString(16).padStart(4, '0')}`,
    )
  }
  const mutated = Buffer.from(answer)
  const lastS = mutated[64] ?? 0
  mutated[64] = lastS ^ 0x01
  if (!hasNonZero(mutated.subarray(33, 65))) {
    mutated[64] = lastS ^ 0x02
  }
  return Ok(mutated)
}
