import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Err, Ok } from '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { describe, it } from 'vitest'
import { z } from 'zod'
import { EMULATOR_PRIMARY, EMULATOR_SECONDARY } from '../emulator-seeds'
import { ChildEnv, type CommandResult, runAsync, spawnDetached, verifyHelperEnv } from '../process'
import {
  BridgeRecordSchema,
  type DockerCommandRunner,
  type DockerDaemon,
  type EmulatorState,
  REPO_ROOT,
  type RunPaths,
  type RunState,
  TrezorAgentRecordSchema,
  cleanupRunResources,
  isOurProcess,
  processStartTime,
  readContainersFile,
  readJsonFile,
  readProcessesFile,
  readReservation,
  readRunState,
  resolveUnresolvedTrezorBridge,
  runPaths,
  trackContainers,
  trezorAgentRecordFile,
  trezorBridgeRecordFile,
  unresolvedTrezorBridgeFile,
  withRunLock,
  writeJson,
} from '../run'
import {
  CONTAINER_TREZOR_ELF,
  decodeExtendedKeyPayload,
  extendedKeyPayloadMatches,
  probeTrezorHealth,
  releaseTrezor,
  reserveTrezor,
  startTrezorEmulator,
  verifyTrezorSeed,
} from './trezor'
import type { TrezorAgentApi, TrezorHealth } from './trezor-driver'
import { PINNED_TREZOR_EMU_SHA256 } from './trezor-image'

const CID = '1'.repeat(64)
const DAEMON: DockerDaemon = { daemonId: 'daemon-test-1', context: 'default' }
const PIN_HASH = 'a'.repeat(64)
const NoSuchProcessSchema = z.object({ code: z.literal('ESRCH') })
const TeardownIgnorableKillErrorSchema = z.object({ code: z.union([z.literal('ESRCH'), z.literal('EPERM')]) })

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (parseUnknown(NoSuchProcessSchema, error).isOk()) {
      return false
    }
    return true
  }
}

function terminateIgnoringEsrch(target: number): void {
  try {
    process.kill(target, 'SIGTERM')
  } catch (error) {
    if (parseUnknown(TeardownIgnorableKillErrorSchema, error).isErr()) {
      console.error(`teardown kill(${target}) failed:`, error)
    }
  }
}

async function waitUntilProcessGone(
  rec: { name: string; pid: number; startedAt: string },
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && isOurProcess(rec)) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25)
    })
  }
}

function okCmd(stdout = ''): CommandResult {
  return { status: 0, stdout, stderr: '', error: null }
}

interface FakeRunFixture {
  root: string
  paths: RunPaths
}

function makeFakeRun(runId: string): FakeRunFixture {
  const root = mkdtempSync(join(tmpdir(), 'bcc-trezor-unit-'))
  const runDir = join(root, runId)
  const paths: RunPaths = {
    ...runPaths(runId),
    runDir,
    dataDir: join(runDir, 'data'),
    appDir: join(runDir, 'app'),
    logsDir: join(runDir, 'logs'),
    stateFile: join(runDir, 'run.json'),
    processesFile: join(runDir, 'processes.json'),
    containersFile: join(runDir, 'containers.json'),
    intentsFile: join(runDir, 'container-intents.json'),
    fakesFile: join(runDir, 'fakes.json'),
    faultsFile: join(runDir, 'faults.json'),
    appliedFaultsFile: join(runDir, 'faults-applied.json'),
    strikeFile: join(runDir, 'strike.json'),
    lockDir: join(root, `${runId}.lock`),
  }
  mkdirSync(paths.runDir, { recursive: true })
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
  writeJson(paths.stateFile, state)
  return { root, paths }
}

function fakeApiForSeed(seed: 'primary' | 'secondary', elfHash = PIN_HASH): TrezorAgentApi {
  const chosen = seed === 'primary' ? EMULATOR_PRIMARY : EMULATOR_SECONDARY
  const idleScreen = {
    layout_type: 'Delizia',
    main_component: 'Homescreen',
    title: '',
    subtitle: '',
    text_content: '',
    all_components: ['Homescreen'],
    page_count: 1,
  }
  return {
    health: async () => ({ ok: true, model: 'T3T1', elf_sha256: elfHash, screen: idleScreen }),
    features: async () => ({ model: 'Safe 5', internal_model: 'T3T1', label: 'Verify Trezor' }),
    load: async () => ({ ok: true }),
    publicKey: async (req) => ({
      xpub: req.path === "m/84'/0'/0'" ? chosen.accounts.nativeSegwit.xpub.toString() : chosen.multisigXpub.toString(),
      node: { depth: 3, fingerprint: 0, child_num: 0, chain_code: '00'.repeat(32), public_key: '02'.repeat(33) },
    }),
    signMessage: async () => {
      throw new Error('unused')
    },
    screen: async () => ({
      layout_type: 'Delizia',
      main_component: 'Homescreen',
      title: '',
      subtitle: '',
      text_content: '',
      all_components: ['Homescreen'],
      page_count: 1,
    }),
    press: async () => {
      throw new Error('unused')
    },
    screenshot: async () => Buffer.alloc(0),
    cancel: async () => {},
  }
}

describe('trezor xpub payload decoding and seed check', () => {
  it('matches zpub and xpub representing the same BIP-32 key payload and rejects mismatches', () => {
    // BIP-84 vector for primary seed (abandon ... about) at m/84'/0'/0'
    const primaryZpub =
      'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs'
    const primaryXpub = EMULATOR_PRIMARY.accounts.nativeSegwit.xpub.toString()
    const secondaryXpub = EMULATOR_SECONDARY.accounts.nativeSegwit.xpub.toString()

    assert.equal(decodeExtendedKeyPayload(primaryZpub).isOk(), true)
    assert.equal(extendedKeyPayloadMatches(primaryZpub, primaryXpub).unwrap(), true)
    assert.equal(extendedKeyPayloadMatches(primaryZpub, secondaryXpub).unwrap(), false)
    assert.equal(decodeExtendedKeyPayload('not-a-valid-xpub').isErr(), true)
  })

  it('refuses when the device returns xpubs for the wrong seed', async () => {
    const ok = await verifyTrezorSeed(fakeApiForSeed('secondary'), 'secondary')
    assert.equal(ok.isOk(), true)

    const mismatch = await verifyTrezorSeed(fakeApiForSeed('primary'), 'secondary')
    assert.ok(mismatch.isErr())
    assert.match(mismatch.unwrapErr(), /seed check mismatch for secondary/)
  })
})

describe('startTrezorEmulator lifecycle and rollback', () => {
  function fakeDockerRunner(calls: string[][]): DockerCommandRunner {
    return (args) => {
      calls.push(args)
      if (args[0] === 'info') {
        return okCmd(`${DAEMON.daemonId}\n`)
      }
      if (args[0] === 'create') {
        const cidIdx = args.indexOf('--cidfile')
        const cidFile = cidIdx >= 0 ? args[cidIdx + 1] : undefined
        if (cidFile !== undefined) {
          writeFileSync(cidFile, `${CID}\n`)
        }
        return okCmd(`${CID}\n`)
      }
      if (args[0] === 'port') {
        return okCmd('127.0.0.1:45050\n')
      }
      if (args[0] === 'rm') {
        return okCmd(`${CID}\n`)
      }
      if (args[0] === 'logs') {
        return {
          status: 0,
          stdout: 'emulator booted\n',
          stderr: "agent: Expected Features but Trezor sent <Failure 'Unknown message'>\n",
          error: null,
        }
      }
      if (args[0] === 'inspect') {
        return { status: 1, stdout: '', stderr: 'No such object', error: null }
      }
      return okCmd()
    }
  }

  it('starts, verifies ELF hash and seed, writes trezor-agent.json, and records run.json', async () => {
    const { root, paths } = makeFakeRun('trezor-ok')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          generateToken: () => 'b'.repeat(64),
        },
      )
      assert.ok(res.isOk())
      const entry = res.unwrap()
      assert.equal(entry.device, 'trezor')
      assert.equal(entry.model, 'safe5')
      assert.equal(entry.seed, 'secondary')
      assert.equal(entry.apiPort, 45050)
      assert.equal(entry.healthUrl, 'http://127.0.0.1:45050/health')
      assert.equal(existsSync(trezorAgentRecordFile(paths)), true)
      const savedToken = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
      assert.equal(savedToken.status, 'ok')
      assert.equal(savedToken.value.token, 'b'.repeat(64))

      const state = readRunState(paths)
      assert.equal(state.status, 'ok')
      assert.equal(state.value.emulators?.length, 1)
      assert.equal(statSync(trezorAgentRecordFile(paths)).mode & 0o777, 0o600)
      const createCall = calls.find((c) => c[0] === 'create')
      assert.ok(createCall !== undefined)
      assert.ok(createCall.includes(`TREZOR_EXPECTED_ELF_SHA256=${PIN_HASH}`))
      assert.ok(calls.some((c) => c[0] === 'cp' && c[2]?.endsWith(':/trezor/emulator') === true))
      const tokenCp = calls.find((c) => c[0] === 'cp' && c[2]?.endsWith(':/trezor/agent-token') === true)
      assert.ok(tokenCp !== undefined)
      assert.equal(tokenCp[1]?.startsWith(paths.runDir), true, 'token must be staged under paths.runDir')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses commit and preserves competing Trezor registration and credentials when reservation is lost', async () => {
    const { root, paths } = makeFakeRun('trezor-lost-res')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const competingCid = '2'.repeat(64)
      const competingToken = 'c'.repeat(64)
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => {
            const base = fakeApiForSeed('secondary', PIN_HASH)
            return {
              ...base,
              load: async () => {
                await withRunLock(paths, (tracking) => {
                  tracking.writeReservation(null)
                })
                writeJson(trezorAgentRecordFile(paths), {
                  containerId: competingCid,
                  apiPort: 49999,
                  token: competingToken,
                })
                return { ok: true }
              },
            }
          },
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /lost its Trezor start reservation/)
      assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(CID)))
      const preserved = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
      assert.equal(preserved.status, 'ok')
      assert.equal(preserved.value.containerId, competingCid)
      assert.equal(preserved.value.token, competingToken)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses commit and preserves competing Trezor registration when run.json already has a Trezor', async () => {
    const { root, paths } = makeFakeRun('trezor-competing')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const competingCid = '3'.repeat(64)
      const competingToken = 'd'.repeat(64)
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => {
            const base = fakeApiForSeed('secondary', PIN_HASH)
            return {
              ...base,
              load: async () => {
                const competing: EmulatorState = {
                  device: 'trezor',
                  model: 'safe3',
                  seed: 'primary',
                  containerId: competingCid,
                  daemon: DAEMON,
                  apiPort: 48888,
                  healthUrl: 'http://127.0.0.1:48888/health',
                }
                await withRunLock(paths, (tracking) => {
                  const st = readRunState(paths)
                  assert.equal(st.status, 'ok')
                  tracking.writeRunState({ ...st.value, emulators: [competing] })
                })
                writeJson(trezorAgentRecordFile(paths), {
                  containerId: competingCid,
                  apiPort: 48888,
                  token: competingToken,
                })
                return { ok: true }
              },
            }
          },
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /already has a Trezor emulator registered/)
      assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(CID)))
      const state = readRunState(paths)
      assert.equal(state.status, 'ok')
      assert.equal(state.value.emulators?.length, 1)
      const [firstEmulator] = state.value.emulators ?? []
      assert.equal(firstEmulator?.containerId, competingCid)
      const preserved = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
      assert.equal(preserved.status, 'ok')
      assert.equal(preserved.value.token, competingToken)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rolls back owned container when writing trezor-agent.json throws', async () => {
    const { root, paths } = makeFakeRun('trezor-write-throw')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          writeRecord: () => {
            throw new Error('ENOSPC writing trezor-agent.json')
          },
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /ENOSPC writing trezor-agent\.json/)
      assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(CID)))
      assert.equal(existsSync(trezorAgentRecordFile(paths)), false)
      // The failed container's output is saved before the container is removed.
      const logsAt = calls.findIndex((c) => c[0] === 'logs' && c.includes(CID))
      const rmAt = calls.findIndex((c) => c[0] === 'rm' && c.includes(CID))
      assert.ok(logsAt >= 0 && logsAt < rmAt)
      const saved = readdirSync(paths.logsDir).filter((name) => name.startsWith('trezor-container-'))
      const [savedName, ...extra] = saved
      assert.ok(savedName !== undefined && extra.length === 0)
      const text = readFileSync(join(paths.logsDir, savedName), 'utf8')
      assert.match(text, /emulator booted/)
      assert.match(text, /Unknown message/)
      assert.match(res.unwrapErr(), /container output saved to .*trezor-container-/)
      assert.match(res.unwrapErr(), /Unknown message/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rolls back owned container when commit lock throws', async () => {
    const { root, paths } = makeFakeRun('trezor-lock-throw')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          commitLock: async () => {
            throw new Error('run lock timed out at commit')
          },
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /run lock timed out at commit/)
      assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(CID)))
      assert.equal(existsSync(trezorAgentRecordFile(paths)), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses overlapping same-process reservations and ignores releases from another start identity', async () => {
    const { root, paths } = makeFakeRun('trezor-overlap-res')
    try {
      const first = await reserveTrezor(paths)
      assert.ok(first.isOk(), first.isErr() ? first.unwrapErr() : '')
      const second = await reserveTrezor(paths)
      assert.ok(second.isErr(), 'overlapping same-process reservation must be refused')
      assert.match(second.unwrapErr(), /already has an emulator start in progress/)

      await releaseTrezor(paths, { ownerId: 'other-start-owner-id' })
      const stillHeld = readReservation(paths)
      assert.equal(stillHeld.status, 'ok')
      assert.equal(stillHeld.value.ownerId, first.unwrap().ownerId)

      await releaseTrezor(paths, first.unwrap())
      assert.equal(readReservation(paths).status, 'missing')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('undoes run.json registration, containers.json and credential when reservation clear throws and Docker removes', async () => {
    const { root, paths } = makeFakeRun('trezor-post-reg-rm-ok')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          commitLock: async (lockPaths, fn) =>
            withRunLock(lockPaths, async (tracking) =>
              fn({
                ...tracking,
                writeReservation: (reservation) => {
                  if (reservation === null) {
                    throw new Error('EIO clearing reservation after registration')
                  }
                  tracking.writeReservation(reservation)
                },
              }),
            ),
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /EIO clearing reservation after registration/)
      assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(CID)))
      assert.equal(existsSync(trezorAgentRecordFile(paths)), false)
      const state = readRunState(paths)
      assert.equal(state.status, 'ok')
      assert.equal((state.value.emulators ?? []).length, 0)
      const containers = readContainersFile(paths)
      assert.equal(containers.status === 'ok' ? containers.value.length : 0, 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('retains registration, container journal and credential when reservation clear throws and Docker removal fails', async () => {
    const { root, paths } = makeFakeRun('trezor-post-reg-rm-fail')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const calls: string[][] = []
      const baseDocker = fakeDockerRunner(calls)
      const failingRmDocker: DockerCommandRunner = (args, daemon) => {
        if (args[0] === 'rm') {
          calls.push(args)
          return { status: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon', error: null }
        }
        return baseDocker(args, daemon)
      }
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: failingRmDocker,
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          commitLock: async (lockPaths, fn) =>
            withRunLock(lockPaths, async (tracking) =>
              fn({
                ...tracking,
                writeReservation: (reservation) => {
                  if (reservation === null) {
                    throw new Error('EIO clearing reservation after registration')
                  }
                  tracking.writeReservation(reservation)
                },
              }),
            ),
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /stays recorded/)
      assert.equal(existsSync(trezorAgentRecordFile(paths)), true)
      const state = readRunState(paths)
      assert.equal(state.status, 'ok')
      assert.equal(state.value.emulators?.length, 1)
      const containers = readContainersFile(paths)
      assert.equal(containers.status, 'ok')
      assert.equal(containers.value.length, 1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('late rollback preserves a replacement start credential written after lock release', async () => {
    const { root, paths } = makeFakeRun('trezor-late-rollback-preserves-next')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'elf-bytes')
      const replacementCid = '9'.repeat(64)
      const replacementToken = 'f'.repeat(64)

      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner([]),
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          commitLock: async (lockPaths, fn) => {
            await withRunLock(lockPaths, fn)
            // Simulate another start overwriting trezor-agent.json after lock release before our rollback runs.
            writeJson(
              trezorAgentRecordFile(lockPaths),
              { containerId: replacementCid, apiPort: 45123, token: replacementToken, daemon: DAEMON },
              0o600,
            )
            throw new Error('simulated lock release failure after tombstone move')
          },
        },
      )
      assert.ok(res.isErr())
      const record = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
      assert.equal(record.status, 'ok')
      assert.equal(record.value.containerId, replacementCid)
      assert.equal(record.value.token, replacementToken)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('bridged start that loses reservation before commit never overwrites or deletes the winner credentials', async () => {
    const { root, paths } = makeFakeRun('trezor-bridged-lost-res')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'elf-bytes')
      const winnerCid = '8'.repeat(64)
      const winnerToken = 'c'.repeat(64)
      const winnerBridge = { pid: 77777, drivePort: 41001, controlPort: 41002, token: 'd'.repeat(64) }
      const calls: string[][] = []
      const stoppedBridges: number[] = []
      const stageDir = mkdtempSync(join(paths.runDir, 'stage-loser-'))
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
          bridge: { target: 'http://127.0.0.1:4000', mode: 'auto' },
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          launchBridge: async () => {
            assert.equal(existsSync(trezorAgentRecordFile(paths)), false)
            assert.equal(existsSync(trezorBridgeRecordFile(paths)), false)
            writeJson(
              trezorAgentRecordFile(paths),
              { containerId: winnerCid, apiPort: 45099, token: winnerToken, daemon: DAEMON },
              0o600,
            )
            writeJson(trezorBridgeRecordFile(paths), winnerBridge, 0o600)
            await withRunLock(paths, (tracking) => {
              tracking.writeReservation(null)
            })
            return Ok({
              state: {
                name: 'trezor-bridge',
                pid: 88888,
                startedAt: 't-loser',
                port: 42001,
                url: 'http://127.0.0.1:42001',
                controlPort: 42002,
                mode: 'auto' as const,
              },
              record: { pid: 88888, drivePort: 42001, controlPort: 42002, token: 'e'.repeat(64) },
              stageDir,
            })
          },
          stopBridge: async (proc) => {
            stoppedBridges.push(proc.pid)
            return { state: 'stopped', detail: 'stopped in test' }
          },
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /lost its Trezor start reservation/)
      assert.deepEqual(stoppedBridges, [88888])
      assert.equal(existsSync(stageDir), false)
      const agentAfter = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
      assert.equal(agentAfter.status, 'ok')
      assert.equal(agentAfter.value.containerId, winnerCid)
      assert.equal(agentAfter.value.token, winnerToken)
      const bridgeAfter = readJsonFile(BridgeRecordSchema, trezorBridgeRecordFile(paths))
      assert.equal(bridgeAfter.status, 'ok')
      assert.equal(bridgeAfter.value.pid, winnerBridge.pid)
      assert.equal(bridgeAfter.value.token, winnerBridge.token)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('bridged start keeps container and recovery state when bridge stop cannot be confirmed during launch or rollback', async () => {
    const { root, paths } = makeFakeRun('trezor-bridged-unconfirmed-stop')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'elf-bytes')
      const calls: string[][] = []
      const resLaunch = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
          bridge: { target: 'http://127.0.0.1:4000', mode: 'auto' },
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          launchBridge: async () =>
            Err({
              message: 'bridge startup failed',
              unresolvedBridge: {
                pid: 99991,
                startedAt: 'Tue Jan  1 00:00:00 2026',
                detail: 'still running after SIGTERM',
              },
            }),
        },
      )
      assert.ok(resLaunch.isErr())
      assert.match(resLaunch.unwrapErr(), /could not confirm Trezor bridge \(PID 99991\) stopped/)
      assert.equal(
        calls.some((args) => args[0] === 'rm'),
        false,
      )
      const containersAfter = readContainersFile(paths)
      assert.equal(containersAfter.status, 'ok')
      assert.equal(containersAfter.value.length, 1)

      const blockedCleanup = await cleanupRunResources(paths, {
        readGroupSnapshot: (leader) => ({
          ok: true,
          rows: [{ pid: leader, pgid: leader, stat: 'S', lstart: 'Tue Jan  1 00:00:00 2026' }],
        }),
        stopProcess: async (rec) =>
          rec.pid === 99991 ? { state: 'still-running', detail: 'refused SIGTERM' } : { state: 'stopped' },
        removeContainer: () => {
          throw new Error('cleanup must not remove container while unresolved bridge is still running')
        },
        log: () => undefined,
      })
      assert.equal(blockedCleanup.ok, false)
      assert.equal(blockedCleanup.removedRunDir, false)
      assert.equal(
        blockedCleanup.errors.some((e) => e.includes('99991')),
        true,
      )

      const clearedCleanup = await cleanupRunResources(paths, {
        readGroupSnapshot: (leader) => ({
          ok: true,
          rows: [{ pid: leader, pgid: leader, stat: 'S', lstart: 'Tue Jan  1 00:00:00 2026' }],
        }),
        stopProcess: async () => ({ state: 'not-running' }),
        removeContainer: (cid) => ({ containerId: cid, removed: true, detail: 'removed container' }),
        log: () => undefined,
      })
      assert.equal(clearedCleanup.ok, true)
      assert.equal(clearedCleanup.removedContainers.length, 1)
      assert.equal(clearedCleanup.removedRunDir, true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  const waitForPidFile = async (file: string, timeoutMs = 5_000): Promise<string> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (existsSync(file)) {
        const text = readFileSync(file, 'utf8').trim()
        if (text !== '') {
          return text
        }
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
    }
    throw new Error(`Timed out waiting for ${file}`)
  }

  const spawnLeaderlessGroup = async (
    scratch: string,
  ): Promise<{ pgid: number; childPid: number; childStartedAt: string }> => {
    const childPidFile = join(scratch, `child-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.pid`)
    const script = [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
      'const tmp = process.argv[1] + ".tmp";',
      'fs.writeFileSync(tmp, String(child.pid));',
      'fs.renameSync(tmp, process.argv[1]);',
      'process.exit(0);',
    ].join(' ')
    const leader = spawnDetached(process.execPath, ['-e', script, childPidFile], {
      env: ChildEnv.with(),
      stdio: 'ignore',
    })
    assert.ok(leader.pid !== undefined)
    const pgid = leader.pid
    const childPid = Number(await waitForPidFile(childPidFile))
    assert.ok(Number.isInteger(childPid) && childPid > 0)
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && pidExists(pgid)) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
    }
    assert.equal(pidExists(pgid), false)
    const childStartedAt = processStartTime(childPid)
    assert.ok(childStartedAt !== null)
    return { pgid, childPid, childStartedAt }
  }

  const spawnExitedPid = async (): Promise<number> => {
    const short = spawnDetached(process.execPath, ['-e', 'process.exit(0)'], {
      env: ChildEnv.with(),
      stdio: 'ignore',
    })
    assert.ok(short.pid !== undefined)
    const pid = short.pid
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && pidExists(pid)) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
    }
    assert.equal(pidExists(pid), false)
    return pid
  }

  const recoveryCases: ReadonlyArray<{
    name:
      | 'live-match'
      | 'live-mismatch'
      | 'esrch-empty'
      | 'esrch-live-members'
      | 'ps-failure'
      | 'legacy-empty'
      | 'legacy-live'
    expectSignal: boolean
    expectRecordCleared: boolean
    expectContainerRemoved: boolean
  }> = [
    { name: 'live-match', expectSignal: true, expectRecordCleared: true, expectContainerRemoved: true },
    { name: 'live-mismatch', expectSignal: false, expectRecordCleared: true, expectContainerRemoved: true },
    { name: 'esrch-empty', expectSignal: false, expectRecordCleared: true, expectContainerRemoved: true },
    { name: 'esrch-live-members', expectSignal: false, expectRecordCleared: false, expectContainerRemoved: false },
    { name: 'ps-failure', expectSignal: false, expectRecordCleared: false, expectContainerRemoved: false },
    { name: 'legacy-empty', expectSignal: false, expectRecordCleared: true, expectContainerRemoved: true },
    { name: 'legacy-live', expectSignal: false, expectRecordCleared: false, expectContainerRemoved: false },
  ]

  for (const tc of recoveryCases) {
    it(`deferred bridge recovery [${tc.name}] enforces positive proof through cleanup and emulator stop`, async () => {
      const helperPath = join(REPO_ROOT, '.agents/skills/verify-control-center/helpers/verify')

      for (const entrypoint of ['cleanup', 'emulator-stop'] as const) {
        const scratch = mkdtempSync(join(tmpdir(), `bcc-trezor-rec-${tc.name}-${entrypoint}-`))
        const runId = `trezor-rec-${tc.name}-${entrypoint}-${process.pid}-${Date.now()}`
        const paths = runPaths(runId)
        mkdirSync(paths.runDir, { recursive: true })
        let liveProcessTarget: number | null = null
        let liveProcessRecord: { name: string; pid: number; startedAt: string } | null = null
        let liveLeaderlessPgid: number | null = null
        let liveChildTarget: number | null = null
        try {
          writeJson(paths.containersFile, [
            {
              name: 'emulator:trezor',
              containerId: CID,
              image: 'img',
              startedAt: '2026-01-01T00:00:00.000Z',
              daemon: DAEMON,
            },
          ])

          let watchRec: { name: string; pid: number; startedAt: string } | null = null
          let recordedPgid: number | null = null
          let failPs = false
          const unresolvedPath = unresolvedTrezorBridgeFile(paths)

          if (
            tc.name === 'live-match' ||
            tc.name === 'live-mismatch' ||
            tc.name === 'ps-failure' ||
            tc.name === 'legacy-live'
          ) {
            const proc = spawnDetached(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
              env: ChildEnv.with(),
              stdio: 'ignore',
            })
            assert.ok(proc.pid !== undefined)
            liveProcessTarget = proc.pid
            recordedPgid = proc.pid
            const startedAt = processStartTime(proc.pid)
            assert.ok(startedAt !== null)
            watchRec = { name: 'decoy', pid: proc.pid, startedAt }
            liveProcessRecord = watchRec
            if (tc.name === 'live-match') {
              writeJson(paths.processesFile, [{ name: 'trezor-bridge', pid: proc.pid, startedAt }])
              writeJson(
                unresolvedPath,
                {
                  name: 'trezor-bridge',
                  pid: proc.pid,
                  startedAt,
                  detail: 'matched live leader',
                  recordedAt: new Date().toISOString(),
                },
                0o600,
              )
            } else if (tc.name === 'live-mismatch') {
              writeJson(
                unresolvedPath,
                {
                  name: 'trezor-bridge',
                  pid: proc.pid,
                  startedAt: 'Mon Jan  1 00:00:00 1990',
                  detail: 'mismatched leader',
                  recordedAt: new Date().toISOString(),
                },
                0o600,
              )
            } else if (tc.name === 'ps-failure') {
              failPs = true
              writeJson(
                unresolvedPath,
                {
                  name: 'trezor-bridge',
                  pid: proc.pid,
                  startedAt: null,
                  detail: 'null start time under ps failure',
                  recordedAt: new Date().toISOString(),
                },
                0o600,
              )
            } else {
              writeFileSync(
                unresolvedPath,
                `${JSON.stringify({ pid: proc.pid, detail: 'legacy live', recordedAt: new Date().toISOString() })}\n`,
                { mode: 0o600 },
              )
            }
          } else if (tc.name === 'esrch-empty' || tc.name === 'legacy-empty') {
            const gonePid = await spawnExitedPid()
            recordedPgid = gonePid
            if (tc.name === 'esrch-empty') {
              writeJson(
                unresolvedPath,
                {
                  name: 'trezor-bridge',
                  pid: gonePid,
                  startedAt: 'Mon Jan  1 00:00:00 1990',
                  detail: 'exited empty group',
                  recordedAt: new Date().toISOString(),
                },
                0o600,
              )
            } else {
              writeFileSync(
                unresolvedPath,
                `${JSON.stringify({ pid: gonePid, detail: 'legacy exited', recordedAt: new Date().toISOString() })}\n`,
                { mode: 0o600 },
              )
            }
          } else {
            const grp = await spawnLeaderlessGroup(scratch)
            liveLeaderlessPgid = grp.pgid
            liveChildTarget = grp.childPid
            recordedPgid = grp.pgid
            watchRec = { name: 'xc1-child', pid: grp.childPid, startedAt: grp.childStartedAt }
            writeJson(paths.processesFile, [
              { name: 'trezor-bridge', pid: grp.pgid, startedAt: 'Mon Jan  1 00:00:00 1990' },
            ])
            writeJson(
              unresolvedPath,
              {
                name: 'trezor-bridge',
                pid: grp.pgid,
                startedAt: 'Mon Jan  1 00:00:00 1990',
                detail: 'stale snapshot of recycled leaderless group',
                recordedAt: new Date().toISOString(),
              },
              0o600,
            )
          }

          let diagnosticText = ''
          if (entrypoint === 'cleanup') {
            const removedIds: string[] = []
            const summary = await cleanupRunResources(paths, {
              readGroupSnapshot: failPs ? () => ({ ok: false, detail: 'simulated ps error' }) : undefined,
              removeContainer: (cid) => {
                removedIds.push(cid)
                return { containerId: cid, removed: true, detail: 'removed container' }
              },
              log: () => undefined,
            })
            diagnosticText = summary.errors.join('\n')
            assert.equal(summary.ok, tc.expectRecordCleared, `${tc.name}/${entrypoint} ok`)
            assert.equal(existsSync(unresolvedPath), !tc.expectRecordCleared, `${tc.name}/${entrypoint} record`)
            assert.equal(removedIds.length === 1, tc.expectContainerRemoved, `${tc.name}/${entrypoint} container`)
            if (watchRec !== null) {
              if (tc.expectSignal) {
                await waitUntilProcessGone(watchRec)
              }
              assert.equal(isOurProcess(watchRec), !tc.expectSignal, `${tc.name}/${entrypoint} signal`)
              if (tc.expectSignal && !isOurProcess(watchRec)) {
                liveProcessTarget = null
              }
            }
          } else {
            const fakeBin = join(scratch, 'bin')
            mkdirSync(fakeBin, { recursive: true })
            const dockerLog = join(scratch, 'docker.log')
            const fakeDocker = join(fakeBin, 'docker')
            writeFileSync(
              fakeDocker,
              `#!/bin/sh\necho "$*" >> "${dockerLog}"\nif echo "$*" | grep -q "info"; then echo "daemon-test-1"; fi\nexit 0\n`,
            )
            chmodSync(fakeDocker, 0o755)
            if (failPs) {
              const fakePs = join(fakeBin, 'ps')
              writeFileSync(
                fakePs,
                '#!/bin/sh\ncase " $* " in\n  *" -g "*)\n    echo "simulated ps error" >&2\n    exit 2\n    ;;\n  *)\n    exec /bin/ps "$@"\n    ;;\nesac\n',
              )
              chmodSync(fakePs, 0o755)
            }
            const basePath = ChildEnv.with().vars['PATH'] ?? ''
            const stopRes = await runAsync(helperPath, ['emulator', 'stop', '--device', 'trezor', '--run', runId], {
              cwd: REPO_ROOT,
              env: verifyHelperEnv({ PATH: `${fakeBin}:${basePath}` }),
            })
            diagnosticText = `${stopRes.stdout}\n${stopRes.stderr}`
            assert.equal(
              stopRes.code === 0,
              tc.expectRecordCleared,
              `${tc.name}/${entrypoint} exit=${String(stopRes.code)} out=${diagnosticText}`,
            )
            assert.equal(existsSync(unresolvedPath), !tc.expectRecordCleared, `${tc.name}/${entrypoint} record`)
            const dockerCalls = existsSync(dockerLog) ? readFileSync(dockerLog, 'utf8') : ''
            assert.equal(
              dockerCalls.includes(`rm -f -- ${CID}`),
              tc.expectContainerRemoved,
              `${tc.name}/${entrypoint} container dockerCalls=${dockerCalls}`,
            )
            if (watchRec !== null) {
              if (tc.expectSignal) {
                await waitUntilProcessGone(watchRec)
              }
              assert.equal(isOurProcess(watchRec), !tc.expectSignal, `${tc.name}/${entrypoint} signal`)
              if (tc.expectSignal && !isOurProcess(watchRec)) {
                liveProcessTarget = null
              }
            }
            if (!tc.expectRecordCleared) {
              assert.equal(
                diagnosticText.includes('Stop it, then run emulator stop again.'),
                false,
                `${tc.name}/${entrypoint} must not emit generic stop wording: ${diagnosticText}`,
              )
            }
          }

          if (!tc.expectRecordCleared) {
            assert.ok(
              diagnosticText.includes(unresolvedPath),
              `${tc.name}/${entrypoint} diagnostic must include record path: ${diagnosticText}`,
            )
            assert.equal(
              diagnosticText.toLowerCase().includes('delete'),
              false,
              `${tc.name}/${entrypoint} diagnostic must not advise deleting record: ${diagnosticText}`,
            )
          }

          if (tc.name === 'esrch-live-members') {
            const journal = readProcessesFile(paths)
            assert.equal(journal.status, 'ok', `${tc.name}/${entrypoint} journal kept`)
            assert.equal(
              journal.value.some((entry) => entry.name === 'trezor-bridge' && entry.pid === recordedPgid),
              true,
              `${tc.name}/${entrypoint} ordinary trezor-bridge entry kept`,
            )
            assert.ok(
              diagnosticText.includes(String(watchRec?.pid)) &&
                diagnosticText.includes(String(recordedPgid)) &&
                diagnosticText.includes(unresolvedPath),
              `${tc.name}/${entrypoint} diagnostic=${diagnosticText}`,
            )
          } else if (tc.name === 'live-match') {
            if (entrypoint === 'emulator-stop') {
              assert.equal(existsSync(paths.processesFile), true, `${tc.name}/${entrypoint} processes.json exists`)
              const journal = readProcessesFile(paths)
              assert.equal(journal.status, 'ok')
              assert.equal(
                journal.value.some((entry) => entry.name === 'trezor-bridge' && entry.pid === recordedPgid),
                false,
                `${tc.name}/${entrypoint} ordinary trezor-bridge entry forgotten after proven stop`,
              )
            } else {
              assert.equal(existsSync(paths.runDir), false, `${tc.name}/${entrypoint} runDir removed on clean stop`)
            }
          } else if (tc.name === 'ps-failure') {
            assert.ok(
              diagnosticText.includes('simulated ps error') && diagnosticText.includes('trezor-bridge recovery'),
              `${tc.name}/${entrypoint} diagnostic=${diagnosticText}`,
            )
          } else if (tc.name === 'legacy-live') {
            assert.ok(
              diagnosticText.includes(String(watchRec?.pid)) &&
                diagnosticText.includes('start time was not recorded') &&
                !diagnosticText.includes('unreadable'),
              `${tc.name}/${entrypoint} diagnostic=${diagnosticText}`,
            )
          }
        } finally {
          try {
            if (liveProcessTarget !== null && (liveProcessRecord === null || isOurProcess(liveProcessRecord))) {
              terminateIgnoringEsrch(-liveProcessTarget)
              terminateIgnoringEsrch(liveProcessTarget)
            }
            if (liveLeaderlessPgid !== null) {
              terminateIgnoringEsrch(-liveLeaderlessPgid)
            }
            if (liveChildTarget !== null) {
              terminateIgnoringEsrch(liveChildTarget)
            }
          } finally {
            rmSync(paths.runDir, { recursive: true, force: true })
            rmSync(scratch, { recursive: true, force: true })
          }
        }
      }
    }, 30_000)
  }

  it('deferred bridge recovery refuses when snapshot reports no rows for a live leaderless group', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'bcc-trezor-empty-snap-'))
    const { root, paths } = makeFakeRun('trezor-empty-snap-live-group')
    let pgid: number | null = null
    let childPid: number | null = null
    try {
      const grp = await spawnLeaderlessGroup(scratch)
      pgid = grp.pgid
      childPid = grp.childPid
      const watchRec = { name: 'live-child', pid: grp.childPid, startedAt: grp.childStartedAt }
      const unresolvedPath = unresolvedTrezorBridgeFile(paths)
      writeJson(
        unresolvedPath,
        {
          name: 'trezor-bridge',
          pid: grp.pgid,
          startedAt: 'Mon Jan  1 00:00:00 1990',
          detail: 'live leaderless group hidden from ps snapshot',
          recordedAt: new Date().toISOString(),
        },
        0o600,
      )
      const res = await resolveUnresolvedTrezorBridge(paths, {
        readGroupSnapshot: () => ({ ok: true, rows: [] }),
      })
      assert.equal(res.ok, false)
      assert.equal(existsSync(unresolvedPath), true)
      assert.equal(isOurProcess(watchRec), true)
      assert.ok(res.error.includes(`PGID ${grp.pgid}`) && res.error.includes(unresolvedPath))
      assert.equal(res.error.toLowerCase().includes('delete'), false)
    } finally {
      if (pgid !== null) {
        terminateIgnoringEsrch(-pgid)
      }
      if (childPid !== null) {
        terminateIgnoringEsrch(childPid)
      }
      rmSync(root, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('deferred bridge recovery refuses malformed lstart values instead of treating them as reuse', async () => {
    const { root, paths } = makeFakeRun('trezor-malformed-lstart')
    let procPid: number | null = null
    try {
      const proc = spawnDetached(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        env: ChildEnv.with(),
        stdio: 'ignore',
      })
      assert.ok(proc.pid !== undefined)
      procPid = proc.pid
      const startedAt = processStartTime(proc.pid)
      assert.ok(startedAt !== null)
      const watchRec = { name: 'decoy', pid: proc.pid, startedAt }
      const unresolvedPath = unresolvedTrezorBridgeFile(paths)

      writeJson(
        unresolvedPath,
        {
          name: 'trezor-bridge',
          pid: proc.pid,
          startedAt: 'not-a-canonical-lstart',
          detail: 'malformed recorded start time',
          recordedAt: new Date().toISOString(),
        },
        0o600,
      )
      const badRecorded = await resolveUnresolvedTrezorBridge(paths)
      assert.equal(badRecorded.ok, false)
      assert.equal(existsSync(unresolvedPath), true)
      assert.equal(isOurProcess(watchRec), true)
      assert.ok(badRecorded.error.includes(unresolvedPath))
      assert.equal(badRecorded.error.toLowerCase().includes('delete'), false)

      writeJson(
        unresolvedPath,
        {
          name: 'trezor-bridge',
          pid: proc.pid,
          startedAt,
          detail: 'malformed observed start time',
          recordedAt: new Date().toISOString(),
        },
        0o600,
      )
      const badObserved = await resolveUnresolvedTrezorBridge(paths, {
        readGroupSnapshot: (leader) => ({
          ok: true,
          rows: [{ pid: leader, pgid: leader, stat: 'S', lstart: '2026-01-01T00:00:00Z' }],
        }),
      })
      assert.equal(badObserved.ok, false)
      assert.equal(existsSync(unresolvedPath), true)
      assert.equal(isOurProcess(watchRec), true)
      assert.ok(badObserved.error.includes(unresolvedPath))
      assert.equal(badObserved.error.toLowerCase().includes('delete'), false)
    } finally {
      if (procPid !== null) {
        terminateIgnoringEsrch(-procPid)
        terminateIgnoringEsrch(procPid)
      }
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('deferred bridge recovery clears zombie-only group without failing on group probe', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'bcc-trezor-zombie-only-'))
    const { root, paths } = makeFakeRun('trezor-zombie-only-clear')
    let pgid: number | null = null
    let childPid: number | null = null
    try {
      const grp = await spawnLeaderlessGroup(scratch)
      pgid = grp.pgid
      childPid = grp.childPid
      const unresolvedPath = unresolvedTrezorBridgeFile(paths)
      writeJson(
        unresolvedPath,
        {
          name: 'trezor-bridge',
          pid: grp.pgid,
          startedAt: 'Mon Jan  1 00:00:00 1990',
          detail: 'zombie-only group should clear without kill(-pgid, 0)',
          recordedAt: new Date().toISOString(),
        },
        0o600,
      )
      const res = await resolveUnresolvedTrezorBridge(paths, {
        readGroupSnapshot: (leader) => ({
          ok: true,
          rows: [{ pid: grp.childPid, pgid: leader, stat: 'Z', lstart: grp.childStartedAt }],
        }),
      })
      assert.equal(res.ok, true)
      assert.equal(existsSync(unresolvedPath), false)
    } finally {
      if (pgid !== null) {
        terminateIgnoringEsrch(-pgid)
      }
      if (childPid !== null) {
        terminateIgnoringEsrch(childPid)
      }
      rmSync(root, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('unreadable deferred record excludes ordinary trezor-bridge journal entries and keeps container', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'bcc-trezor-invalid-marker-'))
    const { root, paths } = makeFakeRun('trezor-invalid-marker-excludes')
    let pgid: number | null = null
    let childPid: number | null = null
    try {
      const grp = await spawnLeaderlessGroup(scratch)
      pgid = grp.pgid
      childPid = grp.childPid
      const watchRec = { name: 'decoy', pid: grp.childPid, startedAt: grp.childStartedAt }
      const unresolvedPath = unresolvedTrezorBridgeFile(paths)
      writeJson(paths.containersFile, [
        {
          name: 'emulator:trezor',
          containerId: CID,
          image: 'img',
          startedAt: '2026-01-01T00:00:00.000Z',
          daemon: DAEMON,
        },
      ])
      writeJson(paths.processesFile, [{ name: 'trezor-bridge', pid: grp.pgid, startedAt: 'Mon Jan  1 00:00:00 1990' }])
      writeFileSync(unresolvedPath, '{not-valid-json\n', { mode: 0o600 })

      const removedIds: string[] = []
      const summary = await cleanupRunResources(paths, {
        removeContainer: (cid) => {
          removedIds.push(cid)
          return { containerId: cid, removed: true, detail: 'removed container' }
        },
        log: () => undefined,
      })
      assert.equal(summary.ok, false)
      assert.equal(removedIds.length, 0)
      assert.equal(existsSync(unresolvedPath), true)
      assert.equal(isOurProcess(watchRec), true)
      const journal = readProcessesFile(paths)
      assert.equal(journal.status, 'ok')
      assert.equal(
        journal.value.some((entry) => entry.name === 'trezor-bridge' && entry.pid === grp.pgid),
        true,
      )
    } finally {
      if (pgid !== null) {
        terminateIgnoringEsrch(-pgid)
      }
      if (childPid !== null) {
        terminateIgnoringEsrch(childPid)
      }
      rmSync(root, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('cleanup defers recovery and keeps marker and container when processes.json or run.json is invalid', async () => {
    for (const corruptTarget of ['processes', 'run'] as const) {
      const { root, paths } = makeFakeRun(`trezor-invalid-${corruptTarget}`)
      let procPid: number | null = null
      try {
        const proc = spawnDetached(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
          env: ChildEnv.with(),
          stdio: 'ignore',
        })
        assert.ok(proc.pid !== undefined)
        procPid = proc.pid
        const startedAt = processStartTime(proc.pid)
        assert.ok(startedAt !== null)
        const unresolvedPath = unresolvedTrezorBridgeFile(paths)
        writeJson(paths.containersFile, [
          {
            name: 'emulator:trezor',
            containerId: CID,
            image: 'img',
            startedAt: '2026-01-01T00:00:00.000Z',
            daemon: DAEMON,
          },
        ])
        const validState = readRunState(paths)
        assert.equal(validState.status, 'ok')
        const savedRunJson = readFileSync(paths.stateFile, 'utf8')
        writeJson(paths.processesFile, [{ name: 'trezor-bridge', pid: proc.pid, startedAt }])
        const savedProcessesJson = readFileSync(paths.processesFile, 'utf8')
        writeJson(
          unresolvedPath,
          {
            name: 'trezor-bridge',
            pid: proc.pid,
            startedAt: 'Mon Jan  1 00:00:00 1990',
            detail: 'mismatched leader while journal unreadable',
            recordedAt: new Date().toISOString(),
          },
          0o600,
        )
        writeFileSync(corruptTarget === 'processes' ? paths.processesFile : paths.stateFile, '{broken-json\n')

        const removedIds: string[] = []
        const blocked = await cleanupRunResources(paths, {
          removeContainer: (cid) => {
            removedIds.push(cid)
            return { containerId: cid, removed: true, detail: 'removed container' }
          },
          log: () => undefined,
        })
        assert.equal(blocked.ok, false)
        assert.equal(removedIds.length, 0)
        assert.equal(existsSync(unresolvedPath), true)
        assert.equal(
          blocked.errors.some((e) => e.includes('trezor-bridge recovery deferred') && e.includes(unresolvedPath)),
          true,
          `errors=${JSON.stringify(blocked.errors)}`,
        )

        writeFileSync(
          corruptTarget === 'processes' ? paths.processesFile : paths.stateFile,
          corruptTarget === 'processes' ? savedProcessesJson : savedRunJson,
        )
        const resolved = await cleanupRunResources(paths, {
          removeContainer: (cid) => {
            removedIds.push(cid)
            return { containerId: cid, removed: true, detail: 'removed container' }
          },
          log: () => undefined,
        })
        assert.equal(resolved.ok, true)
        assert.equal(removedIds.length, 1)
        assert.equal(existsSync(unresolvedPath), false)
      } finally {
        if (procPid !== null) {
          terminateIgnoringEsrch(-procPid)
          terminateIgnoringEsrch(procPid)
        }
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  it('proven deferred bridge stop retires both processes.json and run.json emulators[].bridge', async () => {
    const { root, paths } = makeFakeRun('trezor-retire-run-json-bridge')
    let procPid: number | null = null
    try {
      const proc = spawnDetached(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        env: ChildEnv.with(),
        stdio: 'ignore',
      })
      assert.ok(proc.pid !== undefined)
      procPid = proc.pid
      const startedAt = processStartTime(proc.pid)
      assert.ok(startedAt !== null)
      const watchRec = { name: 'bridge', pid: proc.pid, startedAt }
      const unresolvedPath = unresolvedTrezorBridgeFile(paths)

      const initial = readRunState(paths)
      assert.equal(initial.status, 'ok')
      writeJson(paths.stateFile, {
        ...initial.value,
        emulators: [
          {
            device: 'trezor',
            model: 'safe5',
            seed: 'secondary',
            containerId: CID,
            apiPort: 45120,
            healthUrl: 'http://127.0.0.1:45120/health',
            bridge: {
              name: 'trezor-bridge',
              pid: proc.pid,
              startedAt,
              port: 45121,
              url: 'http://127.0.0.1:45121',
              controlPort: 45122,
              mode: 'auto',
            },
          },
        ],
      })
      writeJson(paths.containersFile, [
        {
          name: 'emulator:trezor',
          containerId: CID,
          image: 'img',
          startedAt: '2026-01-01T00:00:00.000Z',
          daemon: DAEMON,
        },
      ])
      writeJson(paths.processesFile, [{ name: 'trezor-bridge', pid: proc.pid, startedAt }])
      writeJson(
        unresolvedPath,
        {
          name: 'trezor-bridge',
          pid: proc.pid,
          startedAt,
          detail: 'live bridge to retire from both journals',
          recordedAt: new Date().toISOString(),
        },
        0o600,
      )

      const summary = await cleanupRunResources(paths, {
        removeContainer: (cid) => ({ containerId: cid, removed: false, detail: 'simulated docker rm failure' }),
        log: () => undefined,
      })
      assert.equal(summary.ok, false)
      assert.equal(isOurProcess(watchRec), false)
      procPid = null
      assert.equal(existsSync(unresolvedPath), false)
      const journalAfter = readProcessesFile(paths)
      assert.equal(journalAfter.status, 'ok')
      assert.equal(
        journalAfter.value.some((entry) => entry.name === 'trezor-bridge'),
        false,
      )
      const stateAfter = readRunState(paths)
      assert.equal(stateAfter.status, 'ok')
      assert.equal(stateAfter.value.emulators?.[0]?.bridge, undefined)
    } finally {
      if (procPid !== null) {
        terminateIgnoringEsrch(-procPid)
        terminateIgnoringEsrch(procPid)
      }
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rollback keeps container and recovery state when stopBridge returns still-running', async () => {
    const { root, paths } = makeFakeRun('trezor-rollback-still-running')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'elf-bytes')
      const stageDir = join(paths.runDir, 'fake-stage')
      mkdirSync(stageDir, { recursive: true })
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
          bridge: { target: 'http://127.0.0.1:4000', mode: 'auto' },
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('secondary', PIN_HASH),
          launchBridge: async () =>
            Ok({
              state: {
                name: 'trezor-bridge',
                pid: 88881,
                startedAt: 'Tue Jan  1 00:00:00 2026',
                port: 45123,
                url: 'http://127.0.0.1:45123',
                controlPort: 45124,
                mode: 'auto',
              },
              record: { pid: 88881, drivePort: 45123, controlPort: 45124, token: 'tok' },
              stageDir,
            }),
          commitLock: async () => {
            throw new Error('simulated commit failure')
          },
          stopBridge: async () => ({ state: 'still-running', detail: 'process group refused SIGTERM' }),
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /could not confirm Trezor bridge \(PID 88881\) stopped/)
      assert.equal(
        calls.some((args) => args[0] === 'rm'),
        false,
      )
      const containersAfter = readContainersFile(paths)
      assert.equal(containersAfter.status, 'ok')
      assert.equal(containersAfter.value.length, 1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('start refuses while a retained or invalid trezor-agent.json exists and cleanup reconciles credential-only state', async () => {
    const { root, paths } = makeFakeRun('trezor-credential-lifecycle')
    try {
      const token = 'a'.repeat(64)
      const otherDaemon: DockerDaemon = { daemonId: 'daemon-test-2', context: 'other' }

      // 1. startProblem refuses while valid trezor-agent.json exists
      writeJson(trezorAgentRecordFile(paths), { containerId: CID, apiPort: 5050, token, daemon: DAEMON }, 0o600)
      const blockedValid = await reserveTrezor(paths)
      assert.ok(blockedValid.isErr())
      assert.match(blockedValid.unwrapErr(), /already has a Trezor emulator/)

      // 2. trackContainers marks a daemon conflict between containers.json and trezor-agent.json
      const conflictTracked = trackContainers(
        [
          {
            name: 'emulator:trezor',
            containerId: CID,
            image: 'img',
            startedAt: '2026-01-01T00:00:00.000Z',
            daemon: otherDaemon,
          },
        ],
        [],
        { containerId: CID, apiPort: 5050, token, daemon: DAEMON },
      )
      assert.ok(conflictTracked.get(CID)?.conflict !== null)

      // 3. credential-only cleanup retains runDir and credential when removal fails
      const failedCleanup = await cleanupRunResources(paths, {
        stopProcess: async () => ({ state: 'stopped' }),
        removeContainer: (cid, daemon) => {
          assert.equal(cid, CID)
          assert.deepEqual(daemon, DAEMON)
          return { containerId: cid, removed: false, detail: 'daemon unavailable' }
        },
        log: () => undefined,
      })
      assert.equal(failedCleanup.ok, false)
      assert.equal(failedCleanup.removedRunDir, false)
      assert.equal(existsSync(trezorAgentRecordFile(paths)), true)

      // 4. invalid trezor-agent.json refuses start and blocks cleanup
      writeFileSync(trezorAgentRecordFile(paths), '{not-json')
      const blockedInvalid = await reserveTrezor(paths)
      assert.ok(blockedInvalid.isErr())
      assert.match(blockedInvalid.unwrapErr(), /stop the device or clean up/)
      const invalidCleanup = await cleanupRunResources(paths, {
        stopProcess: async () => ({ state: 'stopped' }),
        removeContainer: () => {
          throw new Error('should not remove for invalid credential')
        },
        log: () => undefined,
      })
      assert.equal(invalidCleanup.ok, false)
      assert.equal(invalidCleanup.removedRunDir, false)
      assert.equal(existsSync(trezorAgentRecordFile(paths)), true)

      // 5. credential-only cleanup removes container, unlinks credential, and deletes runDir once confirmed
      writeJson(trezorAgentRecordFile(paths), { containerId: CID, apiPort: 5050, token, daemon: DAEMON }, 0o600)
      const okCleanup = await cleanupRunResources(paths, {
        stopProcess: async () => ({ state: 'stopped' }),
        removeContainer: (cid, daemon) => {
          assert.equal(cid, CID)
          assert.deepEqual(daemon, DAEMON)
          return { containerId: cid, removed: true, detail: 'removed container' }
        },
        log: () => undefined,
      })
      assert.equal(okCleanup.ok, true)
      assert.equal(okCleanup.removedContainers.length, 1)
      assert.equal(okCleanup.removedRunDir, true)
      assert.equal(existsSync(paths.runDir), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rolls back container and token file when in-container ELF hash mismatches', async () => {
    const { root, paths } = makeFakeRun('trezor-bad-hash')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe5',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('secondary', 'f'.repeat(64)),
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /does not match pinned/)
      assert.equal(existsSync(trezorAgentRecordFile(paths)), false)
      assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(CID)))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rolls back container when seed check fails', async () => {
    const { root, paths } = makeFakeRun('trezor-bad-seed')
    try {
      const binFile = join(root, 'trezor-emu')
      writeFileSync(binFile, 'fake-elf')
      const calls: string[][] = []
      const res = await startTrezorEmulator(
        paths,
        {
          model: 'safe3',
          seed: 'secondary',
          arch: 'arm64',
          daemon: DAEMON,
          imageRef: 'bcc-verify-trezor-runtime:deadbeef',
          binaryPath: binFile,
          expectedSha256: PIN_HASH,
        },
        {
          docker: fakeDockerRunner(calls),
          makeApi: () => fakeApiForSeed('primary', PIN_HASH),
        },
      )
      assert.ok(res.isErr())
      assert.match(res.unwrapErr(), /seed check mismatch/)
      assert.equal(existsSync(trezorAgentRecordFile(paths)), false)
      assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(CID)))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('probeTrezorHealth fail-closed ELF verification', () => {
  const expectedArm64Safe5 = PINNED_TREZOR_EMU_SHA256.arm64.safe5
  const idlePayload = (elfSha256 = expectedArm64Safe5): TrezorHealth => ({
    ok: true,
    model: 'T3T1',
    elf_sha256: elfSha256,
    screen: {
      layout_type: 'Delizia',
      main_component: 'Homescreen',
      title: '',
      subtitle: '',
      text_content: '',
      all_components: ['Homescreen'],
      page_count: 1,
    },
  })
  const emulator: EmulatorState = {
    device: 'trezor',
    model: 'safe5',
    seed: 'secondary',
    containerId: CID,
    daemon: DAEMON,
    apiPort: 45050,
    healthUrl: 'http://127.0.0.1:45050/health',
  }

  it('fails closed when no Docker daemon is recorded and never claims ELF verified', () => {
    const { root, paths } = makeFakeRun('probe-no-daemon')
    try {
      writeJson(trezorAgentRecordFile(paths), { containerId: CID, apiPort: 45050, token: 'e'.repeat(64) }, 0o600)
      const res = probeTrezorHealth(paths, emulator, undefined, idlePayload())
      assert.equal(res.ok, false)
      assert.match(res.detail, /no Docker daemon recorded/i)
      assert.equal(res.summary, undefined)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails closed when trezor-agent.json is missing', () => {
    const { root, paths } = makeFakeRun('probe-no-record')
    try {
      const res = probeTrezorHealth(paths, emulator, DAEMON, idlePayload(), {
        detectArch: () => Ok('arm64' as const),
        docker: () => okCmd(`${expectedArm64Safe5}  ${CONTAINER_TREZOR_ELF}\n`),
      })
      assert.equal(res.ok, false)
      assert.match(res.detail, /token record unreadable/i)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails closed when in-container sha256sum mismatches pinned hash', () => {
    const { root, paths } = makeFakeRun('probe-bad-rehash')
    try {
      writeJson(trezorAgentRecordFile(paths), { containerId: CID, apiPort: 45050, token: 'e'.repeat(64) }, 0o600)
      const res = probeTrezorHealth(paths, emulator, DAEMON, idlePayload(), {
        detectArch: () => Ok('arm64' as const),
        docker: () => okCmd(`${'0'.repeat(64)}  ${CONTAINER_TREZOR_ELF}\n`),
      })
      assert.equal(res.ok, false)
      assert.match(res.detail, /in-container Trezor ELF SHA-256.*does not match pinned/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails closed when agent-reported elf_sha256 mismatches pinned hash', () => {
    const { root, paths } = makeFakeRun('probe-bad-agent-hash')
    try {
      writeJson(trezorAgentRecordFile(paths), { containerId: CID, apiPort: 45050, token: 'e'.repeat(64) }, 0o600)
      const res = probeTrezorHealth(paths, emulator, DAEMON, idlePayload('f'.repeat(64)), {
        detectArch: () => Ok('arm64' as const),
        docker: () => okCmd(`${expectedArm64Safe5}  ${CONTAINER_TREZOR_ELF}\n`),
      })
      assert.equal(res.ok, false)
      assert.match(res.detail, /Trezor agent reported ELF SHA-256/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports ELF verified only when record, in-container re-hash, agent digest, and idle screen all pass', () => {
    const { root, paths } = makeFakeRun('probe-ok')
    try {
      writeJson(trezorAgentRecordFile(paths), { containerId: CID, apiPort: 45050, token: 'e'.repeat(64) }, 0o600)
      const res = probeTrezorHealth(paths, emulator, DAEMON, idlePayload(), {
        detectArch: () => Ok('arm64' as const),
        docker: () => okCmd(`${expectedArm64Safe5}  ${CONTAINER_TREZOR_ELF}\n`),
      })
      assert.equal(res.ok, true)
      assert.equal(res.summary, 'screen idle, ELF verified')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
