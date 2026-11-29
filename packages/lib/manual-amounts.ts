import { Err, Ok, type Result } from '@hoseki/packages/result'
import Decimal from 'decimal.js'

export const MAX_MANUAL_BTC = 21_000_000
export const MAX_MANUAL_SATS = 2_100_000_000_000_000n

const MAX_WIRE_SATS_LENGTH = 16
const MAX_BTC_INPUT_LENGTH = 64
const MAX_BTC_EXPONENT_MAGNITUDE = 128
const MAX_BTC_DECIMAL_PLACES = 8
const SATS_PER_BTC = 100_000_000

const CANONICAL_SATS_RE = /^(?:0|[1-9]\d*)$/
const BTC_INPUT_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE]([+-]?\d+))?$/

export const MANUAL_BALANCE_ERROR = 'Enter a balance from 0 to 21,000,000 BTC'
export const MANUAL_TRANSACTION_ERROR = 'Enter an amount above 0, up to 21,000,000 BTC'

function parseWireSats(raw: string, allowZero: boolean): Result<bigint, Error> {
  const message = allowZero ? MANUAL_BALANCE_ERROR : MANUAL_TRANSACTION_ERROR
  if (raw.length === 0 || raw.length > MAX_WIRE_SATS_LENGTH || !CANONICAL_SATS_RE.test(raw)) {
    return Err(new Error(message))
  }
  const sats = BigInt(raw)
  if (sats > MAX_MANUAL_SATS || (!allowZero && sats <= 0n)) {
    return Err(new Error(message))
  }
  return Ok(sats)
}

function parseBtcInput(raw: string, allowZero: boolean): Result<bigint, Error> {
  const message = allowZero ? MANUAL_BALANCE_ERROR : MANUAL_TRANSACTION_ERROR
  if (raw.length > MAX_BTC_INPUT_LENGTH) {
    return Err(new Error(message))
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return Err(new Error(message))
  }
  const match = BTC_INPUT_RE.exec(trimmed)
  if (!match) {
    return Err(new Error(message))
  }
  const exponentPart = match[1]
  if (exponentPart !== undefined) {
    const exponent = Number(exponentPart)
    if (!Number.isFinite(exponent) || Math.abs(exponent) > MAX_BTC_EXPONENT_MAGNITUDE) {
      return Err(new Error(message))
    }
  }
  const value = new Decimal(trimmed)
  if (!value.isFinite() || value.gt(MAX_MANUAL_BTC)) {
    return Err(new Error(message))
  }
  if (allowZero ? value.lt(0) : value.lte(0)) {
    return Err(new Error(message))
  }
  if (value.decimalPlaces() > MAX_BTC_DECIMAL_PLACES) {
    return Err(new Error(message))
  }
  const scaled = value.mul(SATS_PER_BTC)
  if (!scaled.isInteger()) {
    return Err(new Error(message))
  }
  return parseWireSats(scaled.toFixed(0), allowZero)
}

export function parseManualBalanceSats(raw: string): Result<bigint, Error> {
  return parseWireSats(raw, true)
}

export function parseManualTransactionSats(raw: string): Result<bigint, Error> {
  return parseWireSats(raw, false)
}

export function parseManualBalanceBtcInput(raw: string): Result<bigint, Error> {
  return parseBtcInput(raw, true)
}

export function parseManualTransactionBtcInput(raw: string): Result<bigint, Error> {
  return parseBtcInput(raw, false)
}
