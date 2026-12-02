import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Err, Ok } from '@hoseki/packages/result'
import { describe, it } from 'vitest'
import { TREZOR_MODELS } from '../run'
import {
  PINNED_TREZOR_EMU_SHA256,
  TREZOR_ARCHES,
  TREZOR_FIRMWARE_VERSION,
  TREZOR_IMAGE_CONTEXT_DIR,
  ensureTrezorEmu,
  sha256Hex,
  trezorEmuCachePaths,
  trezorEmuUrl,
  trezorRuntimeImageTag,
} from './trezor-image'

describe('trezor-image pin table and host cache', () => {
  it('pins every (arch, model) binary with a 64-char hex SHA-256 and builds official URLs', () => {
    for (const arch of TREZOR_ARCHES) {
      for (const model of TREZOR_MODELS) {
        const hash = PINNED_TREZOR_EMU_SHA256[arch][model]
        assert.match(hash, /^[0-9a-f]{64}$/, `${arch}/${model}`)
        const url = trezorEmuUrl(model, arch)
        assert.ok(url.includes(`v${TREZOR_FIRMWARE_VERSION}`), url)
        assert.equal(url.endsWith('-arm'), arch === 'arm64', url)
      }
    }
  })

  it('changes runtime image tag when any Dockerfile, requirements.lock, or agent.py byte changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bcc-trezor-img-tag-'))
    try {
      cpSync(TREZOR_IMAGE_CONTEXT_DIR, dir, { recursive: true })
      const baseTag = trezorRuntimeImageTag(dir)
      assert.match(baseTag, /^[0-9a-f]{16}$/)
      assert.equal(trezorRuntimeImageTag(dir), baseTag)

      writeFileSync(join(dir, 'agent.py'), `${readFileSync(join(dir, 'agent.py'), 'utf8')}\n# change\n`)
      const afterAgent = trezorRuntimeImageTag(dir)
      assert.notEqual(afterAgent, baseTag)

      writeFileSync(join(dir, 'Dockerfile'), `${readFileSync(join(dir, 'Dockerfile'), 'utf8')}\n# change\n`)
      const afterDockerfile = trezorRuntimeImageTag(dir)
      assert.notEqual(afterDockerfile, afterAgent)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('caches verified downloads, reuses verified hits, and refuses + re-downloads corrupted cache files', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'bcc-trezor-cache-'))
    try {
      const payload = Buffer.from('fake-trezor-elf-bytes-v2.13.1')
      const pin = sha256Hex(payload)
      const pins = { arm64: { safe5: pin }, amd64: { safe5: pin } }
      let fetches = 0
      const fetcher = async (): Promise<ReturnType<typeof Ok<Buffer>>> => {
        fetches += 1
        return Ok(payload)
      }
      const logs: string[] = []

      const log = (l: string): void => {
        logs.push(l)
      }

      // Cold miss downloads and caches.
      const first = await ensureTrezorEmu({ cacheDir, arch: 'arm64', model: 'safe5', pins, log }, fetcher)
      assert.ok(first.isOk())
      assert.equal(fetches, 1)
      const binaryPath = first.unwrap()
      assert.equal(sha256Hex(readFileSync(binaryPath)), pin)

      // Warm hit reuses cache without fetching.
      const second = await ensureTrezorEmu({ cacheDir, arch: 'arm64', model: 'safe5', pins, log }, fetcher)
      assert.ok(second.isOk())
      assert.equal(fetches, 1)

      // Corrupt cached binary -> detected, removed, re-downloaded.
      writeFileSync(binaryPath, Buffer.from('corrupted-bytes'))
      const third = await ensureTrezorEmu({ cacheDir, arch: 'arm64', model: 'safe5', pins, log }, fetcher)
      assert.ok(third.isOk())
      assert.equal(fetches, 2)
      assert.equal(sha256Hex(readFileSync(binaryPath)), pin)
      assert.ok(logs.some((line) => line.includes('does not match its pinned SHA-256')))
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('refuses a mismatched download without caching anything', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'bcc-trezor-bad-dl-'))
    try {
      const pins = { arm64: { safe5: '0'.repeat(64) }, amd64: { safe5: '0'.repeat(64) } }
      const result = await ensureTrezorEmu({ cacheDir, arch: 'arm64', model: 'safe5', pins, log: () => {} }, async () =>
        Ok(Buffer.from('wrong-bytes')),
      )
      assert.ok(result.isErr())
      assert.match(result.unwrapErr(), /refusing to cache or run it/)
      const paths = trezorEmuCachePaths(cacheDir, 'arm64', 'safe5')
      assert.equal(existsSync(paths.binary), false)
      assert.equal(existsSync(paths.manifest), false)
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('propagates download failures cleanly', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'bcc-trezor-dl-err-'))
    try {
      mkdirSync(cacheDir, { recursive: true })
      const result = await ensureTrezorEmu({ cacheDir, arch: 'arm64', model: 'safe3', log: () => {} }, async () =>
        Err('HTTP 503'),
      )
      assert.equal(result.isErr(), true)
      assert.equal(result.unwrapErr(), 'HTTP 503')
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })
})
