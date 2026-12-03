import { closeSync, existsSync, mkdirSync, openSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Err, Ok, type Result } from '@hoseki/packages/result'
import { EMULATOR_SEEDS } from '../emulator-seeds'
import { withLock } from '../lock'
import { ChildEnv, startGroup } from '../process'
import {
  BridgeRecordSchema,
  type DockerCommandRunner,
  type DockerDaemon,
  type EmulatorSeedName,
  type EmulatorState,
  type LedgerModel,
  REPO_ROOT,
  type RecordedProcess,
  type RunPaths,
  type StopOutcome,
  bridgeRecordFile,
  createTrackedContainer,
  discardContainer,
  forgetEmulatorBridges,
  invalidMessage,
  isOurProcess,
  ownStartedAt,
  ownsReservation,
  portOwnedBy,
  processIdentity,
  processStartTime,
  readContainersFile,
  readIntentsFile,
  readJsonFile,
  readReservation,
  readRunState,
  recordProcess,
  reservationOwnerAlive,
  runDocker,
  stopOwnGroup,
  stopProcess,
  wait,
  withRunLock,
} from '../run'
import { type BridgeMode, bridgeControl } from './ledger-bridge'
import { type SpeculosApi, speculosApi, waitForIdle } from './ledger-driver'

// Runs Ledger's unmodified Speculos image as a headless Ledger on this machine's Docker daemon, loaded with the
// app-bitcoin ELF built from the pinned commit. Nothing is bind-mounted: the ELF goes in with `docker cp`, and the
// API is published on an ephemeral 127.0.0.1 port that `docker port` reports.

export const APP_BITCOIN_REPO = 'https://github.com/LedgerHQ/app-bitcoin.git'
/** app-bitcoin v2.5.1: tags `nanos+_1.6.1_2.5.1_sdk_v26.6.2` and `flex_1.6.1_2.5.1_sdk_v26.6.2`. */
export const APP_BITCOIN_COMMIT = '44ecd0410dcd6ca2f4728cf3c1b49800c30ca74a'
export const LEDGER_APP_BUILDER_IMAGE =
  'ghcr.io/ledgerhq/ledger-app-builder/ledger-app-builder@sha256:49c9ad6ee86bbe5fa23aba34f936ecc4eeabc7e1de21edc29272ac20fbe176b4'
/** Speculos 0.27.4. */
export const SPECULOS_IMAGE =
  'ghcr.io/ledgerhq/speculos@sha256:56c7ec84c903147dac28e68706d3241218a3d9beb9562dd4a8c02947b2a24f47'

/** What an evidence record names as the Ledger's firmware and emulator. */
export const LEDGER_FIRMWARE = `app-bitcoin 2.5.1 (${APP_BITCOIN_COMMIT.slice(0, 8)}) on Speculos 0.27.4 (${SPECULOS_IMAGE.slice(-64, -52)})`

export const LEDGER_ARCHES = ['arm64', 'amd64'] as const
export type LedgerArch = (typeof LEDGER_ARCHES)[number]

const ELF_SHA256: Readonly<Record<LedgerModel, string>> = {
  nanosp: 'be32e0d37ae85381bd5bbcf046e65e459abaf0962bb009989a76d5f6704a0801',
  flex: '4d012b9da309c4ed1b0462652674311a257c1444538935342ea025c2ddbb9524',
  nanox: '04ef5dbf646a73158e5e2437e09ed0e8ba9b24f33c30eff9240c04e31682da78',
  stax: '4eb85cc2d22ae039af85c4d4f16d8d78214af7af8185c5103c2ce9b1c7fc8122',
}

/**
 * The SHA-256 of `bin/app.elf` that the pinned builder makes from the pinned commit, per builder platform. Both
 * platforms build the same bytes (measured 2026-11-25 on Docker Desktop, amd64 under emulation; nanox and stax
 * measured 2026-12-03 the same way). A build for a model
 * or platform missing here is refused, never trusted on first use.
 */
export const PINNED_ELF_SHA256: Readonly<Record<LedgerArch, Readonly<Partial<Record<LedgerModel, string>>>>> = {
  arm64: ELF_SHA256,
  amd64: ELF_SHA256,
}

/** The builder image's SDK variable for each model. */
export const LEDGER_SDK_VARS: Readonly<Record<LedgerModel, string>> = {
  nanosp: 'NANOSP_SDK',
  flex: 'FLEX_SDK',
  nanox: 'NANOX_SDK',
  stax: 'STAX_SDK',
}

const SPECULOS_PORT = '5000'
const CONTAINER_ELF = '/speculos/app-bitcoin.elf'
const BOOT_TIMEOUT_MS = 90_000

/**
 * The Speculos REST API of a recorded Ledger, on the loopback port Docker published. It has no authentication. Once a
 * bridge runs, drive the device through the bridge's control port instead, so drives never interleave.
 */
export function emulatorApiUrl(emulator: EmulatorState): string {
  return `http://127.0.0.1:${emulator.apiPort}`
}

const RESERVATION = 'emulator:ledger'
/** A manual prompt can wait on a person, so a second drive may wait that long for the first. */
const DRIVE_LOCK_TIMEOUT_MS = 15 * 60_000

/**
 * Runs one drive of a Ledger that has no bridge (one started as in 3B) holding a per-device lock, so two `press` or
 * `reject` commands never interleave their presses. With a bridge, the bridge serializes drives itself.
 */
export async function withLedgerDriveLock<T>(paths: RunPaths, fn: () => Promise<T>): Promise<T> {
  return withLock(`${paths.lockDir}.ledger-drive`, { identify: processIdentity, timeoutMs: DRIVE_LOCK_TIMEOUT_MS }, fn)
}

/**
 * Why a Ledger emulator can't start on this run now, or null. A start this process already reserved may go on; a
 * reservation whose owner died is taken over once nothing else is recorded. Read under the run's lock.
 */
function startProblem(paths: RunPaths, requireRunState = true): string | null {
  const reservation = readReservation(paths)
  if (reservation.status === 'invalid') {
    return `${invalidMessage(reservation)}; delete it once no emulator start is running`
  }
  if (reservation.status === 'ok' && ownsReservation(reservation.value)) {
    return null
  }
  if (reservation.status === 'ok' && reservationOwnerAlive(reservation.value)) {
    return `Run ${paths.runId} already has a Ledger start in progress (PID ${reservation.value.pid})`
  }
  const state = requireRunState ? readRunState(paths) : null
  if (requireRunState && state?.status !== 'ok') {
    return state?.status === 'missing'
      ? `Run ${paths.runId} has no run.json; launch it first`
      : `${paths.stateFile} is not usable; clean up and relaunch`
  }
  const containers = readContainersFile(paths)
  const intents = readIntentsFile(paths)
  if (containers.status === 'invalid' || intents.status === 'invalid') {
    return `${containers.status === 'invalid' ? containers.file : paths.intentsFile} does not parse`
  }
  const recorded =
    (state?.status === 'ok' && (state.value.emulators ?? []).some((emulator) => emulator.device === 'ledger')) ||
    (containers.status === 'ok' && containers.value.some((entry) => entry.name === 'emulator:ledger')) ||
    (intents.status === 'ok' && intents.value.some((entry) => entry.name === 'emulator:ledger'))
  return recorded ? `Run ${paths.runId} already has a Ledger emulator; stop it first` : null
}

/** Reserves the Ledger start for this process under the run's lock, unless something refuses it. */
export async function reserve(paths: RunPaths, requireRunState = true): Promise<string | null> {
  return withRunLock(paths, (tracking) => {
    const problem = startProblem(paths, requireRunState)
    if (problem !== null || holdsReservation(paths)) {
      return problem
    }
    // Without its own start time this process couldn't later tell its reservation from a PID reused by another.
    const startedAt = ownStartedAt()
    if (startedAt === null) {
      return `could not read this process's start time from ps, so the Ledger start can't be reserved`
    }
    tracking.writeReservation({ name: RESERVATION, pid: process.pid, startedAt, reservedAt: new Date().toISOString() })
    return null
  })
}

/** True while this process holds the run's start reservation. Read under the run's lock. */
function holdsReservation(paths: RunPaths): boolean {
  const held = readReservation(paths)
  return held.status === 'ok' && ownsReservation(held.value)
}

/** Gives up this process's start reservation, if it still holds it. */
export async function release(paths: RunPaths): Promise<void> {
  if (!existsSync(paths.runDir)) {
    return
  }
  await withRunLock(paths, (tracking) => {
    if (holdsReservation(paths)) {
      tracking.writeReservation(null)
    }
  }).catch(() => undefined)
}

/** The host port Docker published for the container's API, from `docker port`. */
function publishedPort(output: string): number | null {
  const match = /^127\.0\.0\.1:(\d+)$/m.exec(output.trim())
  const port = Number(match?.[1])
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null
}

/** How the bridge runs: its mode, and the Sentinel its drive proxy serves. */
export interface BridgeRequest {
  mode: BridgeMode
  target: string
  socksProxy?: boolean
}

type BridgeState = NonNullable<EmulatorState['bridge']>

/** Starts a bridge process for a running Speculos; tests replace it. */
export type BridgeLauncher = (
  paths: RunPaths,
  request: BridgeRequest & { model: LedgerModel; speculosUrl: string },
) => Promise<Result<BridgeState, string>>

const TSX = join(REPO_ROOT, 'node_modules/.bin/tsx')
const BRIDGE_READY_MS = 30_000

export interface KeptBridge {
  pid: number
  detail: string
}

export interface LedgerStartFailure {
  message: string
  bridgeKept?: KeptBridge
}

export interface LaunchBridgeDeps {
  readStartTime?: (pid: number) => string | null
  stopGroup?: (leader: number) => Promise<Result<void, string>>
  stopBridge?: (recorded: RecordedProcess) => Promise<StopOutcome>
  record?: (paths: RunPaths, recorded: RecordedProcess) => Promise<void>
  forget?: (paths: RunPaths, gone: readonly RecordedProcess[]) => Promise<void>
}

async function launchBridgeChecked(
  paths: RunPaths,
  request: BridgeRequest & { model: LedgerModel; speculosUrl: string },
  deps: LaunchBridgeDeps = {},
): Promise<Result<BridgeState, LedgerStartFailure>> {
  const readStartTime = deps.readStartTime ?? processStartTime
  const stopGroup = deps.stopGroup ?? stopOwnGroup
  const stopBridge = deps.stopBridge ?? stopProcess
  const record = deps.record ?? recordProcess
  const forget = deps.forget ?? forgetEmulatorBridges
  mkdirSync(paths.logsDir, { recursive: true })
  const log = openSync(join(paths.logsDir, 'ledger-bridge.log'), 'a')
  const daemonArgs = [
    '--tsconfig',
    'tools/verify/tsconfig.json',
    'tools/verify/emulators/ledger-bridge-daemon.ts',
    ...['--run', paths.runId, '--model', request.model, '--speculos', request.speculosUrl],
    ...['--target', request.target, '--mode', request.mode],
  ]
  if (request.socksProxy === true) {
    daemonArgs.push('--socks-proxy')
  }
  const { pid } = startGroup(TSX, daemonArgs, { cwd: REPO_ROOT, env: ChildEnv.with(), log })
  closeSync(log)
  if (pid === undefined) {
    return Err({ message: 'the Ledger bridge did not start' })
  }
  let knownBridge: RecordedProcess | null = null
  let journaled = false
  const giveUp = async (detail: string): Promise<Result<BridgeState, LedgerStartFailure>> => {
    if (knownBridge !== null) {
      const outcome = await stopBridge(knownBridge)
      if (outcome.state === 'unknown' || outcome.state === 'still-running') {
        return Err({
          message: `${detail}; bridge (PID ${pid}) could not be confirmed stopped (${outcome.detail}), so ${bridgeRecordFile(paths)} is kept`,
          bridgeKept: { pid, detail: outcome.detail },
        })
      }
    } else {
      const stopped = await stopGroup(pid)
      if (stopped.isErr()) {
        return Err({
          message: `${detail}; its process group ${pid} could not be confirmed stopped (${stopped.unwrapErr()}), so ${bridgeRecordFile(paths)} is kept`,
          bridgeKept: { pid, detail: stopped.unwrapErr() },
        })
      }
    }
    rmSync(bridgeRecordFile(paths), { force: true })
    if (journaled && knownBridge !== null) {
      try {
        await forget(paths, [knownBridge])
      } catch (error) {
        const pruneErr = error instanceof Error ? error.message : String(error)
        return Err({ message: `${detail}; could not prune ${paths.processesFile} (${pruneErr})` })
      }
    }
    return Err({ message: detail })
  }
  // ps can miss a process in the moment after it starts; ask again briefly before giving up.
  let startedAt = readStartTime(pid)
  for (let tries = 1; startedAt === null && tries < 10; tries += 1) {
    await wait(50)
    startedAt = readStartTime(pid)
  }
  if (startedAt === null) {
    return giveUp('the Ledger bridge did not start: its start time could not be read')
  }
  knownBridge = { name: 'ledger-bridge', pid, startedAt }
  let ready: Result<BridgeState, string>
  try {
    await record(paths, knownBridge)
    journaled = true
    ready = await waitBridgeReady(paths, knownBridge, request.mode)
  } catch (error) {
    ready = Err(error instanceof Error ? error.message : String(error))
  }
  return ready.isOk() ? Ok(ready.unwrap()) : giveUp(`the Ledger bridge did not start: ${ready.unwrapErr()}`)
}

export async function launchBridge(
  paths: RunPaths,
  request: BridgeRequest & { model: LedgerModel; speculosUrl: string },
  readStartTime: (pid: number) => string | null = processStartTime,
  stopGroup: (leader: number) => Promise<Result<void, string>> = stopOwnGroup,
  deps: Omit<LaunchBridgeDeps, 'readStartTime' | 'stopGroup'> = {},
): Promise<Result<BridgeState, string>> {
  const result = await launchBridgeChecked(paths, request, { ...deps, readStartTime, stopGroup })
  return result.isOk() ? Ok(result.unwrap()) : Err(result.unwrapErr().message)
}

async function waitBridgeReady(
  paths: RunPaths,
  bridgeProcess: RecordedProcess,
  mode: BridgeMode,
): Promise<Result<BridgeState, string>> {
  const { pid } = bridgeProcess
  for (const deadline = Date.now() + BRIDGE_READY_MS; Date.now() < deadline;) {
    const record = readJsonFile(BridgeRecordSchema, bridgeRecordFile(paths))
    if (record.status === 'ok' && record.value.pid === pid) {
      const url = `http://127.0.0.1:${record.value.drivePort}`
      const state: BridgeState = {
        ...bridgeProcess,
        port: record.value.drivePort,
        url,
        controlPort: record.value.controlPort,
        mode,
      }
      if (record.value.socksPort !== undefined) {
        state.socksPort = record.value.socksPort
      }
      return Ok(state)
    }
    if (!isOurProcess(bridgeProcess)) {
      break
    }
    await wait(200)
  }
  return Err(`it did not come up; see ${join(paths.logsDir, 'ledger-bridge.log')}`)
}

export interface LedgerStart {
  model: LedgerModel
  seed: EmulatorSeedName
  arch: LedgerArch
  elfPath: string
  daemon: DockerDaemon
  bridge?: BridgeRequest
  registerInRunState?: boolean
  launchBridge?: BridgeLauncher
  launchBridgeDeps?: LaunchBridgeDeps
  stopBridge?: (recorded: RecordedProcess) => Promise<StopOutcome>
  bootTimeoutMs?: number
}

/** Returns `bridgeKept` when a failed start could not confirm the bridge group stopped (keeping the container and any existing bridge record). */
export async function startLedgerEmulatorChecked(
  paths: RunPaths,
  start: LedgerStart,
  docker: DockerCommandRunner = runDocker,
  api: (baseUrl: string) => SpeculosApi = speculosApi,
): Promise<Result<EmulatorState, LedgerStartFailure>> {
  const refused = await reserve(paths)
  if (refused !== null) {
    return Err({ message: refused })
  }
  try {
    return await startReserved(paths, start, docker, api)
  } finally {
    await release(paths)
  }
}

export async function startLedgerEmulator(
  paths: RunPaths,
  start: LedgerStart,
  docker: DockerCommandRunner = runDocker,
  api: (baseUrl: string) => SpeculosApi = speculosApi,
): Promise<Result<EmulatorState, string>> {
  const result = await startLedgerEmulatorChecked(paths, start, docker, api)
  return result.isOk() ? Ok(result.unwrap()) : Err(result.unwrapErr().message)
}

async function startReserved(
  paths: RunPaths,
  start: LedgerStart,
  docker: DockerCommandRunner,
  api: (baseUrl: string) => SpeculosApi,
): Promise<Result<EmulatorState, LedgerStartFailure>> {
  const created = await createTrackedContainer(
    paths,
    {
      name: 'emulator:ledger',
      role: 'ledger',
      image: SPECULOS_IMAGE,
      daemon: start.daemon,
      options: ['--platform', `linux/${start.arch}`, '-p', `127.0.0.1::${SPECULOS_PORT}`],
      command: [
        '--model',
        start.model,
        '--display',
        'headless',
        '--api-port',
        SPECULOS_PORT,
        '--seed',
        EMULATOR_SEEDS[start.seed].mnemonic,
        CONTAINER_ELF,
      ],
    },
    () => (holdsReservation(paths) ? null : `Run ${paths.runId} lost its Ledger start reservation`),
    docker,
  )
  if (created.isErr()) {
    return Err({ message: created.unwrapErr() })
  }
  const containerId = created.unwrap()
  let bridge: BridgeState | undefined
  const abandon = async (detail: string): Promise<Result<EmulatorState, LedgerStartFailure>> => {
    let pruneSuffix = ''
    if (bridge !== undefined) {
      const outcome = await (start.stopBridge ?? stopProcess)(bridge)
      if (outcome.state === 'unknown' || outcome.state === 'still-running') {
        return Err({
          message: `${detail}; could not confirm bridge (PID ${bridge.pid}) stopped (${outcome.detail}), so ${bridgeRecordFile(paths)} and container ${containerId} are kept`,
          bridgeKept: { pid: bridge.pid, detail: outcome.detail },
        })
      }
      rmSync(bridgeRecordFile(paths), { force: true })
      try {
        await forgetEmulatorBridges(paths, [bridge])
      } catch (error) {
        const pruneErr = error instanceof Error ? error.message : String(error)
        pruneSuffix = `; could not prune ${paths.processesFile} (${pruneErr})`
      }
    }
    return Err({
      message: `${detail}${pruneSuffix}; ${await discardContainer(paths, containerId, start.daemon, docker)}`,
    })
  }

  const step = (args: string[]): string | null => {
    const result = docker(args, start.daemon)
    return result.error === null && result.status === 0 ? result.stdout : null
  }
  if (step(['cp', start.elfPath, `${containerId}:${CONTAINER_ELF}`]) === null) {
    return abandon('docker cp of app.elf into the Speculos container failed')
  }
  if (step(['start', containerId]) === null) {
    return abandon('docker start of the Speculos container failed')
  }
  const apiPort = publishedPort(step(['port', containerId, `${SPECULOS_PORT}/tcp`]) ?? '')
  if (apiPort === null) {
    return abandon('docker port did not report a 127.0.0.1 port for the Speculos API')
  }
  const idle = await waitForIdle(
    api(`http://127.0.0.1:${apiPort}`),
    start.model,
    start.bootTimeoutMs ?? BOOT_TIMEOUT_MS,
  )
  if (idle !== null) {
    return abandon(`Speculos did not reach the Bitcoin app's idle screen: ${idle}`)
  }
  if (start.bridge !== undefined) {
    const bridgeReq = {
      ...start.bridge,
      model: start.model,
      speculosUrl: `http://127.0.0.1:${apiPort}`,
    }
    if (start.launchBridge === undefined) {
      const checked = await launchBridgeChecked(paths, bridgeReq, start.launchBridgeDeps)
      if (checked.isErr()) {
        const failure = checked.unwrapErr()
        if (failure.bridgeKept !== undefined) {
          return Err({
            message: `${failure.message}; keeping container ${containerId}`,
            bridgeKept: failure.bridgeKept,
          })
        }
        return abandon(failure.message)
      }
      bridge = checked.unwrap()
    } else {
      let launched: Result<BridgeState, string>
      try {
        launched = await start.launchBridge(paths, bridgeReq)
      } catch (error) {
        launched = Err(error instanceof Error ? error.message : String(error))
      }
      if (launched.isErr()) {
        return abandon(launched.unwrapErr())
      }
      bridge = launched.unwrap()
    }
  }
  const emulator: EmulatorState = {
    device: 'ledger',
    model: start.model,
    seed: start.seed,
    containerId,
    daemon: start.daemon,
    apiPort,
    healthUrl: `http://127.0.0.1:${apiPort}/events?currentscreenonly=true`,
  }
  if (bridge !== undefined) {
    emulator.bridge = bridge
  }
  try {
    await withRunLock(paths, (tracking) => {
      if (!holdsReservation(paths)) {
        throw new Error(`Run ${paths.runId} lost its Ledger start reservation`)
      }
      if (start.registerInRunState !== false) {
        const state = readRunState(paths)
        if (state.status !== 'ok') {
          throw new Error(`run.json changed while Speculos started (${state.status})`)
        }
        tracking.writeRunState({ ...state.value, emulators: [...(state.value.emulators ?? []), emulator] })
      }
      tracking.writeReservation(null)
    })
  } catch (error) {
    return abandon(error instanceof Error ? error.message : String(error))
  }
  return Ok(emulator)
}

/**
 * The mode a run's bridge reports now, or why it can't say: no usable record, a control port another process holds
 * (the token is never sent there), or no answer. Launch and evidence read it; a manual press turns auto off.
 */
export async function bridgeModeNow(
  paths: RunPaths,
  bridge: NonNullable<EmulatorState['bridge']>,
  timeoutMs = 3_000,
): Promise<{ mode: BridgeMode } | { problem: string }> {
  const record = readJsonFile(BridgeRecordSchema, bridgeRecordFile(paths))
  if (record.status !== 'ok' || record.value.pid !== bridge.pid || record.value.controlPort !== bridge.controlPort) {
    return { problem: `${bridgeRecordFile(paths)} is missing or names another bridge` }
  }
  if (!portOwnedBy(bridge.controlPort, bridge.pid)) {
    return { problem: `control port ${bridge.controlPort} is not held by the bridge (PID ${bridge.pid})` }
  }
  try {
    return { mode: (await bridgeControl(record.value, timeoutMs).status()).mode }
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) }
  }
}
