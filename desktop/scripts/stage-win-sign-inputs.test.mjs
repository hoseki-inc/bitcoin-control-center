import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import asar from '@electron/asar'
import { test } from 'vitest'
import { assertRequiredFiles, checkArchive, inventory, isPE, requiredFiles } from './stage-win-sign-inputs.mjs'

const pe = Buffer.alloc(128)
pe.write('MZ')
pe.writeUInt32LE(80, 60)
pe.write('PE', 80)

test('checks both PE headers and scans packed asar content regardless of extension', async ({ onTestFinished }) => {
  assert.equal(isPE(Buffer.from('MZ')), false)
  assert.equal(isPE(pe.subarray(0, 80)), false)
  assert.equal(isPE(pe), true)
  const dir = mkdtempSync(join(tmpdir(), 'pe-'))
  onTestFinished(() => {
    rmSync(dir, { recursive: true })
  })
  const source = join(dir, 'app')
  mkdirSync(source)
  writeFileSync(join(source, 'hidden.dat'), pe)
  writeFileSync(join(source, 'fake.exe'), 'text')
  assert.deepEqual(
    inventory(source).map((file) => file.path),
    ['hidden.dat'],
  )
  const archive = join(dir, 'app.asar')
  await asar.createPackage(source, archive)
  assert.throws(() => {
    checkArchive(archive)
  }, /hidden.dat/)
})

test('requires the expected Windows PEs and fails when any required file is missing', () => {
  const complete = requiredFiles.map((path) => ({ path }))
  assert.doesNotThrow(() => {
    assertRequiredFiles(complete)
  })
  for (const missing of requiredFiles) {
    assert.throws(
      () => {
        assertRequiredFiles(complete.filter((file) => file.path !== missing))
      },
      new RegExp(`Missing PE: ${missing.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    )
  }
})
