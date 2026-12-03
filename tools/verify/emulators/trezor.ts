import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Err, Ok, type Result } from '@hoseki/packages/result'
import { EMULATOR_DERIVATION_PATHS, EMULATOR_SEEDS } from '../emulator-seeds'
import { withLock } from '../lock'
import { ChildEnv, startGroup } from '../process'
import {
  type BridgeRecord,
  BridgeRecordSchema,
  type DockerCommandRunner,
  type DockerDaemon,
  type EmulatorSeedName,
  type EmulatorState,
  HELPER,
  REPO_ROOT,
  type RecordedProcess,
  type RunPaths,
  TREZOR_MODELS,
  type TrezorAgentRecord,
  TrezorAgentRecordSchema,
  type TrezorModel,
  createTrackedContainer,
  forgetEmulatorBridges,
  invalidMessage,
  isOurProcess,
  ownStartedAt,
  ownsReservation,
  processIdentity,
  processStartTime,
  readContainersFile,
  readIntentsFile,
  readJsonFile,
  readReservation,
  readRunState,
  recordProcess,
  removeContainer,
  reservationOwnerAlive,
  runDocker,
  stopOwnGroup,
  stopProcess,
  trezorAgentRecordFile,
  trezorBridgeRecordFile,
  unresolvedTrezorBridgeFile,
  wait,
  withRunLock,
  writeJson,
} from '../run'
import type { BridgeMode } from './ledger-bridge'
import {
  type TrezorAgentApi,
  type TrezorHealth,
  classifyTrezorScreen,
  trezorAgentApi,
  waitForTrezorIdle,
} from './trezor-driver'
import { PINNED_TREZOR_EMU_SHA256, TREZOR_INTERNAL_MODELS, type TrezorArch, trezorDockerArch } from './trezor-image'

// Runs the official Trezor core emulator inside the local pinned runtime image, executing the
// unmodified ELF through the dynamic loader. Nothing is bind-mounted: the ELF and per-container
// bearer token go in via `docker cp`, and the agent API is published on an ephemeral 127.0.0.1 port.

const AGENT_PORT = '5050'
export const CONTAINER_TREZOR_ELF = '/trezor/emulator'
const CONTAINER_TOKEN_FILE = '/trezor/agent-token'
const BOOT_TIMEOUT_MS = 60_000
const BRIDGE_READY_MS = 30_000
const TSX = join(REPO_ROOT, 'node_modules/.bin/tsx')
const RESERVATION = 'emulator:trezor'
const DRIVE_LOCK_TIMEOUT_MS = 15 * 60_000

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const BASE58_MAP = new Map<string, number>(Array.from(BASE58_ALPHABET, (ch, idx) => [ch, idx]))

/** Decodes a Base58Check extended public key (xpub/ypub/zpub/Zpub) and returns its 74-byte payload without the 4-byte version prefix. */
export function decodeExtendedKeyPayload(encoded: string): Result<Buffer, string> {
  if (encoded.length === 0) {
    return Err('extended key is empty')
  }
  let value = 0n
  for (const ch of encoded) {
    const digit = BASE58_MAP.get(ch)
    if (digit === undefined) {
      return Err(`invalid Base58 character ${JSON.stringify(ch)}`)
    }
    value = value * 58n + BigInt(digit)
  }
  const bytes: number[] = []
  while (value > 0n) {
    bytes.push(Number(value & 0xffn))
    value >>= 8n
  }
  bytes.reverse()
  let leadingZeros = 0
  for (const ch of encoded) {
    if (ch === '1') {
      leadingZeros += 1
    } else {
      break
    }
  }
  const raw = Buffer.concat([Buffer.alloc(leadingZeros), Buffer.from(bytes)])
  if (raw.byteLength !== 82) {
    return Err(`extended key decoded to ${raw.byteLength} bytes, expected 82`)
  }
  const body = raw.subarray(0, 78)
  const checksum = raw.subarray(78, 82)
  const expectedChecksum = createHash('sha256')
    .update(createHash('sha256').update(body).digest())
    .digest()
    .subarray(0, 4)
  if (!checksum.equals(expectedChecksum)) {
    return Err('extended key Base58Check checksum mismatch')
  }
  return Ok(body.subarray(4))
}

/** True when two Base58Check extended public keys carry the same BIP-32 key payload regardless of version prefix (xpub vs zpub). */
export function extendedKeyPayloadMatches(actual: string, expected: string): Result<boolean, string> {
  const a = decodeExtendedKeyPayload(actual)
  if (a.isErr()) {
    return Err(`actual key invalid: ${a.unwrapErr()}`)
  }
  const b = decodeExtendedKeyPayload(expected)
  if (b.isErr()) {
    return Err(`expected key invalid: ${b.unwrapErr()}`)
  }
  return Ok(a.unwrap().equals(b.unwrap()))
}

export function trezorApiUrl(emulator: EmulatorState): string {
  return `http://127.0.0.1:${emulator.apiPort}`
}

export function readTrezorAgentRecord(paths: RunPaths): Result<TrezorAgentRecord, string> {
  const record = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
  if (record.status !== 'ok') {
    return Err(record.status === 'missing' ? `missing ${trezorAgentRecordFile(paths)}` : invalidMessage(record))
  }
  return Ok(record.value)
}

export function trezorApiFor(paths: RunPaths, emulator: EmulatorState): Result<TrezorAgentApi, string> {
  const record = readTrezorAgentRecord(paths)
  if (record.isErr()) {
    return Err(record.unwrapErr())
  }
  const value = record.unwrap()
  if (value.containerId !== emulator.containerId || value.apiPort !== emulator.apiPort) {
    return Err(
      `${trezorAgentRecordFile(paths)} does not match recorded Trezor container ${emulator.containerId.slice(0, 12)} on port ${emulator.apiPort}`,
    )
  }
  return Ok(trezorAgentApi(trezorApiUrl(emulator), value.token))
}

/** Serializes direct Trezor drives on a run so two `press` or `reject` commands never interleave. */
export async function withTrezorDriveLock<T>(paths: RunPaths, fn: () => Promise<T>): Promise<T> {
  return withLock(`${paths.lockDir}.trezor-drive`, { identify: processIdentity, timeoutMs: DRIVE_LOCK_TIMEOUT_MS }, fn)
}

export interface TrezorReservation {
  ownerId: string
}

function startProblem(paths: RunPaths, requireRunState = true): string | null {
  const reservation = readReservation(paths)
  if (reservation.status === 'invalid') {
    return `${invalidMessage(reservation)}; delete it once no emulator start is running`
  }
  if (reservation.status === 'ok' && reservationOwnerAlive(reservation.value)) {
    return `Run ${paths.runId} already has an emulator start in progress (${reservation.value.name}, PID ${reservation.value.pid})`
  }
  const state = requireRunState ? readRunState(paths) : null
  if (requireRunState && state?.status !== 'ok') {
    return state?.status === 'missing'
      ? `Run ${paths.runId} has no run.json; launch it first`
      : `${paths.stateFile} is not usable; clean up and relaunch`
  }
  const containers = readContainersFile(paths)
  const intents = readIntentsFile(paths)
  const agentRecord = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
  if (containers.status === 'invalid' || intents.status === 'invalid') {
    return `${containers.status === 'invalid' ? containers.file : paths.intentsFile} does not parse`
  }
  if (agentRecord.status === 'invalid') {
    return `${invalidMessage(agentRecord)}; stop the device or clean up`
  }
  const recorded =
    (state?.status === 'ok' && (state.value.emulators ?? []).some((emulator) => emulator.device === 'trezor')) ||
    (containers.status === 'ok' && containers.value.some((entry) => entry.name === RESERVATION)) ||
    (intents.status === 'ok' && intents.value.some((entry) => entry.name === RESERVATION)) ||
    agentRecord.status === 'ok'
  return recorded ? `Run ${paths.runId} already has a Trezor emulator; stop it first` : null
}

export async function reserveTrezor(
  paths: RunPaths,
  requireRunState = true,
): Promise<Result<TrezorReservation, string>> {
  return withRunLock(paths, (tracking) => {
    const problem = startProblem(paths, requireRunState)
    if (problem !== null) {
      return Err(problem)
    }
    const startedAt = ownStartedAt()
    if (startedAt === null) {
      return Err(`could not read this process's start time from ps, so the Trezor start can't be reserved`)
    }
    const ownerId = randomBytes(16).toString('hex')
    tracking.writeReservation({
      name: RESERVATION,
      pid: process.pid,
      startedAt,
      reservedAt: new Date().toISOString(),
      ownerId,
    })
    return Ok({ ownerId })
  })
}

function holdsReservation(paths: RunPaths, reservation: TrezorReservation): boolean {
  const held = readReservation(paths)
  return (
    held.status === 'ok' &&
    held.value.name === RESERVATION &&
    ownsReservation(held.value) &&
    held.value.ownerId === reservation.ownerId
  )
}

export async function releaseTrezor(paths: RunPaths, reservation: TrezorReservation): Promise<void> {
  if (!existsSync(paths.runDir)) {
    return
  }
  await withRunLock(paths, (tracking) => {
    if (holdsReservation(paths, reservation)) {
      tracking.writeReservation(null)
    }
  }).catch(() => undefined)
}

function publishedPort(output: string): number | null {
  const match = /^127\.0\.0\.1:(\d+)$/m.exec(output.trim())
  const port = Number(match?.[1])
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null
}

/** Verifies the loaded Trezor's derived xpubs at m/84'/0'/0' and m/48'/0'/0'/2' match `EMULATOR_SEEDS[seed]`. */
export async function verifyTrezorSeed(api: TrezorAgentApi, seed: EmulatorSeedName): Promise<Result<void, string>> {
  const expected = EMULATOR_SEEDS[seed]
  const checks: ReadonlyArray<{ label: string; path: string; expectedXpub: string }> = [
    {
      label: "m/84'/0'/0'",
      path: EMULATOR_DERIVATION_PATHS.nativeSegwit,
      expectedXpub: expected.accounts.nativeSegwit.xpub.toString(),
    },
    {
      label: "m/48'/0'/0'/2'",
      path: EMULATOR_DERIVATION_PATHS.multisigNativeSegwit,
      expectedXpub: expected.multisigXpub.toString(),
    },
  ]

  for (const check of checks) {
    let actualXpub: string
    try {
      const response = await api.publicKey({ path: check.path, script_type: 'SPENDWITNESS' })
      actualXpub = response.xpub
    } catch (error) {
      return Err(`seed check failed reading ${check.label}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const matched = extendedKeyPayloadMatches(actualXpub, check.expectedXpub)
    if (matched.isErr()) {
      return Err(`seed check failed decoding ${check.label}: ${matched.unwrapErr()}`)
    }
    if (!matched.unwrap()) {
      return Err(
        `seed check mismatch for ${seed} at ${check.label}: device xpub payload does not match EMULATOR_SEEDS[${seed}]`,
      )
    }
  }
  return Ok(undefined)
}

export interface TrezorBridgeRequest {
  target: string
  mode: BridgeMode
  socksProxy?: boolean
}

export interface TrezorStart {
  model: TrezorModel
  seed: EmulatorSeedName
  arch: TrezorArch
  daemon: DockerDaemon
  imageRef: string
  binaryPath: string
  expectedSha256?: string
  label?: string
  bridge?: TrezorBridgeRequest
  registerInRunState?: boolean
}

type TrezorBridgeState = NonNullable<EmulatorState['bridge']>

export interface StagedTrezorBridge {
  state: TrezorBridgeState
  record: BridgeRecord
  stageDir: string
}

export interface LaunchTrezorBridgeError {
  message: string
  unresolvedBridge?: { pid: number; startedAt: string | null; detail: string }
}

function unlinkCanonicalBridgeIfOwned(paths: RunPaths, pid: number): void {
  const file = trezorBridgeRecordFile(paths)
  const record = readJsonFile(BridgeRecordSchema, file)
  if (record.status === 'ok' && record.value.pid === pid) {
    rmSync(file, { force: true })
  }
}

async function waitTrezorBridgeReady(
  paths: RunPaths,
  recordFile: string,
  bridgeProcess: RecordedProcess,
  mode: BridgeMode,
): Promise<Result<{ state: TrezorBridgeState; record: BridgeRecord }, string>> {
  const { pid } = bridgeProcess
  for (const deadline = Date.now() + BRIDGE_READY_MS; Date.now() < deadline;) {
    const record = readJsonFile(BridgeRecordSchema, recordFile)
    if (record.status === 'ok' && record.value.pid === pid) {
      const bridgeState: TrezorBridgeState = {
        ...bridgeProcess,
        port: record.value.drivePort,
        url: `http://127.0.0.1:${record.value.drivePort}`,
        controlPort: record.value.controlPort,
        mode,
      }
      if (record.value.socksPort !== undefined) {
        bridgeState.socksPort = record.value.socksPort
      }
      return Ok({
        state: bridgeState,
        record: record.value,
      })
    }
    if (!isOurProcess(bridgeProcess)) {
      break
    }
    await wait(200)
  }
  return Err(`it did not come up; see ${join(paths.logsDir, 'trezor-bridge.log')}`)
}

export async function launchTrezorBridge(
  paths: RunPaths,
  request: TrezorBridgeRequest & { model: TrezorModel; agentUrl: string; agentToken: string },
): Promise<Result<StagedTrezorBridge, LaunchTrezorBridgeError>> {
  mkdirSync(paths.logsDir, { recursive: true })
  const stageDir = mkdtempSync(join(paths.runDir, 'trezor-bridge-stage-'))
  const stagedTokenFile = join(stageDir, 'agent-token')
  const stagedRecordFile = join(stageDir, 'bridge-record.json')
  writeFileSync(stagedTokenFile, `${request.agentToken}\n`, { mode: 0o600 })

  const log = openSync(join(paths.logsDir, 'trezor-bridge.log'), 'a')
  const daemonArgs = [
    '--tsconfig',
    'tools/verify/tsconfig.json',
    'tools/verify/emulators/trezor-bridge-daemon.ts',
    '--run',
    paths.runId,
    '--model',
    request.model,
    '--agent',
    request.agentUrl,
    '--target',
    request.target,
    '--mode',
    request.mode,
    '--agent-token-file',
    stagedTokenFile,
    '--record-file',
    stagedRecordFile,
  ]
  if (request.socksProxy === true) {
    daemonArgs.push('--socks-proxy')
  }
  const { pid } = startGroup(TSX, daemonArgs, { cwd: REPO_ROOT, env: ChildEnv.with(), log })
  closeSync(log)
  if (pid === undefined) {
    rmSync(stageDir, { recursive: true, force: true })
    return Err({ message: 'the Trezor bridge did not start' })
  }
  let knownBridge: RecordedProcess | null = null
  let journaled = false
  const recordUnresolvedBridge = (unresolvedPid: number, unresolvedStartedAt: string | null, reason: string): void => {
    writeJson(
      unresolvedTrezorBridgeFile(paths),
      {
        name: 'trezor-bridge',
        pid: unresolvedPid,
        startedAt: unresolvedStartedAt,
        detail: reason,
        recordedAt: new Date().toISOString(),
      },
      0o600,
    )
  }
  const giveUp = async (detail: string): Promise<Result<StagedTrezorBridge, LaunchTrezorBridgeError>> => {
    if (knownBridge !== null) {
      const outcome = await stopProcess(knownBridge)
      if (outcome.state === 'unknown' || outcome.state === 'still-running') {
        if (!journaled) {
          recordUnresolvedBridge(pid, knownBridge.startedAt, outcome.detail)
        }
        return Err({
          message: `${detail}; bridge (PID ${pid}) could not be confirmed stopped (${outcome.detail}), so recovery state is kept`,
          unresolvedBridge: { pid, startedAt: knownBridge.startedAt, detail: outcome.detail },
        })
      }
    } else {
      const stopped = await stopOwnGroup(pid)
      if (stopped.isErr()) {
        recordUnresolvedBridge(pid, null, stopped.unwrapErr())
        return Err({
          message: `${detail}; its process group ${pid} could not be confirmed stopped (${stopped.unwrapErr()}), so recovery state is kept`,
          unresolvedBridge: { pid, startedAt: null, detail: stopped.unwrapErr() },
        })
      }
    }
    rmSync(stageDir, { recursive: true, force: true })
    await withRunLock(paths, () => {
      unlinkCanonicalBridgeIfOwned(paths, pid)
    }).catch(() => undefined)
    if (journaled && knownBridge !== null) {
      await forgetEmulatorBridges(paths, [knownBridge]).catch(() => undefined)
    }
    return Err({ message: detail })
  }
  let startedAt = processStartTime(pid)
  for (let tries = 1; startedAt === null && tries < 10; tries += 1) {
    await wait(50)
    startedAt = processStartTime(pid)
  }
  if (startedAt === null) {
    return giveUp('the Trezor bridge did not start: its start time could not be read')
  }
  knownBridge = { name: 'trezor-bridge', pid, startedAt }
  let ready: Result<{ state: TrezorBridgeState; record: BridgeRecord }, string>
  try {
    await recordProcess(paths, knownBridge)
    journaled = true
    ready = await waitTrezorBridgeReady(paths, stagedRecordFile, knownBridge, request.mode)
  } catch (error) {
    ready = Err(error instanceof Error ? error.message : String(error))
  }
  if (ready.isErr()) {
    return giveUp(`the Trezor bridge did not start: ${ready.unwrapErr()}`)
  }
  return Ok({ ...ready.unwrap(), stageDir })
}

export interface TrezorStartDeps {
  docker?: DockerCommandRunner
  makeApi?: (baseUrl: string, token: string) => TrezorAgentApi
  waitIdle?: (api: TrezorAgentApi) => Promise<{ ok: boolean; elf_sha256?: string }>
  generateToken?: () => string
  writeRecord?: (paths: RunPaths, record: TrezorAgentRecord) => void
  commitLock?: typeof withRunLock
  reservation?: TrezorReservation
  launchBridge?: typeof launchTrezorBridge
  stopBridge?: typeof stopProcess
}

export async function startTrezorEmulator(
  paths: RunPaths,
  start: TrezorStart,
  deps: TrezorStartDeps = {},
): Promise<Result<EmulatorState, string>> {
  if (deps.reservation !== undefined) {
    return startReserved(paths, start, deps, deps.reservation)
  }
  const reserved = await reserveTrezor(paths)
  if (reserved.isErr()) {
    return Err(reserved.unwrapErr())
  }
  const reservation = reserved.unwrap()
  try {
    return await startReserved(paths, start, deps, reservation)
  } finally {
    await releaseTrezor(paths, reservation)
  }
}

async function startReserved(
  paths: RunPaths,
  start: TrezorStart,
  deps: TrezorStartDeps,
  reservation: TrezorReservation,
): Promise<Result<EmulatorState, string>> {
  const docker = deps.docker ?? runDocker
  const makeApi = deps.makeApi ?? trezorAgentApi
  const waitIdle = deps.waitIdle ?? (async (api) => waitForTrezorIdle(api, BOOT_TIMEOUT_MS))
  const token = (deps.generateToken ?? (() => randomBytes(32).toString('hex')))()
  const writeRecord =
    deps.writeRecord ??
    ((targetPaths: RunPaths, record: TrezorAgentRecord) => {
      writeJson(trezorAgentRecordFile(targetPaths), record, 0o600)
    })
  const commitLock = deps.commitLock ?? withRunLock
  const expectedSha256 = start.expectedSha256 ?? PINNED_TREZOR_EMU_SHA256[start.arch][start.model]
  const internalModel = TREZOR_INTERNAL_MODELS[start.model]

  const created = await createTrackedContainer(
    paths,
    {
      name: RESERVATION,
      role: 'trezor',
      image: start.imageRef,
      daemon: start.daemon,
      options: [
        '--platform',
        `linux/${start.arch}`,
        '-p',
        `127.0.0.1::${AGENT_PORT}`,
        '-e',
        `TREZOR_MODEL=${internalModel}`,
        '-e',
        `TREZOR_EXPECTED_ELF_SHA256=${expectedSha256}`,
      ],
      command: [],
    },
    () => (holdsReservation(paths, reservation) ? null : `Run ${paths.runId} lost its Trezor start reservation`),
    docker,
  )
  if (created.isErr()) {
    return Err(created.unwrapErr())
  }
  const launchBridge = deps.launchBridge ?? launchTrezorBridge
  const stopBridge = deps.stopBridge ?? stopProcess
  const containerId = created.unwrap()
  let wroteAgentRecord = false
  let publishedBridgeRecord = false
  let registeredInRunState = false
  let stagedBridge: StagedTrezorBridge | undefined

  const rollback = async (
    reason: string,
    unresolvedBridge?: { pid: number; startedAt: string | null; detail: string },
  ): Promise<Result<EmulatorState, string>> => {
    if (unresolvedBridge !== undefined) {
      writeJson(
        unresolvedTrezorBridgeFile(paths),
        {
          name: 'trezor-bridge',
          pid: unresolvedBridge.pid,
          startedAt: unresolvedBridge.startedAt,
          detail: unresolvedBridge.detail,
          recordedAt: new Date().toISOString(),
        },
        0o600,
      )
      return Err(
        `${reason}; could not confirm Trezor bridge (PID ${unresolvedBridge.pid}) stopped (${unresolvedBridge.detail}), so container ${containerId} and recovery records are kept; run ${HELPER} cleanup`,
      )
    }
    if (stagedBridge !== undefined) {
      const outcome = await stopBridge(stagedBridge.state)
      if (outcome.state === 'unknown' || outcome.state === 'still-running') {
        writeJson(
          unresolvedTrezorBridgeFile(paths),
          {
            name: 'trezor-bridge',
            pid: stagedBridge.state.pid,
            startedAt: stagedBridge.state.startedAt,
            detail: outcome.detail,
            recordedAt: new Date().toISOString(),
          },
          0o600,
        )
        return Err(
          `${reason}; could not confirm Trezor bridge (PID ${stagedBridge.state.pid}) stopped (${outcome.detail}), so container ${containerId} and recovery records are kept; run ${HELPER} cleanup`,
        )
      }
      rmSync(stagedBridge.stageDir, { recursive: true, force: true })
      await forgetEmulatorBridges(paths, [stagedBridge.state]).catch(() => undefined)
    }
    const output = saveContainerOutput(paths, containerId, start.daemon, docker)
    const removal = removeContainer(containerId, start.daemon, docker)
    if (!removal.removed) {
      return Err(`${reason}; ${output}; ${removal.detail}; it stays recorded, so run ${HELPER} cleanup`)
    }
    const cleanupNotes: string[] = [output, removal.detail]
    try {
      await withRunLock(paths, (tracking) => {
        tracking.forgetContainers(new Set([containerId]))
        if (registeredInRunState) {
          const state = readRunState(paths)
          if (state.status === 'ok' && state.value.emulators !== undefined) {
            tracking.writeRunState({
              ...state.value,
              emulators: state.value.emulators.filter((e) => e.containerId !== containerId),
            })
          }
        }
        if (publishedBridgeRecord && stagedBridge !== undefined) {
          unlinkCanonicalBridgeIfOwned(paths, stagedBridge.state.pid)
        }
        if (wroteAgentRecord) {
          const recordFile = trezorAgentRecordFile(paths)
          const record = readJsonFile(TrezorAgentRecordSchema, recordFile)
          if (record.status === 'ok' && record.value.containerId === containerId) {
            rmSync(recordFile, { force: true })
          }
        }
      })
    } catch (error) {
      cleanupNotes.push(`failed to reconcile run records: ${error instanceof Error ? error.message : String(error)}`)
    }
    return Err(`${reason}; ${cleanupNotes.join('; ')}`)
  }

  try {
    const tokenDir = mkdtempSync(join(paths.runDir, 'trezor-tok-'))
    try {
      const tokenFile = join(tokenDir, 'agent-token')
      writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })

      const cpBinary = docker(['cp', start.binaryPath, `${containerId}:${CONTAINER_TREZOR_ELF}`], start.daemon)
      if (cpBinary.error !== null || cpBinary.status !== 0) {
        const detail = (cpBinary.stderr !== '' ? cpBinary.stderr : (cpBinary.error ?? 'docker cp failed')).trim()
        return await rollback(`Could not copy Trezor emulator binary into container: ${detail}`)
      }
      const cpToken = docker(['cp', tokenFile, `${containerId}:${CONTAINER_TOKEN_FILE}`], start.daemon)
      if (cpToken.error !== null || cpToken.status !== 0) {
        const detail = (cpToken.stderr !== '' ? cpToken.stderr : (cpToken.error ?? 'docker cp failed')).trim()
        return await rollback(`Could not copy agent token into container: ${detail}`)
      }
    } finally {
      rmSync(tokenDir, { recursive: true, force: true })
    }

    const started = docker(['start', containerId], start.daemon)
    if (started.error !== null || started.status !== 0) {
      const detail = (started.stderr !== '' ? started.stderr : (started.error ?? 'docker start failed')).trim()
      return await rollback(`Could not start Trezor container ${containerId.slice(0, 12)}: ${detail}`)
    }

    const portResult = docker(['port', containerId, AGENT_PORT], start.daemon)
    const apiPort = portResult.error === null && portResult.status === 0 ? publishedPort(portResult.stdout) : null
    if (apiPort === null) {
      return await rollback(
        `Could not read published loopback port for Trezor container ${containerId.slice(0, 12)}: ${portResult.stdout.trim()} ${portResult.stderr.trim()}`.trim(),
      )
    }

    const baseUrl = `http://127.0.0.1:${apiPort}`
    const api = makeApi(baseUrl, token)
    const health = await waitIdle(api)

    if (health.elf_sha256 !== expectedSha256) {
      return await rollback(
        `In-container Trezor ELF SHA-256 ${health.elf_sha256 ?? 'missing'} does not match pinned ${expectedSha256}`,
      )
    }

    await api.load(EMULATOR_SEEDS[start.seed].mnemonic, start.label ?? 'Verify Trezor')

    const seedChecked = await verifyTrezorSeed(api, start.seed)
    if (seedChecked.isErr()) {
      return await rollback(seedChecked.unwrapErr())
    }

    const agentRecord: TrezorAgentRecord = { containerId, apiPort, token, daemon: start.daemon }
    if (start.bridge !== undefined) {
      if (!holdsReservation(paths, reservation)) {
        return await rollback(`Run ${paths.runId} lost its Trezor start reservation`)
      }
      const startedBridge = await launchBridge(paths, {
        ...start.bridge,
        model: start.model,
        agentUrl: baseUrl,
        agentToken: token,
      })
      if (startedBridge.isErr()) {
        const err = startedBridge.unwrapErr()
        return await rollback(err.message, err.unresolvedBridge)
      }
      stagedBridge = startedBridge.unwrap()
    }

    const entry: EmulatorState = {
      device: 'trezor',
      model: start.model,
      seed: start.seed,
      containerId,
      daemon: start.daemon,
      apiPort,
      healthUrl: `${baseUrl}/health`,
    }
    if (stagedBridge !== undefined) {
      entry.bridge = stagedBridge.state
    }

    await commitLock(paths, (tracking) => {
      if (!holdsReservation(paths, reservation)) {
        throw new Error(`Run ${paths.runId} lost its Trezor start reservation`)
      }
      const register = start.registerInRunState !== false
      const state = register ? readRunState(paths) : null
      if (register) {
        if (state?.status !== 'ok') {
          throw new Error(`Run ${paths.runId} state became unavailable before recording the Trezor emulator`)
        }
        if ((state.value.emulators ?? []).some((e) => e.device === 'trezor')) {
          throw new Error(`Run ${paths.runId} already has a Trezor emulator registered`)
        }
      }
      writeRecord(paths, agentRecord)
      wroteAgentRecord = true
      if (stagedBridge !== undefined) {
        const canonical = trezorBridgeRecordFile(paths)
        const tmp = `${canonical}.${stagedBridge.state.pid}.tmp`
        writeFileSync(tmp, `${JSON.stringify(stagedBridge.record)}\n`, { mode: 0o600 })
        renameSync(tmp, canonical)
        publishedBridgeRecord = true
      }
      if (register && state?.status === 'ok') {
        tracking.writeRunState({ ...state.value, emulators: [...(state.value.emulators ?? []), entry] })
        registeredInRunState = true
      }
      tracking.writeReservation(null)
    })
    if (stagedBridge !== undefined) {
      rmSync(stagedBridge.stageDir, { recursive: true, force: true })
    }
    return Ok(entry)
  } catch (error) {
    return rollback(error instanceof Error ? error.message : String(error))
  }
}

const CONTAINER_OUTPUT_TAIL_LINES = 12

/**
 * Saves a failed start's container output (the agent and the emulator both write there) into the run logs before
 * the container is removed, and returns a note with the file and its last lines for the start error.
 */
export function saveContainerOutput(
  paths: RunPaths,
  containerId: string,
  daemon: DockerDaemon,
  docker: DockerCommandRunner,
): string {
  const logs = docker(['logs', containerId], daemon)
  if (logs.error !== null || logs.status !== 0) {
    const detail = (logs.stderr !== '' ? logs.stderr : (logs.error ?? 'docker logs failed')).trim()
    return `could not save the container output: ${detail}`
  }
  const output = `${logs.stdout}${logs.stderr}`
  mkdirSync(paths.logsDir, { recursive: true })
  const file = join(
    paths.logsDir,
    `trezor-container-${containerId.slice(0, 12)}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`,
  )
  writeFileSync(file, output, { mode: 0o600 })
  const tail = output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(-CONTAINER_OUTPUT_TAIL_LINES)
  return `container output saved to ${file}${tail.length === 0 ? ' (empty)' : `, last lines:\n${tail.join('\n')}`}`
}

export interface TrezorHealthProbeResult {
  ok: boolean
  detail: string
  summary?: string
}

export interface ProbeTrezorHealthDeps {
  docker?: DockerCommandRunner
  detectArch?: (daemon: DockerDaemon) => Result<TrezorArch, string>
}

export function probeTrezorHealth(
  paths: RunPaths,
  emulator: EmulatorState,
  daemon: DockerDaemon | undefined,
  health: TrezorHealth,
  deps: ProbeTrezorHealthDeps = {},
): TrezorHealthProbeResult {
  const model = TREZOR_MODELS.find((candidate) => candidate === emulator.model) ?? null
  if (model === null) {
    return {
      ok: false,
      detail: `run.json records Trezor model ${JSON.stringify(emulator.model)}, not ${TREZOR_MODELS.join(', ')}`,
    }
  }
  if (!health.ok) {
    return { ok: false, detail: 'Trezor agent /health did not report ok' }
  }
  const record = readTrezorAgentRecord(paths)
  if (record.isErr()) {
    return { ok: false, detail: `Trezor agent token record unreadable: ${record.unwrapErr()}` }
  }
  const rec = record.unwrap()
  if (rec.containerId !== emulator.containerId || rec.apiPort !== emulator.apiPort) {
    return { ok: false, detail: 'Trezor agent token record does not match run.json container/port' }
  }
  if (daemon === undefined) {
    return {
      ok: false,
      detail: 'no Docker daemon recorded for Trezor container; cannot verify in-container ELF hash',
    }
  }
  const docker = deps.docker ?? runDocker
  const detectArch = deps.detectArch ?? ((target: DockerDaemon) => trezorDockerArch(target, docker))
  const arch = detectArch(daemon)
  if (arch.isErr()) {
    return { ok: false, detail: `could not check Trezor daemon arch: ${arch.unwrapErr()}` }
  }
  const expected = PINNED_TREZOR_EMU_SHA256[arch.unwrap()][model]
  const rehash = docker(['exec', emulator.containerId, 'sha256sum', CONTAINER_TREZOR_ELF], daemon)
  const actual = rehash.error === null && rehash.status === 0 ? (rehash.stdout.trim().split(/\s+/)[0] ?? '') : ''
  if (actual !== expected) {
    return {
      ok: false,
      detail: `in-container Trezor ELF SHA-256 ${actual || 'unreadable'} does not match pinned ${expected}`,
    }
  }
  if (health.elf_sha256 !== expected) {
    return {
      ok: false,
      detail: `Trezor agent reported ELF SHA-256 ${health.elf_sha256 ?? 'missing'}, not pinned ${expected}`,
    }
  }
  if (health.screen === null || health.screen === undefined) {
    return { ok: false, detail: 'Trezor agent /health did not return a screen' }
  }
  const screen = classifyTrezorScreen(health.screen)
  if (screen.kind === 'idle') {
    return { ok: true, detail: 'HTTP 200', summary: 'screen idle, ELF verified' }
  }
  return {
    ok: false,
    detail: `screen is ${screen.kind} (${screen.mainComponent}) ${JSON.stringify(screen.texts)}, not idle; finish it with ${HELPER} emulator press|reject --device trezor`,
  }
}
