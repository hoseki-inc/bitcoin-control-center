import { describe, expect, it } from 'vitest'
import {
  MANUAL_BALANCE_ERROR,
  MANUAL_TRANSACTION_ERROR,
  MAX_MANUAL_BTC,
  MAX_MANUAL_SATS,
  parseManualBalanceBtcInput,
  parseManualBalanceSats,
  parseManualTransactionBtcInput,
  parseManualTransactionSats,
} from './manual-amounts'

describe('manual-amounts wire sats parsers', () => {
  it('accepts canonical wire sats within range', () => {
    expect(parseManualBalanceSats('0').unwrap()).toBe(0n)
    expect(parseManualBalanceSats('1').unwrap()).toBe(1n)
    expect(parseManualBalanceSats('2099999999999999').unwrap()).toBe(2_099_999_999_999_999n)
    expect(parseManualBalanceSats(MAX_MANUAL_SATS.toString()).unwrap()).toBe(MAX_MANUAL_SATS)

    expect(parseManualTransactionSats('1').unwrap()).toBe(1n)
    expect(parseManualTransactionSats('2099999999999999').unwrap()).toBe(2_099_999_999_999_999n)
    expect(parseManualTransactionSats(MAX_MANUAL_SATS.toString()).unwrap()).toBe(MAX_MANUAL_SATS)
  })

  it('rejects zero for transactions', () => {
    const result = parseManualTransactionSats('0')
    expect(result.isErr()).toBe(true)
    expect(result.unwrapErr().message).toBe(MANUAL_TRANSACTION_ERROR)
  })

  it.each([
    '',
    ' ',
    ' 100',
    '100 ',
    '-0',
    '-1',
    '-50000000',
    '+1',
    '007',
    '00',
    '1.5',
    '1e8',
    '1e25',
    '0x10',
    'abc',
    'NaN',
    'Infinity',
    '2100000000000001',
    '9'.repeat(1000),
  ])('rejects invalid wire sats %j in both modes without throwing', (raw) => {
    const balance = parseManualBalanceSats(raw)
    expect(balance.isErr()).toBe(true)
    expect(balance.unwrapErr().message).toBe(MANUAL_BALANCE_ERROR)

    const tx = parseManualTransactionSats(raw)
    expect(tx.isErr()).toBe(true)
    expect(tx.unwrapErr().message).toBe(MANUAL_TRANSACTION_ERROR)
  })
})

describe('manual-amounts BTC input parsers', () => {
  it.each<[string, bigint]>([
    ['0.00000001', 1n],
    ['1e-8', 1n],
    ['1E-8', 1n],
    ['.5', 50_000_000n],
    ['0.000000010', 1n],
    ['0.29', 29_000_000n],
    [' 0.5 ', 50_000_000n],
    ['20999999.99999999', 2_099_999_999_999_999n],
    [String(MAX_MANUAL_BTC), MAX_MANUAL_SATS],
    ['21000000.00000000', MAX_MANUAL_SATS],
    ['2.1e7', MAX_MANUAL_SATS],
  ])('accepts valid BTC input %j as %s sats in both modes', (raw, expected) => {
    expect(parseManualBalanceBtcInput(raw).unwrap()).toBe(expected)
    expect(parseManualTransactionBtcInput(raw).unwrap()).toBe(expected)
  })

  it('accepts zero for balances and rejects zero for transactions', () => {
    expect(parseManualBalanceBtcInput('0').unwrap()).toBe(0n)
    expect(parseManualBalanceBtcInput('0.0').unwrap()).toBe(0n)
    expect(parseManualBalanceBtcInput(' 0 ').unwrap()).toBe(0n)

    const txZero = parseManualTransactionBtcInput('0')
    expect(txZero.isErr()).toBe(true)
    expect(txZero.unwrapErr().message).toBe(MANUAL_TRANSACTION_ERROR)
  })

  it.each([
    '',
    '   ',
    '-0.5',
    '-0',
    '+0.5',
    '1e25',
    '1e+33',
    '1e-9',
    '1.5e-8',
    '0.000000001',
    '0.123456789',
    'abc',
    'NaN',
    'Infinity',
    '0x10',
    '21000001',
    '21000000.00000001',
    '1.',
    '.',
    '9'.repeat(1000),
    '1e-99999999999999999999',
    '1e-9000000000000001',
    '1e-129',
    '1e129',
  ])('rejects invalid BTC input %j in both modes without throwing or silent zero', (raw) => {
    const balance = parseManualBalanceBtcInput(raw)
    expect(balance.isErr()).toBe(true)
    expect(balance.unwrapErr().message).toBe(MANUAL_BALANCE_ERROR)

    const tx = parseManualTransactionBtcInput(raw)
    expect(tx.isErr()).toBe(true)
    expect(tx.unwrapErr().message).toBe(MANUAL_TRANSACTION_ERROR)
  })
})
