import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, vi } from 'vitest'
import { elevate, sha256, sign, uninstaller } from './win-sign-hook.mjs'

test('only substitutes the two NSIS inputs and leaves the outer installer alone', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'nsis-'))
  onTestFinished(() => {
    rmSync(dir, { recursive: true })
  })
  const installer = join(dir, 'Bitcoin-Control-Center-v1.2.3_0-win-x64.exe')
  const uninstall = installer.replace(/exe$/, '__uninstaller.exe')
  const helper = join(dir, 'resources/elevate.exe')
  mkdirSync(join(dir, 'resources'))
  writeFileSync(uninstall, 'regenerated')
  vi.stubEnv('BCC_WIN_SIGN_HOOK', 'capture=' + dir)
  onTestFinished(() => vi.unstubAllEnvs())
  sign({ path: uninstall })
  assert.equal(readFileSync(join(dir, 'uninstaller.exe'), 'utf8'), 'regenerated')
  const digest = createHash('sha256').update('unsigned').digest('hex')
  const signed = join(dir, 'signed')
  mkdirSync(join(signed, 'resources'), { recursive: true })
  for (const name of [uninstaller, elevate]) {
    writeFileSync(join(signed, name), 'signed')
  }
  const hash = createHash('sha256').update('signed').digest('hex')
  vi.stubEnv('BCC_WIN_SIGN_HOOK', 'substitute=' + signed)
  vi.stubEnv('BCC_WIN_INSTALLER', installer)
  vi.stubEnv('BCC_UNSIGNED_ELEVATE', digest)
  vi.stubEnv('BCC_SIGNED_ELEVATE', hash)
  assert.throws(() => {
    sign({ path: uninstall })
  }, /Invalid signed input/)
  vi.stubEnv('BCC_SIGNED_UNINSTALLER', hash)
  const swap = (path = installer) => {
    sign({ path })
  }
  assert.throws(() => {
    swap(join(dir, 'unexpected.exe'))
  }, /Unexpected/)
  assert.throws(() => {
    swap(join(dir, 'other__uninstaller.exe'))
  }, /Unexpected/)
  assert.throws(() => {
    swap(join(dir, 'other', basename(installer)))
  }, /Unexpected/)
  writeFileSync(helper, 'wrong')
  assert.throws(() => {
    swap(helper)
  }, /hash/)
  writeFileSync(helper, 'unsigned')
  writeFileSync(installer, 'outer')
  for (const path of [helper, uninstall, installer]) {
    swap(path)
  }
  assert.equal(readFileSync(helper, 'utf8'), 'signed')
  assert.equal(readFileSync(uninstall, 'utf8'), 'signed')
  assert.equal(readFileSync(installer, 'utf8'), 'outer')
})

test('ignores unset hook mode, ignores non-uninstaller captures, and rejects invalid hook configuration', ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'nsis-mode-'))
  onTestFinished(() => {
    rmSync(dir, { recursive: true })
  })
  onTestFinished(() => vi.unstubAllEnvs())
  const sample = join(dir, 'sample.exe')
  writeFileSync(sample, 'original')

  vi.stubEnv('BCC_WIN_SIGN_HOOK', undefined)
  vi.stubEnv('BCC_WIN_INSTALLER', undefined)
  assert.doesNotThrow(() => {
    sign({ path: sample })
  })
  assert.equal(readFileSync(sample, 'utf8'), 'original')

  vi.stubEnv('BCC_WIN_SIGN_HOOK', `capture=${dir}`)
  assert.doesNotThrow(() => {
    sign({ path: sample })
  })
  assert.equal(existsSync(join(dir, 'uninstaller.exe')), false)

  for (const mode of ['', 'bogus=dir', 'substitute']) {
    vi.stubEnv('BCC_WIN_SIGN_HOOK', mode)
    vi.stubEnv('BCC_WIN_INSTALLER', sample)
    assert.throws(() => {
      sign({ path: sample })
    }, /Invalid signing hook mode/)
  }

  vi.stubEnv('BCC_WIN_SIGN_HOOK', `substitute=${dir}`)
  vi.stubEnv('BCC_WIN_INSTALLER', undefined)
  assert.throws(() => {
    sign({ path: sample })
  }, /Invalid signing hook mode/)

  assert.throws(() => {
    sha256('not-a-buffer')
  }, /Expected file bytes/)
})
