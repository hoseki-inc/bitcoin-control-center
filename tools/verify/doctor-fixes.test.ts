import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DOCTOR_FIXES, doctorLine } from './doctor-fixes'

test('a passing check prints one line and no fix', () => {
  assert.equal(doctorLine('ports', true, 'Sentinel 4100'), 'PASS  ports            Sentinel 4100')
})

test('a failing check prints its fix under it', () => {
  const lines = doctorLine('faults', false, 'mempool down').split('\n')
  assert.equal(lines[0], 'FAIL  faults           mempool down')
  assert.equal(lines[1], `      fix: ${DOCTOR_FIXES.faults}`)
})

test('every fix says what to do', () => {
  for (const [name, fix] of Object.entries(DOCTOR_FIXES)) {
    assert.ok(fix.length > 20 && fix.endsWith('.'), name)
  }
})
