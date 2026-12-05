import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SingleSigAccount } from '@hoseki/packages/bitcoin/account'
import { Verifier } from 'bip322-js'
import { describe, it } from 'vitest'
import { EMULATOR_PRIMARY, EMULATOR_SECONDARY } from '../emulator-seeds'
import { emulatorTestsEnabled, runAsync, verifyHelperEnv } from '../process'
import {
  type DockerDaemon,
  EVIDENCE_ROOT,
  HELPER,
  REPO_ROOT,
  type RunPaths,
  type RunState,
  type TrezorModel,
  captureDockerDaemon,
  readRunState,
  reportsOnlyAbsence,
  runDocker,
  runPaths,
  trezorEmuCacheDir,
  writeJson,
} from '../run'
import { extendedKeyPayloadMatches, trezorApiFor } from './trezor'
import { TrezorAgentError, validatePng } from './trezor-driver'
import { TREZOR_INTERNAL_MODELS, ensureTrezorRuntimeImage, trezorDockerArch, trezorEmuVersion } from './trezor-image'

// Opt-in: BCC_VERIFY_EMULATOR_TESTS=1 corepack pnpm exec vitest run --root tools/verify emulators/trezor-integration.test.ts
//
// Published calibration vectors (data only, no code copied):
// - secondary ("all all ... all"):
//     repo: https://github.com/trezor/trezor-firmware
//     commit: 4289e23b317e98ab6a5e8237723e0cd57f44934c (tag core/v2.13.1)
//     files: tests/device_tests/bitcoin/test_descriptors.py, tests/device_tests/bitcoin/test_signmessage.py
//       (including VECTORS_BIP48_SIGNS for m/48h/0h/0h/2h/0/0 SPENDWITNESS and test_signmessage_path_warning
//       for m/86h/0h/0h/0/0 SPENDWITNESS)
//     repo: https://github.com/trezor/trezor-suite
//     commit: 79f0e28fe3e64bdb00a136d7f070ef3314ff5322
//     file: packages/connect-core/e2e/__fixtures__/signMessage.ts
// - primary ("abandon ... about"):
//     repo: https://github.com/bitcoin/bips
//     commit: 24e96e870fffaa257b465ce1f0370c14aac588e8
//     file: bip-0084.mediawiki

const SECONDARY_VECTORS = {
  xpub44:
    'xpub6BiVtCpG9fQPxnPmHXG8PhtzQdWC2Su4qWu6XW9tpWFYhxydCLJGrWBJZ5H6qTAHdPQ7pQhtpjiYZVZARo14qHiay2fvrX996oEP42u8wZy',
  xpub84:
    'xpub6DDUPHpUo4pcy43iJeZjbSVWGav1SMMmuWdMHiGtkK8rhKmfbomtkwW6GKs1GGAKehT6QRocrmda3WWxXawpjmwaUHfFRXuKrXSapdckEYF',
  signMessage: 'This is an example of a signed message.',
  signAddress84: 'bc1qannfxke2tfd4l7vhepehpvt05y83v3qsf6nfkk',
  signSignatureHex84:
    '28b55d7600d9e9a7e2a49155ddf3cfdb8e796c207faab833010fa41fb7828889bc47cf62348a7aaa0923c0832a589fab541e8f12eb54fb711c90e2307f0f66b194',
  bip48Address0: 'bc1qp086wryya6wxweqq6uh8laeq5vxuruxug8td3a',
} as const

const DERIVED_SECONDARY_BIP48_ADDRESS = new SingleSigAccount('p2wpkh', EMULATOR_SECONDARY.multisigXpub)
  .address(0, 0)
  .toString()

const PRIMARY_VECTORS = {
  zpub84:
    'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs',
  address84: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
} as const

const EXPECTED_MODEL_NAMES: Readonly<Record<TrezorModel, string>> = {
  safe5: 'Safe 5',
  safe3: 'Safe 3',
  modelt: 'T',
  'safe3-t2b1': 'Safe 3',
  safe7: 'Safe 7',
  one: '1',
}

// Independent pinned structural press sequences for firmware 2.13.1 per model (standard signMessage,
// BIP-48 m/48'/0'/0'/2'/0/0 SPENDWITNESS, and published m/86'/0'/0'/0/0 SPENDWITNESS UnknownDerivationPath warning).
const EXPECTED_SIGN_TRACES: Readonly<
  Record<TrezorModel, { standard: readonly string[]; bip48: readonly string[]; pathWarning: readonly string[] }>
> = {
  safe5: {
    standard: ['review (Frame) -> next', 'review (Frame) -> next', 'confirm (Frame) -> yes'],
    bip48: ['review (Frame) -> next', 'review (Frame) -> next', 'confirm (Frame) -> yes'],
    pathWarning: [
      'review (Frame) [UnknownDerivationPath] -> info',
      'confirm (Frame) [UnknownDerivationPath] -> yes',
      'review (Frame) -> next',
      'review (Frame) -> next',
      'confirm (Frame) -> yes',
    ],
  },
  safe3: {
    standard: ['review (ScrollableFrame) -> yes', 'confirm (ScrollableFrame) -> yes'],
    bip48: ['review (ScrollableFrame) -> yes', 'confirm (ScrollableFrame) -> yes'],
    pathWarning: [
      'review (ScrollableFrame) [UnknownDerivationPath] -> yes',
      'review (ScrollableFrame) -> yes',
      'confirm (ScrollableFrame) -> yes',
    ],
  },
  modelt: {
    standard: ['review (Frame) -> yes', 'review (Frame) -> yes'],
    bip48: ['review (Frame) -> yes', 'review (Frame) -> yes'],
    pathWarning: [
      'review (ButtonPage) [UnknownDerivationPath] -> yes',
      'review (Frame) -> yes',
      'review (Frame) -> yes',
    ],
  },
  'safe3-t2b1': {
    standard: ['review (ScrollableFrame) -> yes', 'confirm (ScrollableFrame) -> yes'],
    bip48: ['review (ScrollableFrame) -> yes', 'confirm (ScrollableFrame) -> yes'],
    pathWarning: [
      'review (ScrollableFrame) [UnknownDerivationPath] -> yes',
      'review (ScrollableFrame) -> yes',
      'confirm (ScrollableFrame) -> yes',
    ],
  },
  safe7: {
    standard: ['review (TextScreen) -> yes', 'review (TextScreen) -> yes'],
    bip48: ['review (TextScreen) -> yes', 'review (TextScreen) -> yes'],
    pathWarning: [
      'review (TextScreen) [UnknownDerivationPath] -> yes',
      'review (TextScreen) -> yes',
      'review (TextScreen) -> yes',
    ],
  },
  one: {
    standard: ['review (LegacyPrompt) -> yes', 'review (LegacyPrompt) -> yes'],
    // Legacy firmware does not know BIP-48 single-key signing, so it warns before the message.
    bip48: [
      'review (LegacyPrompt) [UnknownDerivationPath] -> yes',
      'review (LegacyPrompt) -> yes',
      'review (LegacyPrompt) -> yes',
    ],
    pathWarning: [
      'review (LegacyPrompt) [UnknownDerivationPath] -> yes',
      'review (LegacyPrompt) -> yes',
      'review (LegacyPrompt) -> yes',
    ],
  },
}

function assertDecodablePng(buf: Buffer): void {
  const err = validatePng(buf)
  assert.equal(err, null, `invalid PNG: ${err ?? ''}`)
}

function parseTraceLines(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => line.startsWith('  '))
    .map((line) => line.trim())
}

interface HelperOutcome {
  output: string
  failed: boolean
  code: number | null
  timedOut: boolean
}

async function helper(dir: string, args: string[], timeoutMs = 300_000): Promise<HelperOutcome> {
  const result = await runAsync(join(REPO_ROOT, HELPER), args, {
    cwd: REPO_ROOT,
    env: verifyHelperEnv({ TMPDIR: dir }),
    timeoutMs,
  })
  return {
    output: `${result.stdout}${result.stderr}`,
    failed: result.code !== 0,
    code: result.code,
    timedOut: result.timedOut,
  }
}

function fakeRun(dir: string, runId: string): string {
  const runDir = join(dir, 'bcc-verify', createHash('sha256').update(REPO_ROOT).digest('hex').slice(0, 8), runId)
  mkdirSync(runDir, { recursive: true })
  const state: RunState = {
    runId,
    launchedAt: new Date().toISOString(),
    fresh: false,
    desktop: false,
    electron: false,
    setupPinInUi: false,
    pin: false,
    build: { commit: 'abc', tree: 't', dirty: false },
    url: 'http://127.0.0.1:9',
    sentinel: { name: 'sentinel', pid: 999_999, startedAt: 'never', port: 9 },
    fakes: { name: 'fakes', pid: 999_998, startedAt: 'never', electrumPort: 10, mempoolPort: 11, strikePort: 12 },
  }
  writeJson(join(runDir, 'run.json'), state)
  return runDir
}

function pathsInTemp(runId: string, runDir: string): RunPaths {
  return {
    ...runPaths(runId),
    runDir,
    stateFile: join(runDir, 'run.json'),
    containersFile: join(runDir, 'containers.json'),
    intentsFile: join(runDir, 'container-intents.json'),
    processesFile: join(runDir, 'processes.json'),
    logsDir: join(runDir, 'logs'),
  }
}

function assertContainerGone(containerId: string, daemon: DockerDaemon | undefined): void {
  const inspected = runDocker(['inspect', containerId], daemon)
  assert.ok(
    inspected.status !== 0 && reportsOnlyAbsence(inspected.stderr, containerId),
    `Expected container ${containerId} to be gone, got status=${String(inspected.status)} stderr=${inspected.stderr}`,
  )
}

async function withLiveRun(
  prefix: string,
  runId: string,
  body: (dir: string, runDir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const runDir = fakeRun(dir, runId)
  let bodyError: unknown
  let hasBodyError = false
  try {
    await body(dir, runDir)
  } catch (error) {
    bodyError = error
    hasBodyError = true
  }
  const cleaned = await helper(dir, ['cleanup', '--run', runId])
  const evidenceDir = join(EVIDENCE_ROOT, runId)
  if (cleaned.failed) {
    const teardownError = new Error(`cleanup of ${runId} failed (kept ${dir} and ${evidenceDir}):\n${cleaned.output}`)
    console.error(teardownError.message)
    if (hasBodyError) {
      throw new AggregateError([bodyError, teardownError], `Test failed and teardown also failed for ${runId}`)
    }
    throw teardownError
  }
  rmSync(dir, { recursive: true, force: true })
  if (!hasBodyError) {
    rmSync(evidenceDir, { recursive: true, force: true })
    return
  }
  throw bodyError
}

async function runModelSuite(model: TrezorModel): Promise<void> {
  const daemon = captureDockerDaemon()
  assert.ok(daemon.isOk(), `Docker daemon unavailable: ${daemon.isErr() ? daemon.unwrapErr() : ''}`)

  const runId = `trezor-live-${model}-${Date.now().toString(36)}`
  await withLiveRun(`bcc-trezor-live-${model}-`, runId, async (dir, runDir) => {
    const started = await helper(dir, ['emulator', 'start', '--run', runId, '--device', 'trezor', '--model', model])
    assert.equal(started.failed, false, started.output)

    const paths = pathsInTemp(runId, runDir)
    const state = readRunState(paths)
    assert.equal(state.status, 'ok')
    const emulator = state.value.emulators?.find((e) => e.device === 'trezor')
    assert.ok(emulator !== undefined, 'Trezor emulator should be recorded in run.json')
    const { containerId, daemon: emulatorDaemon } = emulator
    assert.equal(emulator.model, model)
    assert.equal(emulator.seed, 'secondary')

    const api = trezorApiFor(paths, emulator).expect('Trezor agent record must be valid')

    const features = await api.features()
    assert.equal(features.model, EXPECTED_MODEL_NAMES[model])
    assert.equal(features.internal_model, TREZOR_INTERNAL_MODELS[model])
    assert.equal(features.label, 'Verify Trezor')
    assert.equal(
      `${String(features.major_version)}.${String(features.minor_version)}.${String(features.patch_version)}`,
      trezorEmuVersion(model),
    )

    const pub44 = await api.publicKey({ path: "m/44'/0'/0'", script_type: 'SPENDADDRESS' })
    assert.equal(pub44.xpub, SECONDARY_VECTORS.xpub44)

    const xpubPromise = api.publicKey({ path: "m/84'/0'/0'", script_type: 'SPENDWITNESS', show_display: true })
    const xpubPress = await helper(dir, ['emulator', 'press', '--run', runId, '--device', 'trezor'])
    assert.equal(xpubPress.failed, false, xpubPress.output)
    const xpubRes = await xpubPromise
    assert.equal(extendedKeyPayloadMatches(xpubRes.xpub, SECONDARY_VECTORS.xpub84).unwrap(), true)
    assert.equal(
      extendedKeyPayloadMatches(xpubRes.xpub, EMULATOR_SECONDARY.accounts.nativeSegwit.xpub.toString()).unwrap(),
      true,
    )

    const signPromise = api.signMessage({
      path: "m/84'/0'/0'/0/0",
      message: SECONDARY_VECTORS.signMessage,
      script_type: 'SPENDWITNESS',
    })
    const signPress = await helper(dir, ['emulator', 'press', '--run', runId, '--device', 'trezor'])
    assert.equal(signPress.failed, false, signPress.output)
    const signed = await signPromise
    assert.equal(signed.address, SECONDARY_VECTORS.signAddress84)
    assert.equal(signed.signature_hex, SECONDARY_VECTORS.signSignatureHex84)
    const standardSignTrace = parseTraceLines(signPress.output)
    assert.deepEqual(
      standardSignTrace,
      EXPECTED_SIGN_TRACES[model].standard,
      `Unexpected standard signMessage trace on ${model}`,
    )

    const rejectPromise = (async (): Promise<TrezorAgentError | null> => {
      try {
        await api.signMessage({
          path: "m/84'/0'/0'/0/0",
          message: 'reject-me',
          script_type: 'SPENDWITNESS',
        })
        return null
      } catch (error) {
        return error instanceof TrezorAgentError ? error : null
      }
    })()
    const rejectCmd = await helper(dir, ['emulator', 'reject', '--run', runId, '--device', 'trezor'])
    assert.equal(rejectCmd.failed, false, rejectCmd.output)
    const rejectErr = await rejectPromise
    assert.ok(rejectErr !== null, 'Expected TrezorAgentError on reject')
    assert.equal(rejectErr.code, 'Failure_ActionCancelled')

    assert.equal(DERIVED_SECONDARY_BIP48_ADDRESS, SECONDARY_VECTORS.bip48Address0)
    const bip48Promise = api.signMessage({
      path: "m/48'/0'/0'/2'/0/0",
      message: 'bip48-verify',
      script_type: 'SPENDWITNESS',
    })
    const bip48Press = await helper(dir, ['emulator', 'press', '--run', runId, '--device', 'trezor'])
    assert.equal(bip48Press.failed, false, bip48Press.output)
    const bip48Signed = await bip48Promise
    assert.equal(bip48Signed.address, DERIVED_SECONDARY_BIP48_ADDRESS)
    assert.equal(Verifier.verifySignature(DERIVED_SECONDARY_BIP48_ADDRESS, 'bip48-verify', bip48Signed.signature), true)
    const bip48Trace = parseTraceLines(bip48Press.output)
    assert.deepEqual(
      bip48Trace,
      EXPECTED_SIGN_TRACES[model].bip48,
      `Unexpected BIP-48 SPENDWITNESS signMessage trace on ${model}`,
    )

    // Published warning-producing case: trezor-firmware 4289e23b... tests/device_tests/bitcoin/test_signmessage.py
    // test_signmessage_path_warning (m/86h/0h/0h/0/0 with SPENDWITNESS triggers UnknownDerivationPath warning).
    const warnPromise = api.signMessage({
      path: "m/86'/0'/0'/0/0",
      message: SECONDARY_VECTORS.signMessage,
      script_type: 'SPENDWITNESS',
    })
    const warnPress = await helper(dir, ['emulator', 'press', '--run', runId, '--device', 'trezor'])
    assert.equal(warnPress.failed, false, warnPress.output)
    const warnSigned = await warnPromise
    const warnTrace = parseTraceLines(warnPress.output)
    assert.deepEqual(
      warnTrace,
      EXPECTED_SIGN_TRACES[model].pathWarning,
      `Unexpected path-warning signMessage trace on ${model}`,
    )
    assert.equal(
      Verifier.verifySignature(warnSigned.address, SECONDARY_VECTORS.signMessage, warnSigned.signature),
      true,
    )

    let forbiddenErr: TrezorAgentError | null = null
    try {
      await api.signMessage({
        path: "m/0'/0'/0'/0/0",
        message: 'forbidden',
        script_type: 'SPENDWITNESS',
      })
    } catch (error) {
      if (error instanceof TrezorAgentError) {
        forbiddenErr = error
      }
    }
    assert.ok(forbiddenErr !== null, 'Expected TrezorAgentError on forbidden path')
    assert.match(forbiddenErr.message, /Forbidden key path/i)

    const shot = await helper(dir, [
      'emulator',
      'screenshot',
      '--run',
      runId,
      '--device',
      'trezor',
      '--step',
      'idle-check',
    ])
    assert.equal(shot.failed, false, shot.output)
    const shotPath = shot.output.trim().split('\n').at(-1) ?? ''
    assert.ok(shotPath.endsWith('-trezor-idle-check.png'), shotPath)
    assert.equal(existsSync(shotPath), true)
    assertDecodablePng(readFileSync(shotPath))

    const stopped = await helper(dir, ['emulator', 'stop', '--run', runId, '--device', 'trezor'])
    assert.equal(stopped.failed, false, stopped.output)
    assertContainerGone(containerId, emulatorDaemon)
  })
}

describe.skipIf(!emulatorTestsEnabled())('Trezor emulator live integration (Docker)', () => {
  it('runs full lifecycle, signing, BIP-48, path warning, forbidden path, screenshot, and vectors on Safe 5 (T3T1)', async () => {
    await runModelSuite('safe5')
  }, 180_000)

  it('runs full lifecycle, signing, BIP-48, path warning, forbidden path, screenshot, and vectors on Safe 3 (T3B1)', async () => {
    await runModelSuite('safe3')
  }, 180_000)

  it('runs full lifecycle, signing, BIP-48, path warning, forbidden path, screenshot, and vectors on Model T (T2T1)', async () => {
    await runModelSuite('modelt')
  }, 180_000)

  it('runs full lifecycle, signing, BIP-48, path warning, forbidden path, screenshot, and vectors on Safe 3 (T2B1)', async () => {
    await runModelSuite('safe3-t2b1')
  }, 180_000)

  it('runs full lifecycle, signing, BIP-48, path warning, forbidden path, screenshot, and vectors on Safe 7 (T3W1)', async () => {
    await runModelSuite('safe7')
  }, 180_000)

  it('runs full lifecycle, signing, BIP-48, path warning, forbidden path, screenshot, and vectors on Trezor One (T1B1)', async () => {
    await runModelSuite('one')
  }, 180_000)

  it('supports primary and empty seeds, matches BIP-84 vectors, and refuses ELF mismatch before starting loader', async () => {
    const daemon = captureDockerDaemon()
    assert.ok(daemon.isOk(), `Docker daemon unavailable: ${daemon.isErr() ? daemon.unwrapErr() : ''}`)
    const arch = trezorDockerArch(daemon.unwrap())
    assert.ok(arch.isOk())
    const image = await ensureTrezorRuntimeImage({
      cacheDir: trezorEmuCacheDir(),
      arch: arch.unwrap(),
      daemon: daemon.unwrap(),
    })
    assert.ok(image.isOk(), image.isErr() ? image.unwrapErr() : '')

    // Prove agent.py refuses a mismatched ELF SHA-256 before subprocess.Popen is ever invoked.
    const mismatchProbe = runDocker(
      [
        'run',
        '--rm',
        '--platform',
        `linux/${arch.unwrap()}`,
        '--entrypoint',
        '/opt/trezor-venv/bin/python',
        '-e',
        'TREZOR_ELF=/bin/true',
        '-e',
        `TREZOR_EXPECTED_ELF_SHA256=${'0'.repeat(64)}`,
        image.unwrap(),
        '-c',
        [
          'import struct, subprocess, sys, zlib',
          'sys.path.insert(0, "/trezor")',
          'import agent',
          'def mkchunk(ct, d): return struct.pack(">I", len(d)) + ct + d + struct.pack(">I", zlib.crc32(ct + d) & 0xFFFFFFFF)',
          'def png1x1(scan): return agent.PNG_SIGNATURE + mkchunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0)) + mkchunk(b"IDAT", zlib.compress(scan)) + mkchunk(b"IEND", b"")',
          'assert agent.validate_png(png1x1(bytes([0, 255, 0, 0, 255]))) is None',
          'assert "invalid PNG row filter 5" in (agent.validate_png(png1x1(bytes([5, 255, 0, 0, 255]))) or "")',
          'assert "unexpected decompressed PNG size 3, expected 5" in (agent.validate_png(png1x1(bytes([0, 255, 0]))) or "")',
          'calls = []',
          'def fail_popen(*a, **kw): calls.append((a, kw)); raise AssertionError("Popen should never run")',
          'subprocess.Popen = fail_popen',
          'try:',
          '    agent.EmulatorRuntime()',
          '    sys.exit(2)',
          'except RuntimeError as exc:',
          '    assert "does not match expected" in str(exc), str(exc)',
          '    assert len(calls) == 0, f"expected 0 loader starts, got {len(calls)}"',
          '    print("REFUSED_BEFORE_POPEN")',
        ].join('\n'),
      ],
      daemon.unwrap(),
    )
    assert.equal(mismatchProbe.status, 0, `${mismatchProbe.stdout}\n${mismatchProbe.stderr}`)
    assert.match(mismatchProbe.stdout, /REFUSED_BEFORE_POPEN/)

    const runPrimary = `trezor-primary-${Date.now().toString(36)}`
    const runEmpty = `trezor-empty-${Date.now().toString(36)}`
    await withLiveRun('bcc-trezor-live-primary-', runPrimary, async (dir, primaryRunDir) => {
      const startPrimary = await helper(dir, [
        'emulator',
        'start',
        '--run',
        runPrimary,
        '--device',
        'trezor',
        '--model',
        'safe5',
        '--seed',
        'primary',
      ])
      assert.equal(startPrimary.failed, false, startPrimary.output)

      const primaryPaths = pathsInTemp(runPrimary, primaryRunDir)
      const primaryState = readRunState(primaryPaths)
      assert.equal(primaryState.status, 'ok')
      const primaryEmu = primaryState.value.emulators?.find((e) => e.device === 'trezor')
      assert.ok(primaryEmu !== undefined)
      const api = trezorApiFor(primaryPaths, primaryEmu).expect('primary agent record')

      const pub84 = await api.publicKey({ path: "m/84'/0'/0'", script_type: 'SPENDWITNESS' })
      assert.equal(pub84.xpub, PRIMARY_VECTORS.zpub84)
      assert.equal(
        extendedKeyPayloadMatches(pub84.xpub, EMULATOR_PRIMARY.accounts.nativeSegwit.xpub.toString()).unwrap(),
        true,
      )

      const signPromise = api.signMessage({
        path: "m/84'/0'/0'/0/0",
        message: 'primary-seed-check',
        script_type: 'SPENDWITNESS',
      })
      const pressRes = await helper(dir, ['emulator', 'press', '--run', runPrimary, '--device', 'trezor'])
      assert.equal(pressRes.failed, false, pressRes.output)
      const signed = await signPromise
      assert.equal(signed.address, PRIMARY_VECTORS.address84)
      assert.equal(Verifier.verifySignature(PRIMARY_VECTORS.address84, 'primary-seed-check', signed.signature), true)

      const stop1 = await helper(dir, ['emulator', 'stop', '--run', runPrimary, '--device', 'trezor'])
      assert.equal(stop1.failed, false, stop1.output)
      assertContainerGone(primaryEmu.containerId, primaryEmu.daemon)
    })

    await withLiveRun('bcc-trezor-live-empty-', runEmpty, async (dir, emptyRunDir) => {
      const startEmpty = await helper(dir, [
        'emulator',
        'start',
        '--run',
        runEmpty,
        '--device',
        'trezor',
        '--model',
        'safe5',
        '--seed',
        'empty',
      ])
      assert.equal(startEmpty.failed, false, startEmpty.output)

      const emptyPaths = pathsInTemp(runEmpty, emptyRunDir)
      const emptyState = readRunState(emptyPaths)
      assert.equal(emptyState.status, 'ok')
      const emptyEmu = emptyState.value.emulators?.find((e) => e.device === 'trezor')
      assert.ok(emptyEmu !== undefined)

      const stop2 = await helper(dir, ['emulator', 'stop', '--run', runEmpty, '--device', 'trezor'])
      assert.equal(stop2.failed, false, stop2.output)
      assertContainerGone(emptyEmu.containerId, emptyEmu.daemon)
    })
  }, 180_000)
})
