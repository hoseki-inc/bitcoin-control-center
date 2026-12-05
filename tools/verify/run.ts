import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Err, Ok, type Result } from '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { type ProcessIdentity, withLock } from './lock'
import {
  AUDIT_COMMAND_TIMEOUT_MS,
  ChildEnv,
  type CommandResult,
  type DockerSelection,
  type DockerTarget,
  PROBE_COMMAND_TIMEOUT_MS,
  callerDockerSelection,
  dockerChildEnv,
  dockerChildEnvFor,
  processSpawnCount,
  runAsync,
  runCommand,
  runCommandResult,
  verifyCacheDirOverride,
  verifyRepoRootOverride,
} from './process'

export function resolveRepoRoot(override: string | undefined, moduleDir: string): string {
  const trimmed = override?.trim()
  return trimmed !== undefined && trimmed !== '' ? resolve(trimmed) : resolve(moduleDir, '../..')
}

export const REPO_ROOT = resolveRepoRoot(verifyRepoRootOverride(), import.meta.dirname)
const CHECKOUT_KEY = createHash('sha256').update(REPO_ROOT).digest('hex').slice(0, 8)
/** Scratch state for this checkout's runs. Other worktrees get their own folder, so they never see these runs. */
const RUNS_ROOT = join(tmpdir(), 'bcc-verify', CHECKOUT_KEY)
/**
 * Each run's tracking lock. It sits beside RUNS_ROOT, never inside it, so no run listing shows it and cleanup removing
 * a run folder never removes the lock it holds while doing so.
 */
const LOCKS_ROOT = join(tmpdir(), 'bcc-verify-locks', CHECKOUT_KEY)
/** Evidence survives cleanup here, one folder per run. Git ignores it. */
export const EVIDENCE_ROOT = join(REPO_ROOT, 'verify-output')
export const HELPER = '.agents/skills/verify-control-center/helpers/verify'

export const EMULATOR_DEVICES = ['ledger', 'trezor', 'coldcard'] as const
export type EmulatorDevice = (typeof EMULATOR_DEVICES)[number]

export const EMULATOR_SEED_NAMES = ['primary', 'secondary', 'empty'] as const
export type EmulatorSeedName = (typeof EMULATOR_SEED_NAMES)[number]

export const LEDGER_MODELS = ['flex', 'nanosp', 'nanox', 'stax'] as const
export type LedgerModel = (typeof LEDGER_MODELS)[number]
export const DEFAULT_LEDGER_MODEL: LedgerModel = 'flex'

export const TREZOR_MODELS = ['safe5', 'safe3', 'modelt', 'safe3-t2b1', 'safe7', 'one'] as const
export type TrezorModel = (typeof TREZOR_MODELS)[number]
export const DEFAULT_TREZOR_MODEL: TrezorModel = 'safe5'
export const DEFAULT_TREZOR_SEED: EmulatorSeedName = 'secondary'

const CONTAINER_ID_RE = /^[0-9a-f]{64}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

export const ContainerIdSchema = z
  .string()
  .regex(CONTAINER_ID_RE, 'containerId must be a full 64-character lowercase hex Docker container ID')

/** True only for a full 64-character lowercase hex Docker container ID as returned by `docker run -d`. */
export function isValidContainerId(containerId: string): boolean {
  return CONTAINER_ID_RE.test(containerId)
}

/**
 * True when `rawUrl` uses one of `allowedProtocols`, has no embedded credentials, targets loopback
 * (`127.0.0.1`, `localhost`, or `[::1]`), and matches `expectedPort`.
 */
export function isLoopbackUrlForPort(
  rawUrl: string,
  expectedPort: number,
  allowedProtocols: readonly string[],
): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    return false
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return false
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    return false
  }
  const effectivePort =
    parsed.port !== '' ? Number(parsed.port) : parsed.protocol === 'http:' || parsed.protocol === 'ws:' ? 80 : 0
  return Number.isInteger(effectivePort) && effectivePort === expectedPort
}

const ProcessSchema = z.object({ name: z.string(), pid: z.number().int().positive(), startedAt: z.string() })
export type RecordedProcess = z.infer<typeof ProcessSchema>
const ProcessListSchema = z.array(ProcessSchema)

/**
 * The Docker daemon a container was started on: its engine ID (`docker info --format {{.ID}}`) and how it was reached.
 * Holds no credentials: `endpoint` is a local socket or loopback address and `dockerConfig` a folder path.
 */
export const DockerDaemonSchema = z.object({
  daemonId: z.string().min(1),
  context: z.string().min(1).optional(),
  endpoint: z
    .string()
    .min(1)
    .refine((endpoint) => dockerEndpointProblem(endpoint) === null, {
      message:
        'endpoint must be a local Docker socket, named pipe or loopback TCP address, with no user, query or fragment',
    })
    .optional(),
  dockerConfig: z.string().min(1).optional(),
})
export type DockerDaemon = z.infer<typeof DockerDaemonSchema>

export const ContainerSchema = z.object({
  name: z.string(),
  containerId: ContainerIdSchema,
  image: z.string(),
  startedAt: z.string(),
  /** Optional only so older records still parse. Without it, cleanup can't tell an absent container from one elsewhere. */
  daemon: DockerDaemonSchema.optional(),
})
export type RecordedContainer = z.infer<typeof ContainerSchema>
const ContainerListSchema = z.array(ContainerSchema)
const PinnedContainerSchema = ContainerSchema.extend({ daemon: DockerDaemonSchema })
/** A container record naming its daemon, as `recordContainer` requires. */
export type PinnedContainer = z.infer<typeof PinnedContainerSchema>

const CONTAINER_NAME_RE = /^bcc-verify-[\w-]+-[0-9a-f]{8}$/
/**
 * A container this run is about to create: written before `docker create`, replaced by its containers.json record once
 * the ID is known. Cleanup finds an interrupted create through the cidfile Docker writes (`cidFileOf`, derived from the
 * run folder and the name, never stored), or else by the unique name.
 */
const ContainerIntentSchema = z.object({
  name: z.string().min(1),
  containerName: z.string().regex(CONTAINER_NAME_RE),
  image: z.string().min(1),
  startedAt: z.string(),
  daemon: DockerDaemonSchema,
})
export type ContainerIntent = z.infer<typeof ContainerIntentSchema>
const ContainerIntentListSchema = z.array(ContainerIntentSchema)

/**
 * A device start in progress, written under the run's lock before any ELF or Docker work and removed in the same lock
 * section that registers the device in run.json, or once a failed start has rolled back. While its owner lives, stop
 * and cleanup leave the run alone and a second start is refused; a dead owner's reservation is stale and gets cleared.
 */
const ReservationSchema = z.object({
  name: z.string().min(1),
  pid: z.number().int().positive(),
  startedAt: z.string().min(1),
  reservedAt: z.string(),
  ownerId: z.string().min(1).optional(),
})
export type Reservation = z.infer<typeof ReservationSchema>

/** What the Ledger bridge writes once it listens: its ports and the control port's bearer token. */
export const BridgeRecordSchema = z.object({
  /** The bridge's process group: the PID its starter recorded. */
  pid: z.number().int().positive(),
  drivePort: z.number().int().positive(),
  controlPort: z.number().int().positive(),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  socksPort: z.number().int().positive().optional(),
  proxyNonce: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
})
export type BridgeRecord = z.infer<typeof BridgeRecordSchema>

/** Per-container bearer token and port for a run's Trezor emulator agent, stored mode 0600 in the run folder. */
export const TrezorAgentRecordSchema = z.object({
  containerId: ContainerIdSchema,
  apiPort: z.number().int().positive(),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  daemon: DockerDaemonSchema.optional(),
})
export type TrezorAgentRecord = z.infer<typeof TrezorAgentRecordSchema>

export const EmulatorStateSchema = z
  .object({
    device: z.enum(EMULATOR_DEVICES),
    model: z.string().optional(),
    seed: z.enum(EMULATOR_SEED_NAMES).default('primary'),
    containerId: ContainerIdSchema,
    /** The daemon running `containerId`; containers.json holds the same record. */
    daemon: DockerDaemonSchema.optional(),
    apiPort: z.number().int().positive(),
    healthUrl: z.string().url(),
    /** The Ledger bridge: `port` and `url` are the drive proxy a browser opens, `controlPort` its token-guarded API. */
    bridge: ProcessSchema.extend({
      port: z.number().int().positive(),
      url: z.string().url(),
      controlPort: z.number().int().positive(),
      socksPort: z.number().int().positive().optional(),
      /** The mode it started in; a manual press or reject turns auto-approve off, which only the bridge knows. */
      mode: z.enum(['manual', 'auto']),
    }).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.device === 'ledger' && !LEDGER_MODELS.some((model) => model === value.model)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['model'],
        message: `A Ledger emulator's model must be one of ${LEDGER_MODELS.join(', ')}`,
      })
    }
    if (value.device === 'trezor' && !TREZOR_MODELS.some((model) => model === value.model)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['model'],
        message: `A Trezor emulator's model must be one of ${TREZOR_MODELS.join(', ')}`,
      })
    }
    if (!isLoopbackUrlForPort(value.healthUrl, value.apiPort, ['http:'])) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['healthUrl'],
        message: `healthUrl must target http loopback on apiPort ${value.apiPort}`,
      })
    }
    if (value.bridge !== undefined && !isLoopbackUrlForPort(value.bridge.url, value.bridge.port, ['http:', 'ws:'])) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bridge', 'url'],
        message: `bridge.url must target http/ws loopback on bridge.port ${value.bridge.port}`,
      })
    }
  })
export type EmulatorState = z.infer<typeof EmulatorStateSchema>

/**
 * Which packaged app an --electron run launched: built from this checkout at launch, or a prebuilt one passed with
 * --app. `release`, `commit` and `dirty` are what `desktop/build.sh` stamped into the bundle; null when it has none.
 */
export const BundleProvenanceSchema = z.object({
  origin: z.enum(['built', 'app']),
  source: z.string(),
  release: z.string().nullable(),
  commit: z.string().nullable(),
  dirty: z.boolean().nullable(),
})
export type BundleProvenance = z.infer<typeof BundleProvenanceSchema>

const RunStateSchema = z.object({
  runId: z.string(),
  launchedAt: z.string(),
  fresh: z.boolean(),
  /** Launched with --desktop: Sentinel and the web app run as the desktop app does. */
  desktop: z.boolean().default(false),
  /** Launched with --electron: the packaged macOS Electron app runs against local fakes. */
  electron: z.boolean().default(false),
  /** Launched with --setup-pin-in-ui: desktop PIN is left unset so the UI drives setup. */
  setupPinInUi: z.boolean().default(false),
  /** Launched with --pin: PINs on as on Umbrel, with the run's test PIN set. */
  pin: z.boolean().default(false),
  build: z.object({ commit: z.string(), tree: z.string(), dirty: z.boolean() }),
  url: z.string(),
  cdpPort: z.number().int().positive().optional(),
  userDataDir: z.string().optional(),
  dataDir: z.string().optional(),
  downloadsDir: z.string().optional(),
  appBundle: z.string().optional(),
  bundle: BundleProvenanceSchema.optional(),
  releaseTag: z.string().optional(),
  emulators: z.array(EmulatorStateSchema).optional(),
  sentinel: ProcessSchema.extend({ port: z.number().int().positive() }),
  fakes: ProcessSchema.extend({
    electrumPort: z.number().int().positive(),
    mempoolPort: z.number().int().positive(),
    strikePort: z.number().int().positive(),
  }),
})
export type RunState = z.infer<typeof RunStateSchema>

export const FakesRecordSchema = z.object({
  electrumPort: z.number().int().positive(),
  mempoolPort: z.number().int().positive(),
  strikePort: z.number().int().positive(),
})

/** What the fake Strike API answers, written by `helpers/verify strike`. Amounts are BTC strings, as Strike sends them. */
export const StrikeStateSchema = z.object({
  revoked: z.boolean(),
  main: z.string(),
  stacks: z.array(z.object({ name: z.string(), amount: z.string() })),
  /** Set by `strike restore --key`: the only API key the fake accepts, so a stale key gets 401. */
  onlyKey: z.string().optional(),
})
export type StrikeState = z.infer<typeof StrikeStateSchema>
export const DEFAULT_STRIKE_STATE: StrikeState = { revoked: false, main: '0.0125', stacks: [] }

export const FAULT_MODES = ['ok', 'down', 'slow', 'error'] as const
export type FaultMode = (typeof FAULT_MODES)[number]
export const FAULT_TARGETS = ['electrum', 'mempool'] as const
export type FaultTarget = (typeof FAULT_TARGETS)[number]

/** What `helpers/verify fault` asked the fakes to do. `seq` counts changes, so the fakes can say which one they applied. */
export const FaultsSchema = z.object({
  seq: z.number().int().nonnegative(),
  electrum: z.enum(FAULT_MODES),
  mempool: z.enum(FAULT_MODES),
})
export type Faults = z.infer<typeof FaultsSchema>
export const NO_FAULTS: Faults = { seq: 0, electrum: 'ok', mempool: 'ok' }

const SeedMarkerSchema = z.object({
  seededAt: z.string(),
  accounts: z.record(z.string(), z.string()),
  statements: z.array(z.string()),
})
export type SeedMarker = z.infer<typeof SeedMarkerSchema>

export interface RunPaths {
  runId: string
  runDir: string
  dataDir: string
  appDir: string
  logsDir: string
  stateFile: string
  processesFile: string
  containersFile: string
  /** Containers about to be created, journaled before `docker create` so an interrupted create is still found. */
  intentsFile: string
  fakesFile: string
  seedFile: string
  requestLog: string
  /** Written by the fault command. */
  faultsFile: string
  /** Written by the fakes once they act on faultsFile. */
  appliedFaultsFile: string
  /** Written by the strike command; the fake Strike API reads it on every request. */
  strikeFile: string
  /** Held while run.json, processes.json or containers.json is updated; outside runDir, so cleanup never removes it. */
  lockDir: string
}

/** IDs become folder names, so they are letters, digits, - and _ only. */
export function checkId(kind: string, id: string): string {
  return /^[\w-]+$/.test(id) ? id : fail(`${kind} IDs use letters, digits, - and _ only: ${id}`)
}

export function runPaths(runId: string): RunPaths {
  const runDir = join(RUNS_ROOT, checkId('Run', runId))
  const dataDir = join(runDir, 'data')
  return {
    runId,
    runDir,
    dataDir,
    appDir: join(runDir, 'app'),
    logsDir: join(runDir, 'logs'),
    stateFile: join(runDir, 'run.json'),
    processesFile: join(runDir, 'processes.json'),
    containersFile: join(runDir, 'containers.json'),
    intentsFile: join(runDir, 'container-intents.json'),
    fakesFile: join(runDir, 'fakes.json'),
    seedFile: join(dataDir, 'verify-seed.json'),
    requestLog: join(runDir, 'logs', 'fake-requests.log'),
    faultsFile: join(runDir, 'faults.json'),
    appliedFaultsFile: join(runDir, 'faults-applied.json'),
    strikeFile: join(runDir, 'strike.json'),
    lockDir: join(LOCKS_ROOT, `${runId}.lock`),
  }
}

/**
 * Shared cache directory for compiled Ledger app-bitcoin ELFs (`<cache-root>/ledger-elfs`).
 * Defaults to `~/.cache/bitcoin-control-center/ledger-elfs`. `BCC_VERIFY_CACHE_DIR` overrides the cache root
 * (keeping `ledger-elfs` as a leaf underneath) and must be an absolute path, because `helpers/verify` runs from
 * the repository root regardless of the caller's cwd. No compiled binaries are committed to git.
 */
export function ledgerElfCacheDir(override = verifyCacheDirOverride()): string {
  const trimmed = override?.trim()
  if (trimmed === undefined || trimmed === '') {
    return join(homedir(), '.cache', 'bitcoin-control-center', 'ledger-elfs')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`BCC_VERIFY_CACHE_DIR must be an absolute path (got: ${trimmed})`)
  }
  return join(resolve(trimmed), 'ledger-elfs')
}

export function trezorEmuCacheDir(override = verifyCacheDirOverride()): string {
  const trimmed = override?.trim()
  if (trimmed === undefined || trimmed === '') {
    return join(homedir(), '.cache', 'bitcoin-control-center', 'trezor-emus')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`BCC_VERIFY_CACHE_DIR must be an absolute path (got: ${trimmed})`)
  }
  return join(resolve(trimmed), 'trezor-emus')
}

export function webBuildCacheDir(override = verifyCacheDirOverride()): string {
  const trimmed = override?.trim()
  if (trimmed === undefined || trimmed === '') {
    return join(homedir(), '.cache', 'bitcoin-control-center', 'web-builds')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`BCC_VERIFY_CACHE_DIR must be an absolute path (got: ${trimmed})`)
  }
  return join(resolve(trimmed), 'web-builds')
}

export function sentinelBuildCacheDir(override = verifyCacheDirOverride()): string {
  const trimmed = override?.trim()
  if (trimmed === undefined || trimmed === '') {
    return join(homedir(), '.cache', 'bitcoin-control-center', 'sentinel-builds')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`BCC_VERIFY_CACHE_DIR must be an absolute path (got: ${trimmed})`)
  }
  return join(resolve(trimmed), 'sentinel-builds')
}

export function portLeaseDir(override = verifyCacheDirOverride()): string {
  const trimmed = override?.trim()
  if (trimmed === undefined || trimmed === '') {
    return join(homedir(), '.cache', 'bitcoin-control-center', 'port-leases')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`BCC_VERIFY_CACHE_DIR must be an absolute path (got: ${trimmed})`)
  }
  return join(resolve(trimmed), 'port-leases')
}

export function roundLocksDir(override = verifyCacheDirOverride()): string {
  const trimmed = override?.trim()
  if (trimmed === undefined || trimmed === '') {
    return join(homedir(), '.cache', 'bitcoin-control-center', 'round-locks')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`BCC_VERIFY_CACHE_DIR must be an absolute path (got: ${trimmed})`)
  }
  return join(resolve(trimmed), 'round-locks')
}

export function newRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return `${stamp}-${randomBytes(2).toString('hex')}`
}

/** The run named by `--run`, or this checkout's only run when no run is named. */
export function selectRunId(named: string | undefined): string {
  if (named !== undefined) {
    return named
  }
  const runs = existsSync(RUNS_ROOT) ? readdirSync(RUNS_ROOT) : []
  if (runs.length === 1 && runs[0] !== undefined) {
    return runs[0]
  }
  fail(
    runs.length === 0
      ? `No verification run exists for this checkout. Start one with ${HELPER} launch.`
      : `Several runs exist; pass --run <id>. Runs: ${runs.join(', ')}`,
  )
}

/** A file that is unreadable or the wrong shape (`parse`), or a run.json naming another run (`mismatch`). */
export type InvalidJsonFile =
  | { status: 'invalid'; file: string; reason: 'parse' }
  | { status: 'invalid'; file: string; reason: 'mismatch'; detail: string }

export type JsonFile<T> = { status: 'missing' } | InvalidJsonFile | { status: 'ok'; value: T }

/** What is wrong with an invalid file, for error messages. */
export function invalidMessage(result: InvalidJsonFile): string {
  return result.reason === 'mismatch' ? `${result.file}: ${result.detail}` : `${result.file} does not parse`
}

/** A JSON file checked against its schema. A file that is missing, unreadable or the wrong shape is reported, not thrown. */
export function readJsonFile<S extends z.ZodType>(schema: S, file: string): JsonFile<z.infer<S>> {
  if (!existsSync(file)) {
    return { status: 'missing' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { status: 'invalid', file, reason: 'parse' }
  }
  const parsed = parseUnknown(schema, raw)
  return parsed.isOk() ? { status: 'ok', value: parsed.unwrap() } : { status: 'invalid', file, reason: 'parse' }
}

/** The value, or null when missing; an invalid file stops the script. */
export function requireJsonFile<T>(result: JsonFile<T>): T | null {
  if (result.status === 'invalid') {
    fail(`${invalidMessage(result)}. Clean up this run and launch a new one.`)
  }
  return result.status === 'ok' ? result.value : null
}

export function readJsonOrThrow<T>(result: JsonFile<T>): T | null {
  if (result.status === 'invalid') {
    throw new Error(`${invalidMessage(result)}. Clean up this run and launch a new one.`)
  }
  return result.status === 'ok' ? result.value : null
}

export function resolveDataDir(paths: RunPaths, state: RunState | null = null): string {
  return state?.dataDir ?? paths.dataDir
}

export function resolveSeedFile(paths: RunPaths, state: RunState | null = null): string {
  return join(resolveDataDir(paths, state), 'verify-seed.json')
}

export function readRunState(paths: RunPaths): JsonFile<RunState> {
  const result = readJsonFile(RunStateSchema, paths.stateFile)
  if (result.status === 'ok' && result.value.runId !== paths.runId) {
    return {
      status: 'invalid',
      file: paths.stateFile,
      reason: 'mismatch',
      detail: `run ID ${JSON.stringify(result.value.runId)} does not match directory ${JSON.stringify(paths.runId)}`,
    }
  }
  return result
}

export function readSeedMarker(paths: RunPaths, state: RunState | null = null): JsonFile<SeedMarker> {
  return readJsonFile(SeedMarkerSchema, resolveSeedFile(paths, state))
}

/** The faults the fakes are acting on now. No file means none. */
export function readAppliedFaults(paths: RunPaths): JsonFile<Faults> {
  const result = readJsonFile(FaultsSchema, paths.appliedFaultsFile)
  return result.status === 'missing' ? { status: 'ok', value: NO_FAULTS } : result
}

export function readProcessesFile(paths: RunPaths): JsonFile<RecordedProcess[]> {
  return readJsonFile(ProcessListSchema, paths.processesFile)
}

/** Reads `processes.json`. Returns `[]` only when missing; throws if the file exists but cannot be parsed. */
export function readProcesses(paths: RunPaths): RecordedProcess[] {
  const result = readProcessesFile(paths)
  if (result.status === 'invalid') {
    throw new Error(`${invalidMessage(result)}.`)
  }
  return result.status === 'ok' ? result.value : []
}

export function readContainersFile(paths: RunPaths): JsonFile<RecordedContainer[]> {
  return readJsonFile(ContainerListSchema, paths.containersFile)
}

/** Reads `containers.json`. Returns `[]` only when missing; throws if the file exists but cannot be parsed. */
export function readContainers(paths: RunPaths): RecordedContainer[] {
  const result = readContainersFile(paths)
  if (result.status === 'invalid') {
    throw new Error(`${invalidMessage(result)}.`)
  }
  return result.status === 'ok' ? result.value : []
}

export function readIntentsFile(paths: RunPaths): JsonFile<ContainerIntent[]> {
  return readJsonFile(ContainerIntentListSchema, paths.intentsFile)
}

function readIntents(paths: RunPaths): ContainerIntent[] {
  const result = readIntentsFile(paths)
  if (result.status === 'invalid') {
    throw new Error(`${invalidMessage(result)}.`)
  }
  return result.status === 'ok' ? result.value : []
}

/** Where a run's device start reservation lives. */
export function reservationFile(paths: RunPaths): string {
  return join(paths.runDir, 'emulator-starting.json')
}

/** Where the Ledger bridge writes its ports and token, readable only by this user. */
export function bridgeRecordFile(paths: RunPaths): string {
  return join(paths.runDir, 'ledger-bridge.json')
}

export const UnresolvedTrezorBridgeSchema = z.object({
  name: z.literal('trezor-bridge').default('trezor-bridge'),
  pid: z.number().int().positive(),
  startedAt: z.string().nullable().default(null),
  detail: z.string(),
  recordedAt: z.string(),
})

export type UnresolvedTrezorBridgeRecord = z.infer<typeof UnresolvedTrezorBridgeSchema>

export function trezorBridgeRecordFile(paths: RunPaths): string {
  return join(paths.runDir, 'trezor-bridge.json')
}

export function unresolvedTrezorBridgeFile(paths: RunPaths): string {
  return join(paths.runDir, 'trezor-bridge-unresolved.json')
}

export function readUnresolvedTrezorBridge(paths: RunPaths): JsonFile<UnresolvedTrezorBridgeRecord> {
  return readJsonFile(UnresolvedTrezorBridgeSchema, unresolvedTrezorBridgeFile(paths))
}

export function isDeferredTrezorBridge(
  recorded: RecordedProcess,
  unresolved: JsonFile<UnresolvedTrezorBridgeRecord>,
): boolean {
  if (recorded.name !== 'trezor-bridge') {
    return false
  }
  if (unresolved.status === 'invalid') {
    return true
  }
  return unresolved.status === 'ok' && recorded.pid === unresolved.value.pid
}

export function retireDeferredTrezorBridges(
  tracking: RunTracking,
  state: RunState | null,
  processesFileOk: boolean,
  deferred: readonly RecordedProcess[],
): void {
  if (deferred.length === 0) {
    return
  }
  if (processesFileOk) {
    tracking.forgetEmulatorBridges(deferred)
  }
  if (state?.emulators === undefined) {
    return
  }
  const deferredPids = new Set(deferred.map((entry) => entry.pid))
  const hasDeferred = state.emulators.some(
    (emulator) =>
      emulator.device === 'trezor' && emulator.bridge !== undefined && deferredPids.has(emulator.bridge.pid),
  )
  if (!hasDeferred) {
    return
  }
  const emulators = state.emulators.map((emulator) => {
    if (emulator.device === 'trezor' && emulator.bridge !== undefined && deferredPids.has(emulator.bridge.pid)) {
      const { bridge: _, ...rest } = emulator
      return rest
    }
    return emulator
  })
  tracking.writeRunState({ ...state, emulators })
}

const CANONICAL_LSTART_RE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/

function formatGroupMembers(rows: readonly ScopedProcessRow[]): string {
  return rows.map((row) => `PID ${row.pid} (started ${row.lstart} UTC)`).join(', ')
}

function probeLeaderEsrch(pid: number): 'esrch' | 'alive' | 'unknown' {
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    if (parseUnknown(NoSuchProcessSchema, error).isOk()) {
      return 'esrch'
    }
    if (parseUnknown(NotPermittedSchema, error).isOk()) {
      return 'alive'
    }
    return 'unknown'
  }
}

function probeGroupEsrch(pid: number): 'esrch' | 'alive' | 'unknown' {
  if (pid <= 1) {
    return 'unknown'
  }
  try {
    process.kill(-pid, 0)
    return 'alive'
  } catch (error) {
    if (parseUnknown(NoSuchProcessSchema, error).isOk()) {
      return 'esrch'
    }
    if (parseUnknown(NotPermittedSchema, error).isOk()) {
      return 'alive'
    }
    return 'unknown'
  }
}

export interface UnresolvedBridgeDeps {
  stopProcess?: (recorded: RecordedProcess) => Promise<StopOutcome>
  readGroupSnapshot?: (leader: number) => ScopedProcessSnapshot
  beforeUnlink?: () => void
}

export async function resolveUnresolvedTrezorBridge(
  paths: RunPaths,
  deps: UnresolvedBridgeDeps = {},
): Promise<{ ok: true; stopped?: RecordedProcess } | { ok: false; error: string }> {
  const file = unresolvedTrezorBridgeFile(paths)
  const record = readJsonFile(UnresolvedTrezorBridgeSchema, file)
  if (record.status === 'missing') {
    return { ok: true }
  }
  if (record.status === 'invalid') {
    return { ok: false, error: `trezor-bridge recovery record is unreadable (${invalidMessage(record)})` }
  }
  const { name, pid, startedAt } = record.value
  const snap = (deps.readGroupSnapshot ?? readScopedGroupSnapshot)(pid)
  if (!snap.ok) {
    return {
      ok: false,
      error: `trezor-bridge recovery (PGID ${pid}): ${snap.detail}; run ${HELPER} cleanup (or emulator stop) again, and stop the Trezor bridge if it is still running (recovery record ${file} kept)`,
    }
  }
  const groupRows = snap.rows.filter((row) => row.pgid === pid)
  const leaderRow = snap.rows.find((row) => row.pid === pid)
  const liveMembers = groupRows.filter((row) => !row.stat.startsWith('Z'))

  if (leaderRow !== undefined) {
    if (startedAt !== null) {
      if (!CANONICAL_LSTART_RE.test(startedAt) || !CANONICAL_LSTART_RE.test(leaderRow.lstart)) {
        return {
          ok: false,
          error: `trezor-bridge recovery (PGID ${pid}): start time format could not be verified (recorded "${startedAt}", observed "${leaderRow.lstart}"); if it is the Trezor bridge, stop it, then run ${HELPER} cleanup (or emulator stop) again; if not, leave the recovery record ${file} in place and wait for it to exit, then run again`,
        }
      }
      if (leaderRow.lstart !== startedAt) {
        deps.beforeUnlink?.()
        rmSync(file, { force: true })
        return { ok: true }
      }
    }
    if (leaderRow.stat.startsWith('Z')) {
      if (liveMembers.length === 0) {
        deps.beforeUnlink?.()
        rmSync(file, { force: true })
        return { ok: true }
      }
      return {
        ok: false,
        error: `trezor-bridge recovery (PGID ${pid}): leader is a zombie and group still has live members [${formatGroupMembers(liveMembers)}]; if they are the Trezor bridge, stop them, then run ${HELPER} cleanup (or emulator stop) again; if not, leave the recovery record ${file} in place and wait for them to exit, then run again`,
      }
    }
    if (startedAt === null) {
      const listed = liveMembers.length > 0 ? liveMembers : [leaderRow]
      return {
        ok: false,
        error: `trezor-bridge recovery (PGID ${pid}): start time was not recorded and live processes exist [${formatGroupMembers(listed)}]; if they are the Trezor bridge, stop them, then run ${HELPER} cleanup (or emulator stop) again; if not, leave the recovery record ${file} in place and wait for them to exit, then run again`,
      }
    }
    const recorded: RecordedProcess = { name, pid, startedAt }
    const outcome = await (deps.stopProcess ?? stopProcess)(recorded)
    if (outcome.state === 'unknown' || outcome.state === 'still-running') {
      return {
        ok: false,
        error: `trezor-bridge recovery (PGID ${pid}): ${outcome.detail}; if it is the Trezor bridge, stop it, then run ${HELPER} cleanup (or emulator stop) again; if not, leave the recovery record ${file} in place and wait for it to exit, then run again`,
      }
    }
    deps.beforeUnlink?.()
    rmSync(file, { force: true })
    return { ok: true, stopped: recorded }
  }

  const leaderState = probeLeaderEsrch(pid)
  if (leaderState !== 'esrch') {
    const detail =
      leaderState === 'alive'
        ? `PID ${pid} answered but ps did not list it`
        : `leader probe was inconclusive (${leaderState})`
    return {
      ok: false,
      error: `trezor-bridge recovery (PGID ${pid}): ${detail}; run ${HELPER} cleanup (or emulator stop) again, and stop the Trezor bridge if it is still running (recovery record ${file} kept)`,
    }
  }
  if (liveMembers.length === 0) {
    if (groupRows.length === 0) {
      const groupProbe = probeGroupEsrch(pid)
      if (groupProbe !== 'esrch') {
        const detail =
          groupProbe === 'alive'
            ? `PGID ${pid} answered but ps did not list it`
            : `group probe was inconclusive (${groupProbe})`
        return {
          ok: false,
          error: `trezor-bridge recovery (PGID ${pid}): ${detail}; run ${HELPER} cleanup (or emulator stop) again, and stop the Trezor bridge if it is still running (recovery record ${file} kept)`,
        }
      }
    }
    deps.beforeUnlink?.()
    rmSync(file, { force: true })
    return { ok: true }
  }
  return {
    ok: false,
    error: `trezor-bridge recovery (PGID ${pid}): leader exited but group still has live members [${formatGroupMembers(liveMembers)}] whose ownership cannot be proven; if they are the Trezor bridge, stop them, then run ${HELPER} cleanup (or emulator stop) again; if not, leave the recovery record ${file} in place and wait for them to exit, then run again`,
  }
}

/** Where a Trezor emulator's container token and API port are stored, readable only by this user. */
export function trezorAgentRecordFile(paths: RunPaths): string {
  return join(paths.runDir, 'trezor-agent.json')
}

export function readReservation(paths: RunPaths): JsonFile<Reservation> {
  return readJsonFile(ReservationSchema, reservationFile(paths))
}

/**
 * Whether the reservation's owner may still be starting. Only a proven exit, or a known start time that differs, makes
 * the reservation stale: an inconclusive check, or an old record without a start time, keeps it.
 */
export function reservationOwnerAlive(reservation: Reservation): boolean {
  const identity = processIdentity(reservation.pid)
  if (identity.state !== 'running') {
    return identity.state === 'unknown'
  }
  return reservation.startedAt === 'unknown' || identity.startedAt === reservation.startedAt
}

let ownStart: string | null | undefined

/** This process's start time, read once, or null when `ps` can't say. */
export function ownStartedAt(): string | null {
  if (ownStart === undefined) {
    const identity = processIdentity(process.pid)
    ownStart = identity.state === 'running' ? identity.startedAt : null
  }
  return ownStart
}

/** True when this very process wrote the reservation: the same PID and the same start time. */
export function ownsReservation(reservation: Reservation): boolean {
  return reservation.pid === process.pid && reservation.startedAt === ownStartedAt()
}

/**
 * Why stop or cleanup must leave the run alone: a start by another process that still runs. A stale reservation, or
 * one this process holds, is no reason. Read under the run's lock.
 */
export function liveStartProblem(paths: RunPaths): string | null {
  const found = readReservation(paths)
  if (found.status === 'invalid') {
    return `${invalidMessage(found)}; delete it once no emulator start is running`
  }
  if (found.status === 'missing' || ownsReservation(found.value) || !reservationOwnerAlive(found.value)) {
    return null
  }
  return `Run ${paths.runId} has a ${found.value.name} start in progress (PID ${found.value.pid}); wait for it to finish, then try again`
}

/**
 * Read-modify-write access to a run's tracking files, handed out only inside `withRunLock`. Every write refuses once
 * the lock is released or cleanup has removed the run folder, so a late writer can never recreate a removed run.
 */
export interface RunTracking {
  recordProcess: (recorded: RecordedProcess) => void
  forgetEmulatorBridges: (gone: readonly RecordedProcess[]) => void
  /** Refuses an ID that is not 64 lowercase hex characters, a record without its daemon, and a corrupt file. */
  recordContainer: (recorded: PinnedContainer) => void
  /** Drops these IDs from containers.json. Does nothing when it is missing; refuses a corrupt one. */
  forgetContainers: (containerIds: ReadonlySet<string>) => void
  /** Journals a container about to be created; `dropIntent` removes it once it is recorded or known never created. */
  addIntent: (intent: ContainerIntent) => void
  dropIntent: (containerName: string) => void
  writeRunState: (state: RunState) => void
  /** Writes the seed marker, which lives in the run's data folder. */
  writeSeedMarker: (file: string, marker: SeedMarker) => void
  /** Writes the faults the fakes should apply. */
  writeFaults: (faults: Faults) => void
  /** Writes or clears the device start reservation. */
  writeReservation: (reservation: Reservation | null) => void
}

interface TrackingHandle {
  tracking: RunTracking
  /** Ends the handle's writes when the lock is released. */
  close: () => void
}

function trackingFor(paths: RunPaths): TrackingHandle {
  let open = true
  const write = (file: string, value: JsonRecord): void => {
    if (!open) {
      throw new Error(`Refusing to write ${file} without holding ${paths.lockDir}`)
    }
    if (!existsSync(paths.runDir)) {
      throw new Error(
        `Run ${paths.runId} was cleaned up (${paths.runDir} is gone); refusing to write ${basename(file)}`,
      )
    }
    writeJson(file, value)
  }
  const tracking: RunTracking = {
    recordProcess: (recorded) => {
      write(paths.processesFile, [...readProcesses(paths), recorded])
    },
    forgetEmulatorBridges: (gone) => {
      const goneKeys = new Set(
        gone
          .filter((entry) => entry.name === 'ledger-bridge' || entry.name === 'trezor-bridge')
          .map((entry) => `${entry.name}:${entry.pid}:${entry.startedAt}`),
      )
      if (goneKeys.size === 0) {
        return
      }
      const existing = readProcessesFile(paths)
      if (existing.status === 'invalid') {
        throw new Error(`${invalidMessage(existing)}.`)
      }
      if (existing.status === 'ok') {
        const kept = existing.value.filter(
          (entry) =>
            !(
              (entry.name === 'ledger-bridge' || entry.name === 'trezor-bridge') &&
              goneKeys.has(`${entry.name}:${entry.pid}:${entry.startedAt}`)
            ),
        )
        if (kept.length !== existing.value.length) {
          write(paths.processesFile, kept)
        }
      }
    },
    recordContainer: (recorded) => {
      const parsed = parseUnknown(PinnedContainerSchema, recorded)
      if (parsed.isErr()) {
        throw new Error(
          `Invalid container record for ${recorded.name}: it needs a 64-character lowercase hex Docker ID and its daemon`,
        )
      }
      write(paths.containersFile, [...readContainers(paths), parsed.unwrap()])
    },
    forgetContainers: (containerIds) => {
      for (const containerId of containerIds) {
        if (!isValidContainerId(containerId)) {
          throw new Error(`Invalid container ID: ${containerId}`)
        }
      }
      const existing = readContainersFile(paths)
      if (existing.status === 'invalid') {
        throw new Error(`${invalidMessage(existing)}.`)
      }
      if (existing.status === 'ok') {
        write(
          paths.containersFile,
          existing.value.filter((entry) => !containerIds.has(entry.containerId)),
        )
      }
    },
    addIntent: (intent) => {
      write(paths.intentsFile, [...readIntents(paths), intent])
    },
    dropIntent: (containerName) => {
      if (existsSync(paths.intentsFile)) {
        write(
          paths.intentsFile,
          readIntents(paths).filter((intent) => intent.containerName !== containerName),
        )
      }
    },
    writeRunState: (state) => {
      write(paths.stateFile, state)
    },
    writeSeedMarker: (file, marker) => {
      write(file, marker)
    },
    writeFaults: (faults) => {
      write(paths.faultsFile, faults)
    },
    writeReservation: (reservation) => {
      if (reservation !== null) {
        write(reservationFile(paths), reservation)
      } else if (existsSync(reservationFile(paths))) {
        if (!open) {
          throw new Error(`Refusing to clear the start reservation without holding ${paths.lockDir}`)
        }
        rmSync(reservationFile(paths), { force: true })
      }
    },
  }
  return {
    tracking,
    close: () => {
      open = false
    },
  }
}

/**
 * Runs `fn` holding the run's tracking lock, which every process updating run.json, processes.json or containers.json
 * takes, so concurrent helpers never lose each other's writes. Waits for another holder; not re-entrant.
 */
export async function withRunLock<T>(paths: RunPaths, fn: (tracking: RunTracking) => T | Promise<T>): Promise<T> {
  return withLock(paths.lockDir, { identify: processIdentity }, async () => {
    const { tracking, close } = trackingFor(paths)
    try {
      return await fn(tracking)
    } finally {
      close()
    }
  })
}

/** Launch calls this as each process starts, so cleanup can stop them even if launch dies before it finishes. */
export async function recordProcess(paths: RunPaths, recorded: RecordedProcess): Promise<void> {
  await withRunLock(paths, (tracking) => {
    tracking.recordProcess(recorded)
  })
}

export async function forgetEmulatorBridges(paths: RunPaths, gone: readonly RecordedProcess[]): Promise<void> {
  await withRunLock(paths, (tracking) => {
    tracking.forgetEmulatorBridges(gone)
  })
}

/** Records a started Docker container and its daemon at once, so cleanup can remove it even if its starter dies. */
export async function recordContainer(paths: RunPaths, recorded: PinnedContainer): Promise<void> {
  await withRunLock(paths, (tracking) => {
    tracking.recordContainer(recorded)
  })
}

/** Removes a confirmed-removed container ID from `containers.json`. */
export async function forgetContainer(paths: RunPaths, containerId: string): Promise<void> {
  await withRunLock(paths, (tracking) => {
    tracking.forgetContainers(new Set([containerId]))
  })
}

/** Writes run.json under the run's lock, refusing once cleanup has removed the run. */
export async function writeRunState(paths: RunPaths, state: RunState): Promise<void> {
  await withRunLock(paths, (tracking) => {
    tracking.writeRunState(state)
  })
}

const PortSchema = z.object({ port: z.number().int().positive() })

/** The port a server bound, from `server.address()`. */
export function boundPort(address: string | { port: number } | null): number {
  const parsed = parseUnknown(PortSchema, address)
  return parsed.isOk() ? parsed.unwrap().port : fail('The server is not listening on a TCP port')
}

type JsonRecord =
  | RunState
  | SeedMarker
  | RecordedProcess[]
  | RecordedContainer[]
  | ContainerIntent[]
  | Faults
  | StrikeState
  | Reservation
  | BridgeRecord
  | TrezorAgentRecord
  | z.infer<typeof UnresolvedTrezorBridgeSchema>
  | z.infer<typeof FakesRecordSchema>

export function writeTextAtomic(file: string, value: string, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true })
  const tempFile = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tempFile, value, mode !== undefined ? { mode } : undefined)
    renameSync(tempFile, file)
  } catch (error) {
    try {
      rmSync(tempFile, { force: true })
    } catch {
      // Report the write's own error, not this one.
    }
    throw error
  }
}

export async function waitForPositiveIntFile(file: string, timeoutMs = 5_000, pollMs = 20): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let lastRaw: string | null = null
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        lastRaw = readFileSync(file, 'utf8').trim()
        const parsed = Number(lastRaw)
        if (Number.isInteger(parsed) && parsed > 0) {
          return parsed
        }
      } catch {
        // Retry until the deadline if the file is mid-replacement.
      }
    }
    await wait(pollMs)
  }
  throw new Error(
    `Timed out waiting for positive integer in ${file} within ${timeoutMs}ms (last read: ${JSON.stringify(lastRaw)})`,
  )
}

/** Writes through a sibling temp file and a rename, so readers see the old file or the new one, never half of one. */
export function writeJson(file: string, value: JsonRecord, mode?: number): void {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode)
}

function git(root: string, args: string[]): string {
  return runCommand('git', args, { cwd: root, env: ChildEnv.with(), timeoutMs: AUDIT_COMMAND_TIMEOUT_MS })
}

/** The skill's own docs can change during a run; the code under test cannot. */
const CODE_ONLY = ['--', '.', ':(exclude).agents']

/**
 * The commit, a hash of every uncommitted code change, and whether there were any. Taken at launch, so the doctor
 * can tell when the code moved and the report says what was actually running.
 */
export function buildStamp(root = REPO_ROOT): RunState['build'] {
  const commit = git(root, ['rev-parse', 'HEAD']).trim()
  const diff = git(root, ['diff', 'HEAD', '--binary', ...CODE_ONLY])
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z', ...CODE_ONLY])
    .split('\0')
    .filter(Boolean)
    .sort()
  const hash = createHash('sha256').update(diff)
  for (const file of untracked) {
    hash.update(file).update(readFileSync(join(root, file)))
  }
  return { commit, tree: hash.digest('hex').slice(0, 16), dirty: diff !== '' || untracked.length > 0 }
}

async function gitAsync(root: string, args: string[]): Promise<string> {
  const result = await runAsync('git', args, {
    cwd: root,
    env: ChildEnv.with(),
    detached: false,
    timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
  })
  if (result.timedOut || result.code !== 0 || result.signal !== null) {
    throw new Error(
      result.stderr.trim() ||
        `git ${args[0] ?? ''} ${result.timedOut ? 'timed out' : `exited ${String(result.code ?? result.signal ?? 'unknown')}`}`,
    )
  }
  return result.stdout
}

export async function buildStampAsync(root = REPO_ROOT): Promise<RunState['build']> {
  const [commitRaw, diff, untrackedRaw] = await Promise.all([
    gitAsync(root, ['rev-parse', 'HEAD']),
    gitAsync(root, ['diff', 'HEAD', '--binary', ...CODE_ONLY]),
    gitAsync(root, ['ls-files', '--others', '--exclude-standard', '-z', ...CODE_ONLY]),
  ])
  const commit = commitRaw.trim()
  const untracked = untrackedRaw.split('\0').filter(Boolean).sort()
  const hash = createHash('sha256').update(diff)
  for (const file of untracked) {
    hash.update(file).update(readFileSync(join(root, file)))
  }
  return { commit, tree: hash.digest('hex').slice(0, 16), dirty: diff !== '' || untracked.length > 0 }
}

export interface RoundTreeStamp {
  commit: string
  tree: string
  dirty: boolean
  status: string
}

export function roundTreeStamp(root = REPO_ROOT): RoundTreeStamp {
  const commitRes = runCommandResult('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    env: ChildEnv.with(),
    timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
  })
  if (commitRes.error !== null || commitRes.status !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${commitRes.error ?? commitRes.stderr.trim()}`)
  }
  const diffRes = runCommandResult('git', ['diff', 'HEAD', '--binary'], {
    cwd: root,
    env: ChildEnv.with(),
    timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
  })
  if (diffRes.error !== null || diffRes.status !== 0) {
    throw new Error(`git diff HEAD --binary failed: ${diffRes.error ?? diffRes.stderr.trim()}`)
  }
  const untrackedRes = runCommandResult('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    env: ChildEnv.with(),
    timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
  })
  if (untrackedRes.error !== null || untrackedRes.status !== 0) {
    throw new Error(`git ls-files --others failed: ${untrackedRes.error ?? untrackedRes.stderr.trim()}`)
  }
  const statusRes = runCommandResult('git', ['status', '--porcelain=v1', '-uall'], {
    cwd: root,
    env: ChildEnv.with(),
    timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
  })
  if (statusRes.error !== null || statusRes.status !== 0) {
    throw new Error(`git status failed: ${statusRes.error ?? statusRes.stderr.trim()}`)
  }
  const commit = commitRes.stdout.trim()
  const diff = diffRes.stdout
  const untracked = untrackedRes.stdout.split('\0').filter(Boolean).sort()
  const hash = createHash('sha256').update(commit).update('\0').update(diff).update('\0')
  for (const file of untracked) {
    const full = join(root, file)
    const stat = lstatSync(full)
    hash.update(file).update('\0').update(String(stat.mode)).update('\0')
    if (stat.isSymbolicLink()) {
      hash.update('link:').update(readlinkSync(full)).update('\0')
    } else if (stat.isFile()) {
      hash.update('file:').update(readFileSync(full)).update('\0')
    }
  }
  return {
    commit,
    tree: hash.digest('hex').slice(0, 16),
    dirty: diff !== '' || untracked.length > 0 || statusRes.stdout.trim() !== '',
    status: statusRes.stdout,
  }
}

/** When the process started, as `ps` reports it; null once it has exited. Guards against a reused PID. */
export function processStartTime(pid: number): string | null {
  try {
    // `ps` prints the start time in local time and locale; fix both so every caller compares the same string.
    const started = runCommand('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: ChildEnv.with({ TZ: 'UTC', LC_ALL: 'C' }),
      timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
    }).trim()
    return started === '' ? null : started
  } catch {
    return null
  }
}

const NoSuchProcessSchema = z.object({ code: z.literal('ESRCH') })
const NotPermittedSchema = z.object({ code: z.literal('EPERM') })

export interface ProcessIdentityDeps {
  probe?: (pid: number) => void
  readStart?: (pid: number) => CommandResult
}

/**
 * What a PID is now, for deciding whether a process or lock holder is gone. Only the kernel saying ESRCH gives
 * `exited`; if `ps` returns no start time after a live probe, re-probing `kill(pid, 0)` distinguishes a process that
 * exited in between (`exited`) from a live or zombie process or a failed `ps` (`unknown`), which never counts as gone.
 */
export function processIdentity(pid: number, deps: ProcessIdentityDeps = {}): ProcessIdentity {
  const probe =
    deps.probe ??
    ((target: number) => {
      process.kill(target, 0)
    })
  const readStart =
    deps.readStart ??
    ((target: number) =>
      runCommandResult('ps', ['-o', 'lstart=', '-p', String(target)], {
        env: ChildEnv.with({ TZ: 'UTC', LC_ALL: 'C' }),
        timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
      }))
  const checkAlive = (): ProcessIdentity | null => {
    try {
      probe(pid)
      return null
    } catch (error) {
      if (parseUnknown(NoSuchProcessSchema, error).isOk()) {
        return { state: 'exited' }
      }
      if (parseUnknown(NotPermittedSchema, error).isOk()) {
        return null
      }
      return { state: 'unknown', detail: error instanceof Error ? error.message : String(error) }
    }
  }
  const initial = checkAlive()
  if (initial !== null) {
    return initial
  }
  const result = readStart(pid)
  const started = result.stdout.trim()
  if (result.error === null && result.status === 0 && started !== '') {
    return { state: 'running', startedAt: started }
  }
  const recheck = checkAlive()
  if (recheck?.state === 'exited') {
    return recheck
  }
  return { state: 'unknown', detail: `ps -p ${pid} gave no start time: ${commandFailureDetail('ps', result)}` }
}

/** True only for the exact process this run started, never another that reused its PID. */
export function isOurProcess(recorded: RecordedProcess): boolean {
  return processStartTime(recorded.pid) === recorded.startedAt
}

function lines(command: string, args: string[]): number[] {
  try {
    return runCommand(command, args, { env: ChildEnv.with(), timeoutMs: PROBE_COMMAND_TIMEOUT_MS })
      .split('\n')
      .filter(Boolean)
      .map(Number)
  } catch {
    return []
  }
}

const NETSTAT_PORT_SUFFIX = /\.(\d+)$/
const NETSTAT_PROCESS_PID_SUFFIX = /:([1-9]\d*)$/

export function parseNetstatListeners(stdout: string): Result<Map<number, number[]>, string> {
  const rawLines = stdout.split('\n')
  let localAddrCol = -1
  let stateCol = -1
  let processPidCol = -1
  let trailingCols = -1
  let headerColCount = 0
  let headerIndex = -1

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]?.trim() ?? ''
    if (!trimmed.startsWith('Proto ')) {
      continue
    }
    const normalized = trimmed
      .replace(/\bLocal Address\b/, 'Local_Address')
      .replace(/\bForeign Address\b/, 'Foreign_Address')
    const cols = normalized.split(/\s+/)
    localAddrCol = cols.indexOf('Local_Address')
    stateCol = cols.indexOf('(state)')
    processPidCol = cols.indexOf('process:pid')
    if (localAddrCol < 0 || stateCol < 0 || processPidCol < 0 || processPidCol <= stateCol) {
      return Err(`netstat header missing required columns: ${JSON.stringify(trimmed)}`)
    }
    headerColCount = cols.length
    trailingCols = cols.length - 1 - processPidCol
    headerIndex = i
    break
  }

  if (headerIndex < 0) {
    return Err('netstat output missing TCP header line')
  }

  const byPort = new Map<number, number[]>()
  for (let i = headerIndex + 1; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]?.trim() ?? ''
    if (trimmed === '' || !trimmed.startsWith('tcp')) {
      continue
    }
    const tokens = trimmed.split(/\s+/)
    if (tokens[stateCol] !== 'LISTEN') {
      continue
    }
    if (tokens.length < headerColCount) {
      return Err(`netstat LISTEN row has too few columns: ${JSON.stringify(trimmed)}`)
    }
    const localAddr = tokens[localAddrCol] ?? ''
    const portMatch = NETSTAT_PORT_SUFFIX.exec(localAddr)
    if (portMatch?.[1] === undefined) {
      return Err(`netstat LISTEN row has unparseable local address: ${JSON.stringify(localAddr)}`)
    }
    const port = Number(portMatch[1])
    if (!Number.isInteger(port) || port <= 0) {
      return Err(`netstat LISTEN row has invalid port: ${JSON.stringify(localAddr)}`)
    }
    const processPidEnd = tokens.length - trailingCols
    if (processPidEnd <= processPidCol) {
      return Err(`netstat LISTEN row missing process:pid column: ${JSON.stringify(trimmed)}`)
    }
    const processPidToken = tokens.slice(processPidCol, processPidEnd).join(' ')
    const pidMatch = NETSTAT_PROCESS_PID_SUFFIX.exec(processPidToken)
    if (pidMatch?.[1] === undefined) {
      return Err(`netstat LISTEN row missing PID in process:pid: ${JSON.stringify(processPidToken)}`)
    }
    const pid = Number(pidMatch[1])
    if (!Number.isInteger(pid) || pid <= 0) {
      return Err(`netstat LISTEN row has invalid PID: ${JSON.stringify(processPidToken)}`)
    }
    const existing = byPort.get(port)
    if (existing === undefined) {
      byPort.set(port, [pid])
    } else if (!existing.includes(pid)) {
      existing.push(pid)
    }
  }
  return Ok(byPort)
}

export function parseLsofListeners(stdout: string): Map<number, number[]> {
  const byPort = new Map<number, number[]>()
  let currentPid: number | null = null
  for (const rawLine of stdout.split('\n')) {
    if (rawLine.startsWith('p')) {
      const parsed = Number(rawLine.slice(1))
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null
    } else if (rawLine.startsWith('n') && currentPid !== null) {
      const match = /:(\d+)$/.exec(rawLine)
      if (match?.[1] !== undefined) {
        const port = Number(match[1])
        if (Number.isInteger(port) && port > 0) {
          const existing = byPort.get(port)
          if (existing === undefined) {
            byPort.set(port, [currentPid])
          } else if (!existing.includes(currentPid)) {
            existing.push(currentPid)
          }
        }
      }
    }
  }
  return byPort
}

export interface TcpListenersOptions {
  platform?: NodeJS.Platform
  run?: (command: string, args: string[], timeoutMs: number) => CommandResult
}

export function tcpListeners(
  timeoutMs = PROBE_COMMAND_TIMEOUT_MS,
  options: TcpListenersOptions = {},
): Result<Map<number, number[]>, string> {
  const platform = options.platform ?? process.platform
  const run =
    options.run ??
    ((command: string, args: string[], limitMs: number): CommandResult =>
      runCommandResult(command, args, {
        env: ChildEnv.with({ LC_ALL: 'C' }),
        timeoutMs: limitMs,
      }))

  if (platform === 'darwin') {
    const result = run('netstat', ['-anv', '-p', 'tcp'], timeoutMs)
    if (result.error !== null) {
      return Err(`netstat failed: ${result.error}`)
    }
    if (result.status !== 0) {
      return Err(`netstat exited ${String(result.status)}: ${result.stderr.trim() || 'unknown error'}`)
    }
    return parseNetstatListeners(result.stdout)
  }

  const result = run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], timeoutMs)
  if (result.error !== null) {
    return Err(`lsof failed: ${result.error}`)
  }
  if (result.status === 0) {
    return Ok(parseLsofListeners(result.stdout))
  }
  if (result.status === 1 && result.stdout.trim() === '' && result.stderr.trim() === '') {
    return Ok(new Map())
  }
  return Err(`lsof exited ${String(result.status)}: ${result.stderr.trim() || 'unknown error'}`)
}

/** PIDs listening on a TCP port. */
export function listeners(port: number): number[] {
  const res = tcpListeners()
  return res.isOk() ? [...(res.unwrap().get(port) ?? [])] : []
}

export function strictListeningPidsByPort(timeoutMs = PROBE_COMMAND_TIMEOUT_MS): Result<Map<number, number[]>, string> {
  return tcpListeners(timeoutMs)
}

export function listeningPidsByPort(): Map<number, number[]> {
  const res = tcpListeners()
  return res.isOk() ? res.unwrap() : new Map<number, number[]>()
}

export function processGroups(pids: readonly number[]): Map<number, number> {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))]
  const groups = new Map<number, number>()
  if (unique.length === 0) {
    return groups
  }
  const result = runCommandResult('ps', ['-o', 'pid=,pgid=', '-p', unique.join(',')], {
    env: ChildEnv.with(),
    timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
  })
  if (result.error !== null || result.stdout === '') {
    return groups
  }
  for (const line of result.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length === 2) {
      const pid = Number(parts[0])
      const pgid = Number(parts[1])
      if (Number.isInteger(pid) && Number.isInteger(pgid) && pid > 0 && pgid > 0) {
        groups.set(pid, pgid)
      }
    }
  }
  return groups
}

export interface PortOwnership {
  owned: boolean
  holders: number[]
}

export function portOwnershipFromSnapshot(
  port: number,
  leader: number,
  listenersByPort: ReadonlyMap<number, readonly number[]>,
  groupsByPid: ReadonlyMap<number, number>,
): PortOwnership {
  const holders = [...(listenersByPort.get(port) ?? [])]
  const owned = holders.length > 0 && holders.every((pid) => groupsByPid.get(pid) === leader)
  return { owned, holders }
}

/** The process group a process runs in, or null once it has exited. */
export function processGroup(pid: number): number | null {
  return lines('ps', ['-o', 'pgid=', '-p', String(pid)])[0] ?? null
}

/** Launch starts each process as its own group leader, so its children share the leader's PID as their group. */
export function portOwnedBy(port: number, leader: number): boolean {
  const res = tcpListeners()
  if (res.isErr()) {
    return false
  }
  const pids = res.unwrap().get(port) ?? []
  if (pids.length === 0) {
    return false
  }
  const groups = processGroups(pids)
  return pids.every((pid) => groups.get(pid) === leader)
}

export interface ProcessPortOwnership {
  portOwned: boolean
  processOurs: boolean
}

export function ownsProcessOnPort(recorded: RecordedProcess, port: number): ProcessPortOwnership {
  const res = tcpListeners()
  const holders = res.isOk() ? [...(res.unwrap().get(port) ?? [])] : []
  const uniquePids = [...new Set([recorded.pid, ...holders].filter((pid) => Number.isInteger(pid) && pid > 0))]
  if (uniquePids.length === 0) {
    return { portOwned: false, processOurs: false }
  }
  const psRes = runCommandResult('ps', ['-o', 'pid=,pgid=,lstart=', '-p', uniquePids.join(',')], {
    env: ChildEnv.with({ TZ: 'UTC', LC_ALL: 'C' }),
    timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
  })
  const groups = new Map<number, number>()
  let recordedStart: string | null = null
  if (psRes.error === null && psRes.stdout !== '') {
    for (const line of psRes.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
      if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
        const pid = Number(match[1])
        const pgid = Number(match[2])
        const lstart = match[3].trim()
        groups.set(pid, pgid)
        if (pid === recorded.pid) {
          recordedStart = lstart
        }
      }
    }
  }
  const processOurs = recordedStart === recorded.startedAt
  const portOwned = res.isOk() && holders.length > 0 && holders.every((pid) => groups.get(pid) === recorded.pid)
  return { portOwned, processOurs }
}

export async function wait(ms: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, ms)
  })
}

/** Canonicalizes a path by resolving symlinks on its deepest existing ancestor. */
export function canonicalizePath(targetPath: string): string {
  let probe = resolve(targetPath)
  const suffix: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(probe)
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real
    } catch {
      const parent = dirname(probe)
      if (parent === probe) {
        return suffix.length > 0 ? join(probe, ...suffix.reverse()) : probe
      }
      suffix.push(basename(probe))
      probe = parent
    }
  }
}

function normalizeForCompare(value: string, platform: NodeJS.Platform): string {
  return platform === 'darwin' || platform === 'win32' ? value.toLowerCase() : value
}

/** True when `childPath` is equal to or strictly inside `parentPath` after symlink canonicalization. */
export function isPathInside(
  childPath: string,
  parentPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rel = relative(
    normalizeForCompare(canonicalizePath(parentPath), platform),
    normalizeForCompare(canonicalizePath(childPath), platform),
  )
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

const AsarDirSchema = z.object({ files: z.record(z.string(), z.unknown()) })
const AsarFileSchema = z.object({ offset: z.string(), size: z.number().int().nonnegative() })
const ASAR_LIMIT = 32 * 1024 * 1024

/** One packed file from an asar archive, by its path inside it; null when it is missing, unpacked or unreadable. */
export function readAsarFile(asarPath: string, path: readonly string[]): Buffer | null {
  let fd: number | null = null
  try {
    fd = openSync(asarPath, 'r')
    const pre = Buffer.alloc(16)
    if (readSync(fd, pre, 0, 16, 0) !== 16) {
      return null
    }
    const headerSize = pre.readUInt32LE(4)
    const jsonLen = pre.readUInt32LE(12)
    if (jsonLen === 0 || jsonLen > ASAR_LIMIT || headerSize < jsonLen) {
      return null
    }
    const headerBuf = Buffer.alloc(jsonLen)
    if (readSync(fd, headerBuf, 0, jsonLen, 16) !== jsonLen) {
      return null
    }
    let node: unknown = JSON.parse(headerBuf.toString('utf8'))
    for (const name of path) {
      const dir = parseUnknown(AsarDirSchema, node)
      if (dir.isErr()) {
        return null
      }
      node = dir.unwrap().files[name]
    }
    const parsed = parseUnknown(AsarFileSchema, node)
    if (parsed.isErr()) {
      return null
    }
    const entry = parsed.unwrap()
    const offset = Number(entry.offset)
    if (!Number.isSafeInteger(offset) || offset < 0 || entry.size > ASAR_LIMIT) {
      return null
    }
    const contents = Buffer.alloc(entry.size)
    return readSync(fd, contents, 0, entry.size, 8 + headerSize + offset) === entry.size ? contents : null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      closeSync(fd)
    }
  }
}

const asarOf = (appBundle: string): string => join(appBundle, 'Contents/Resources/app.asar')

const BundlePackageSchema = z.object({
  bccReleaseVersion: z.string().nullable().catch(null),
  bccSourceCommit: z.string().nullable().catch(null),
  bccSourceDirty: z.boolean().nullable().catch(null),
})

/** What `desktop/build.sh` stamped into a bundle's `package.json`, or null when that file can't be read. */
export function readBundleProvenance(appBundle: string): Omit<BundleProvenance, 'origin' | 'source'> | null {
  const raw = readAsarFile(asarOf(appBundle), ['package.json'])
  if (raw === null) {
    return null
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(raw.toString('utf8'))
  } catch {
    return null
  }
  const parsed = parseUnknown(BundlePackageSchema, decoded)
  if (parsed.isErr()) {
    return null
  }
  const { bccReleaseVersion, bccSourceCommit, bccSourceDirty } = parsed.unwrap()
  return { release: bccReleaseVersion, commit: bccSourceCommit, dirty: bccSourceDirty }
}

/** Why a packaged macOS .app bundle cannot be safely launched in verify mode, or null when verify-capable. */
export function verifyCapableBundleProblem(appBundle: string): string | null {
  if (!existsSync(join(appBundle, 'Contents/MacOS/Bitcoin Control Center'))) {
    return `does not look like a macOS Bitcoin Control Center.app bundle: ${appBundle}`
  }
  const asarPath = asarOf(appBundle)
  if (!existsSync(asarPath)) {
    return `is missing Contents/Resources/app.asar (not verify-capable): ${appBundle}`
  }
  const mainIndex = readAsarFile(asarPath, ['app', 'main', 'index.js'])?.toString('utf8') ?? null
  if (mainIndex === null) {
    return `could not read app/main/index.js from Contents/Resources/app.asar (not verify-capable): ${appBundle}`
  }
  if (!mainIndex.includes('BCC_VERIFY_CONFIG')) {
    return `does not contain the BCC_VERIFY_CONFIG marker in Contents/Resources/app.asar (older or non-verify-capable bundle): ${appBundle}`
  }
  if (!mainIndex.includes('strikeApiUrl')) {
    return `predates the fake Strike server (no strikeApiUrl in Contents/Resources/app.asar), so it would call live Strike; rebuild it: ${appBundle}`
  }
  return null
}

/** PIDs currently belonging to the process group led by `leader`. */
export function processGroupPids(leader: number): number[] {
  return lines('pgrep', ['-g', String(leader)])
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch {
    return
  }
}

function signalGroup(leader: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-leader, signal)
  } catch {
    // The group exited between the check and the signal.
  }
}

export interface ProcessRow {
  pid: number
  pgid: number
  stat: string
}

export type ProcessSnapshot = { ok: true; rows: ProcessRow[] } | { ok: false; detail: string }

export function parseProcessSnapshot(result: CommandResult): ProcessSnapshot {
  if (result.error !== null || result.status !== 0) {
    return { ok: false, detail: `ps -axo pid=,pgid=,stat= failed: ${commandFailureDetail('ps', result)}` }
  }
  const rawLines = result.stdout.split('\n').filter((line) => line.trim() !== '')
  if (rawLines.length === 0) {
    return { ok: false, detail: 'ps -axo pid=,pgid=,stat= returned no processes' }
  }
  const rows: ProcessRow[] = []
  for (const line of rawLines) {
    const parts = line.trim().split(/\s+/)
    const [pidText, pgidText, stat] = parts
    if (
      parts.length !== 3 ||
      pidText === undefined ||
      pgidText === undefined ||
      stat === undefined ||
      !/^[1-9]\d*$/.test(pidText) ||
      !/^\d+$/.test(pgidText) ||
      stat === ''
    ) {
      return { ok: false, detail: `ps -axo pid=,pgid=,stat= returned unparseable row: ${JSON.stringify(line)}` }
    }
    rows.push({ pid: Number(pidText), pgid: Number(pgidText), stat })
  }
  return { ok: true, rows }
}

export function readProcessSnapshot(): ProcessSnapshot {
  return parseProcessSnapshot(
    runCommandResult('ps', ['-axo', 'pid=,pgid=,stat='], {
      env: ChildEnv.with({ LC_ALL: 'C' }),
      timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
    }),
  )
}

export type GroupState =
  | { state: 'ours'; leaderAlive: boolean }
  | { state: 'gone' }
  | { state: 'unknown'; detail: string }

export interface GroupProbeDeps {
  identify?: (pid: number) => ProcessIdentity
  snapshot?: () => ProcessSnapshot
}

function sampleGroupState(
  recorded: RecordedProcess,
  identify: (pid: number) => ProcessIdentity,
  snapshot: () => ProcessSnapshot,
): GroupState | 'contradiction' {
  const id = identify(recorded.pid)
  if (id.state === 'unknown') {
    return { state: 'unknown', detail: id.detail }
  }
  if (id.state === 'running' && id.startedAt !== recorded.startedAt) {
    // A PID cannot be reused while any process still has it as its process group ID.
    return { state: 'gone' }
  }
  const snap = snapshot()
  if (!snap.ok) {
    return { state: 'unknown', detail: snap.detail }
  }
  const leaderRow = snap.rows.find((row) => row.pid === recorded.pid)
  const liveMembers = snap.rows.filter((row) => row.pgid === recorded.pid && !row.stat.startsWith('Z'))
  if (id.state === 'running') {
    if (leaderRow === undefined) {
      return 'contradiction'
    }
    if (leaderRow.stat.startsWith('Z')) {
      return liveMembers.length > 0 ? { state: 'ours', leaderAlive: false } : { state: 'gone' }
    }
    return { state: 'ours', leaderAlive: true }
  }
  if (leaderRow !== undefined && !leaderRow.stat.startsWith('Z')) {
    return 'contradiction'
  }
  return liveMembers.length > 0 ? { state: 'ours', leaderAlive: false } : { state: 'gone' }
}

const POLL_BACKOFF_MS = [50, 100, 200, 400, 500] as const

export function nextPollDelay(step: number): number {
  return POLL_BACKOFF_MS[Math.min(step, POLL_BACKOFF_MS.length - 1)] ?? 500
}

export interface ScopedProcessRow extends ProcessRow {
  lstart: string
}

export type ScopedProcessSnapshot = { ok: true; rows: ScopedProcessRow[] } | { ok: false; detail: string }

const SCOPED_PS_LINE = /^\s*([1-9]\d*)\s+(\d+)\s+(\S+)\s+(.+)$/

export function parseScopedGroupSnapshot(result: CommandResult): ScopedProcessSnapshot {
  if (result.error !== null) {
    return { ok: false, detail: `ps -o pid=,pgid=,stat=,lstart= failed: ${commandFailureDetail('ps', result)}` }
  }
  const stderr = result.stderr.trim()
  if (result.status === 1 && result.stdout.trim() === '') {
    if (stderr === '' || /process (?:id|group) too large/i.test(stderr)) {
      return { ok: true, rows: [] }
    }
    return { ok: false, detail: `ps -o pid=,pgid=,stat=,lstart= failed: ${stderr}` }
  }
  if (result.status !== 0) {
    return { ok: false, detail: `ps -o pid=,pgid=,stat=,lstart= failed: ${commandFailureDetail('ps', result)}` }
  }
  const rows: ScopedProcessRow[] = []
  for (const line of result.stdout.split('\n')) {
    if (line.trim() === '') {
      continue
    }
    const match = SCOPED_PS_LINE.exec(line)
    if (
      match?.[1] === undefined ||
      match[2] === undefined ||
      match[3] === undefined ||
      match[4] === undefined ||
      match[4].trim() === ''
    ) {
      return { ok: false, detail: `ps -o pid=,pgid=,stat=,lstart= returned unparseable row: ${JSON.stringify(line)}` }
    }
    rows.push({
      pid: Number(match[1]),
      pgid: Number(match[2]),
      stat: match[3],
      lstart: match[4].trim(),
    })
  }
  return { ok: true, rows }
}

export function readScopedGroupSnapshot(leader: number): ScopedProcessSnapshot {
  return parseScopedGroupSnapshot(
    runCommandResult('ps', ['-o', 'pid=,pgid=,stat=,lstart=', '-p', String(leader), '-g', String(leader)], {
      env: ChildEnv.with({ TZ: 'UTC', LC_ALL: 'C' }),
      timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
    }),
  )
}

function sampleScopedGroupState(recorded: RecordedProcess): GroupState | 'contradiction' {
  const snap = readScopedGroupSnapshot(recorded.pid)
  if (!snap.ok) {
    return { state: 'unknown', detail: snap.detail }
  }
  const leaderRow = snap.rows.find((row) => row.pid === recorded.pid)
  const liveMembers = snap.rows.filter((row) => row.pgid === recorded.pid && !row.stat.startsWith('Z'))
  if (leaderRow !== undefined) {
    if (leaderRow.lstart !== recorded.startedAt) {
      return { state: 'gone' }
    }
    if (leaderRow.stat.startsWith('Z')) {
      return liveMembers.length > 0 ? { state: 'ours', leaderAlive: false } : { state: 'gone' }
    }
    return { state: 'ours', leaderAlive: true }
  }
  try {
    process.kill(recorded.pid, 0)
    return 'contradiction'
  } catch (error) {
    if (parseUnknown(NoSuchProcessSchema, error).isOk()) {
      return liveMembers.length > 0 ? { state: 'ours', leaderAlive: false } : { state: 'gone' }
    }
    if (parseUnknown(NotPermittedSchema, error).isOk()) {
      return 'contradiction'
    }
    return { state: 'unknown', detail: error instanceof Error ? error.message : String(error) }
  }
}

/** Never signal or prune on `unknown`. */
export function groupState(recorded: RecordedProcess, deps: GroupProbeDeps = {}): GroupState {
  if (deps.identify === undefined && deps.snapshot === undefined) {
    const first = sampleScopedGroupState(recorded)
    if (first !== 'contradiction') {
      return first
    }
    const second = sampleScopedGroupState(recorded)
    return second === 'contradiction'
      ? { state: 'unknown', detail: `contradictory process observations for PID ${recorded.pid}` }
      : second
  }
  const identify = deps.identify ?? processIdentity
  const snapshot = deps.snapshot ?? readProcessSnapshot
  const first = sampleGroupState(recorded, identify, snapshot)
  if (first !== 'contradiction') {
    return first
  }
  const second = sampleGroupState(recorded, identify, snapshot)
  return second === 'contradiction'
    ? { state: 'unknown', detail: `contradictory process observations for PID ${recorded.pid}` }
    : second
}

export type StopOutcome =
  | { state: 'stopped' }
  | { state: 'not-running' }
  | { state: 'still-running'; detail: string }
  | { state: 'unknown'; detail: string }

export interface StopProcessDeps extends GroupProbeDeps {
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void
  signalGroup?: (leader: number, signal: NodeJS.Signals) => void
  log?: (line: string) => void
  wait?: (ms: number) => Promise<void>
  electronGraceMs?: number
  termGraceMs?: number
  killConfirmMs?: number
}

export interface StopGroupsResult {
  gone: RecordedProcess[]
  unresolved: Array<{ recorded: RecordedProcess; detail: string }>
}

/** Unconfirmed or surviving groups stay in `unresolved` so callers never prune or drop their records. */
export async function stopRecordedGroups(
  records: readonly RecordedProcess[],
  stop: (recorded: RecordedProcess) => Promise<StopOutcome> = stopProcess,
  deps: GroupProbeDeps & { wait?: (ms: number) => Promise<void>; confirmMs?: number } = {},
): Promise<StopGroupsResult> {
  const sleep = deps.wait ?? wait
  const confirmMs = deps.confirmMs ?? 3_000
  const unique = records.filter(
    (recorded, index) =>
      records.findIndex((other) => other.pid === recorded.pid && other.startedAt === recorded.startedAt) === index,
  )
  const unresolved: Array<{ recorded: RecordedProcess; detail: string }> = []
  const toConfirm: RecordedProcess[] = []
  for (const recorded of unique) {
    const outcome = await stop(recorded)
    if (outcome.state === 'unknown' || outcome.state === 'still-running') {
      unresolved.push({ recorded, detail: outcome.detail })
    } else {
      toConfirm.push(recorded)
    }
  }
  const gone: RecordedProcess[] = []
  let pending = toConfirm
  const confirmDeadline = Date.now() + confirmMs
  for (let attempt = 0; pending.length > 0; attempt += 1) {
    const timedOut = attempt > 0 && Date.now() >= confirmDeadline
    const nextPending: RecordedProcess[] = []
    for (const recorded of pending) {
      const current = groupState(recorded, deps)
      if (current.state === 'gone') {
        gone.push(recorded)
      } else if (current.state === 'unknown') {
        unresolved.push({ recorded, detail: current.detail })
      } else if (timedOut) {
        unresolved.push({ recorded, detail: `${recorded.name} (PID ${recorded.pid}) is still running` })
      } else {
        nextPending.push(recorded)
      }
    }
    pending = nextPending
    if (pending.length > 0) {
      await sleep(50)
    }
  }
  return { gone, unresolved }
}

/** Only for a group whose start this call witnessed; never signals or confirms empty when the snapshot fails. */
export async function stopOwnGroup(
  leader: number,
  deps: {
    snapshot?: () => ProcessSnapshot
    signalGroup?: (pgid: number, signal: NodeJS.Signals) => void
    wait?: (ms: number) => Promise<void>
    termGraceMs?: number
    killConfirmMs?: number
  } = {},
): Promise<Result<void, string>> {
  const snapshot = deps.snapshot ?? readProcessSnapshot
  const sendGroup = deps.signalGroup ?? signalGroup
  const sleep = deps.wait ?? wait
  const termGraceMs = deps.termGraceMs ?? 10_000
  const killConfirmMs = deps.killConfirmMs ?? 2_000
  const checkLive = (): { state: 'empty' } | { state: 'live' } | { state: 'unknown'; detail: string } => {
    const snap = snapshot()
    if (!snap.ok) {
      return { state: 'unknown', detail: snap.detail }
    }
    return snap.rows.some((row) => row.pgid === leader && !row.stat.startsWith('Z'))
      ? { state: 'live' }
      : { state: 'empty' }
  }
  let state = checkLive()
  if (state.state === 'empty') {
    return Ok(undefined)
  }
  if (state.state === 'unknown') {
    return Err(state.detail)
  }
  sendGroup(leader, 'SIGTERM')
  const termDeadline = Date.now() + termGraceMs
  for (let step = 0, waited = 0; waited < termGraceMs && Date.now() < termDeadline; step += 1) {
    const delay = Math.min(nextPollDelay(step), Math.max(1, termGraceMs - waited))
    await sleep(delay)
    waited += delay
    state = checkLive()
    if (state.state === 'empty') {
      return Ok(undefined)
    }
    if (state.state === 'unknown') {
      return Err(state.detail)
    }
  }
  state = checkLive()
  if (state.state === 'empty') {
    return Ok(undefined)
  }
  if (state.state === 'unknown') {
    return Err(state.detail)
  }
  sendGroup(leader, 'SIGKILL')
  const killDeadline = Date.now() + killConfirmMs
  for (let step = 0, waited = 0; waited < killConfirmMs && Date.now() < killDeadline; step += 1) {
    const delay = Math.min(nextPollDelay(step), Math.max(1, killConfirmMs - waited))
    await sleep(delay)
    waited += delay
    state = checkLive()
    if (state.state === 'empty') {
      return Ok(undefined)
    }
    if (state.state === 'unknown') {
      return Err(state.detail)
    }
  }
  return Err(`process group ${leader} still has live members after SIGKILL`)
}

export interface CleanQuitResult {
  wasRunning: boolean
  exited: boolean
  survivors: number[]
}

/**
 * Asks a single recorded leader process to quit gracefully via SIGTERM (not SIGKILL, and not signaling the whole
 * group) so Electron runs its `before-quit` hook and stops Sentinel and Tor cleanly.
 */
export async function quitProcessCleanly(recorded: RecordedProcess, timeoutMs = 12_000): Promise<CleanQuitResult> {
  const initial = groupState(recorded)
  if (initial.state !== 'ours' || !initial.leaderAlive) {
    const survivors = processGroupPids(recorded.pid)
    return { wasRunning: false, exited: false, survivors }
  }
  signalProcess(recorded.pid, 'SIGTERM')
  for (let step = 0, waited = 0; waited < timeoutMs; step += 1) {
    const current = groupState(recorded)
    if (current.state === 'gone') {
      return { wasRunning: true, exited: true, survivors: [] }
    }
    const delay = Math.min(nextPollDelay(step), Math.max(1, timeoutMs - waited))
    await wait(delay)
    waited += delay
  }
  const finalState = groupState(recorded)
  if (finalState.state === 'gone') {
    return { wasRunning: true, exited: true, survivors: [] }
  }
  const survivors = processGroupPids(recorded.pid)
  return { wasRunning: true, exited: false, survivors }
}

/** Never signals when identity or group membership is `unknown`. */
export async function stopProcess(recorded: RecordedProcess, deps: StopProcessDeps = {}): Promise<StopOutcome> {
  const sendProcess = deps.signalProcess ?? signalProcess
  const sendGroup = deps.signalGroup ?? signalGroup
  const log = deps.log ?? console.log
  const sleep = deps.wait ?? wait
  const electronGraceMs = deps.electronGraceMs ?? 8_000
  const termGraceMs = deps.termGraceMs ?? 10_000
  const killConfirmMs = deps.killConfirmMs ?? 3_000

  let current = groupState(recorded, deps)
  if (current.state === 'unknown') {
    log(`${recorded.name}: PID ${recorded.pid} not signalled: ${current.detail}`)
    return { state: 'unknown', detail: current.detail }
  }
  if (current.state === 'gone') {
    log(`${recorded.name}: not running (PID ${recorded.pid} has exited or belongs to another process)`)
    return { state: 'not-running' }
  }
  const waitUntilNotOurs = async (limitMs: number): Promise<GroupState> => {
    for (let step = 0, waited = 0; waited < limitMs; step += 1) {
      const delay = Math.min(nextPollDelay(step), Math.max(1, limitMs - waited))
      await sleep(delay)
      waited += delay
      const next = groupState(recorded, deps)
      if (next.state !== 'ours') {
        return next
      }
    }
    return groupState(recorded, deps)
  }
  if (recorded.name === 'electron' && current.leaderAlive) {
    sendProcess(recorded.pid, 'SIGTERM')
    current = await waitUntilNotOurs(electronGraceMs)
    if (current.state === 'gone') {
      log(`${recorded.name}: stopped PID ${recorded.pid}`)
      return { state: 'stopped' }
    }
    if (current.state === 'unknown') {
      log(`${recorded.name}: PID ${recorded.pid} not signalled further: ${current.detail}`)
      return { state: 'unknown', detail: current.detail }
    }
  }
  sendGroup(recorded.pid, 'SIGTERM')
  current = await waitUntilNotOurs(termGraceMs)
  if (current.state === 'gone') {
    log(`${recorded.name}: stopped PID ${recorded.pid}`)
    return { state: 'stopped' }
  }
  if (current.state === 'unknown') {
    log(`${recorded.name}: PID ${recorded.pid} not signalled further: ${current.detail}`)
    return { state: 'unknown', detail: current.detail }
  }
  sendGroup(recorded.pid, 'SIGKILL')
  current = await waitUntilNotOurs(killConfirmMs)
  if (current.state === 'gone') {
    log(`${recorded.name}: stopped PID ${recorded.pid}`)
    return { state: 'stopped' }
  }
  if (current.state === 'unknown') {
    return { state: 'unknown', detail: current.detail }
  }
  return { state: 'still-running', detail: `${recorded.name} (PID ${recorded.pid}) still runs after SIGKILL` }
}

/** Runs one Docker CLI command: against `target` when given, else with the caller's own Docker settings. */
export type DockerCommandRunner = (args: string[], target?: DockerTarget, timeoutMs?: number) => CommandResult

function defaultDockerTimeoutMs(args: readonly string[]): number {
  const sub = args[0] ?? ''
  if (sub === 'build' || sub === 'pull') {
    return 600_000
  }
  if (sub === 'run') {
    return 180_000
  }
  if (sub === 'rm' || sub === 'create' || sub === 'start' || sub === 'cp') {
    return 60_000
  }
  return AUDIT_COMMAND_TIMEOUT_MS
}

export const runDocker: DockerCommandRunner = (args, target, timeoutMs) =>
  runCommandResult('docker', args, {
    env: target === undefined ? dockerChildEnv() : dockerChildEnvFor(target),
    timeoutMs: timeoutMs ?? defaultDockerTimeoutMs(args),
  })

export type ContainerInspectResult =
  | { state: 'running' }
  | { state: 'stopped' }
  | { state: 'unavailable'; detail: string }

function commandFailureDetail(command: string, result: CommandResult): string {
  const stderr = result.stderr.trim()
  if (stderr !== '') {
    return stderr
  }
  if (result.error !== null && result.error !== '') {
    return result.error
  }
  return result.status === null
    ? `${command} process terminated without an exit status`
    : `${command} exited with status ${result.status}`
}

const dockerFailureDetail = (result: CommandResult): string => commandFailureDetail('docker', result)

const succeeded = (result: CommandResult): boolean => result.error === null && result.status === 0

const DOCKER_CONTEXT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/
const DAEMON_ID_RE = /^[\w.:-]+$/
const DockerContextInspectSchema = z
  .array(
    z.object({
      Endpoints: z.object({ docker: z.object({ Host: z.string().min(1), SkipTLSVerify: z.boolean().optional() }) }),
      TLSMaterial: z.record(z.string(), z.unknown()).nullish(),
    }),
  )
  .length(1)

/**
 * Why emulators can't use this Docker endpoint, or null when they can. Their ports are published on 127.0.0.1, which
 * only a daemon on this machine can do, so only a unix socket, a named pipe or plain TCP on loopback qualifies. An
 * endpoint with a user, query or fragment is refused for every protocol, and the message never repeats those parts,
 * so they can't reach an error or a tracking file.
 */
export function dockerEndpointProblem(endpoint: string): string | null {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return 'The Docker endpoint is not a URL'
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return `The ${url.protocol}// Docker endpoint carries a user, query or fragment; use a plain local socket or loopback address`
  }
  if (url.protocol === 'unix:' || url.protocol === 'npipe:') {
    return null
  }
  if (url.protocol === 'tcp:' && LOOPBACK_HOSTS.has(url.hostname)) {
    return null
  }
  return `Docker endpoint ${url.protocol}//${url.host} is not local; emulators need a daemon on this machine that can publish 127.0.0.1 ports`
}

type Checked<T> = { ok: true; value: T } | { ok: false; detail: string }

function readDaemonId(result: CommandResult): Checked<string> {
  if (!succeeded(result)) {
    return { ok: false, detail: dockerFailureDetail(result) }
  }
  const id = result.stdout.trim()
  return DAEMON_ID_RE.test(id)
    ? { ok: true, value: id }
    : { ok: false, detail: `unexpected docker info output: ${JSON.stringify(id)}` }
}

const INFO_ID = ['info', '--format', '{{.ID}}']

/**
 * The local Docker daemon the caller's shell selects now, resolved in the Docker CLI's order (DOCKER_HOST, then
 * DOCKER_CONTEXT, then `docker context show`), with its engine ID. Refuses remote and TLS endpoints. Runners call
 * this before creating a container and record the result with it; doctor and cleanup never do.
 */
export function captureDockerDaemon(
  docker: DockerCommandRunner = runDocker,
  selection: DockerSelection = callerDockerSelection(),
): Result<DockerDaemon, string> {
  let endpoint = selection.host
  let context: string | undefined
  if (endpoint === undefined) {
    if (selection.context !== undefined) {
      context = selection.context
    } else {
      const shown = docker(['context', 'show'])
      if (!succeeded(shown)) {
        return Err(`Could not read the current Docker context: ${dockerFailureDetail(shown)}`)
      }
      context = shown.stdout.trim()
    }
    if (!DOCKER_CONTEXT_NAME_RE.test(context)) {
      return Err(`Docker context name ${JSON.stringify(context)} is not valid`)
    }
    const inspected = docker(['context', 'inspect', '--', context])
    if (!succeeded(inspected)) {
      return Err(`Could not inspect Docker context ${context}: ${dockerFailureDetail(inspected)}`)
    }
    let raw: unknown
    try {
      raw = JSON.parse(inspected.stdout)
    } catch {
      return Err(`docker context inspect ${context} did not print JSON`)
    }
    const parsed = parseUnknown(DockerContextInspectSchema, raw)
    const entry = parsed.isOk() ? parsed.unwrap()[0] : undefined
    if (entry === undefined) {
      return Err(`docker context inspect ${context} printed an unexpected shape`)
    }
    if (Object.keys(entry.TLSMaterial ?? {}).length > 0 || entry.Endpoints.docker.SkipTLSVerify === true) {
      return Err(
        `Docker context ${context} uses TLS, so its daemon is not local; emulators need a daemon on this machine`,
      )
    }
    endpoint = entry.Endpoints.docker.Host
  }
  const problem = dockerEndpointProblem(endpoint)
  if (problem !== null) {
    return Err(problem)
  }
  const target: DockerTarget = { endpoint }
  if (context !== undefined) {
    target.context = context
  }
  if (selection.config !== undefined) {
    target.dockerConfig = selection.config
  }
  const id = readDaemonId(docker(INFO_ID, target))
  if (!id.ok) {
    return Err(`Could not read the Docker daemon's ID at ${endpoint}: ${id.detail}`)
  }
  return Ok({ daemonId: id.value, ...target })
}

function describeDaemon(daemon: DockerDaemon): string {
  const where = [daemon.context !== undefined ? `context ${daemon.context}` : '', daemon.endpoint ?? ''].filter(Boolean)
  return where.length > 0 ? where.join(' at ') : "the caller's Docker settings"
}

/** Null when the recorded daemon is the one answering at its endpoint now; otherwise why that can't be confirmed. */
export function dockerDaemonProblem(daemon: DockerDaemon, docker: DockerCommandRunner = runDocker): string | null {
  const id = readDaemonId(docker(INFO_ID, daemon))
  if (!id.ok) {
    return `cannot confirm Docker daemon ${daemon.daemonId} (${describeDaemon(daemon)}): ${id.detail}`
  }
  return id.value === daemon.daemonId
    ? null
    : `${describeDaemon(daemon)} now reaches Docker daemon ${id.value}, not ${daemon.daemonId}, which runs the container`
}

/**
 * Asks the recorded endpoint for its daemon again after Docker reported a container absent, since the identity check
 * and the command were separate connections. Null when the owner still answers; otherwise why absence proves nothing.
 */
function daemonChangedDuring(daemon: DockerDaemon, docker: DockerCommandRunner): string | null {
  const problem = dockerDaemonProblem(daemon, docker)
  return problem === null ? null : `Docker reported it absent, but then ${problem}`
}

/**
 * True only when stderr is Docker's absence diagnostic for exactly this ID (or container name) and nothing else, so a
 * second error or another container's diagnostic never reads as "already gone".
 */
export function reportsOnlyAbsence(stderr: string, containerId: string): boolean {
  const match = /^(?:Error response from daemon: |Error: )?No such (?:container|object): (\S+)$/i.exec(stderr.trim())
  return match?.[1] === containerId
}

/**
 * Inspects one recorded container by its full ID on the daemon its record names, after confirming that daemon is the
 * one answering. Absence counts as stopped only on a confirmed daemon; a record without a daemon can't confirm it.
 */
export function inspectContainer(
  containerId: string,
  daemon: DockerDaemon | undefined,
  docker: DockerCommandRunner = runDocker,
): ContainerInspectResult {
  if (!isValidContainerId(containerId)) {
    return { state: 'unavailable', detail: `invalid container ID: ${containerId}` }
  }
  const problem = daemon === undefined ? null : dockerDaemonProblem(daemon, docker)
  if (problem !== null) {
    return { state: 'unavailable', detail: problem }
  }
  const result = docker(['inspect', '--type', 'container', '-f', '{{.State.Running}}', '--', containerId], daemon)
  if (succeeded(result)) {
    const out = result.stdout.trim()
    if (out === 'true') {
      return { state: 'running' }
    }
    if (out === 'false') {
      return { state: 'stopped' }
    }
    return { state: 'unavailable', detail: `unexpected docker inspect output: ${JSON.stringify(out)}` }
  }
  if (result.error === null && reportsOnlyAbsence(result.stderr, containerId)) {
    if (daemon === undefined) {
      return {
        state: 'unavailable',
        detail: `no daemon recorded for ${containerId}; it may be running on another daemon`,
      }
    }
    const changed = daemonChangedDuring(daemon, docker)
    return changed === null ? { state: 'stopped' } : { state: 'unavailable', detail: changed }
  }
  return { state: 'unavailable', detail: dockerFailureDetail(result) }
}

export interface ContainerRemoveResult {
  containerId: string
  removed: boolean
  detail: string
}

/**
 * Force-removes one recorded container (`docker rm -f -- <containerId>`) on the daemon its record names, after
 * confirming that daemon is the one answering. Counts as removed only when Docker echoes the ID, or reports exactly
 * this ID absent on the confirmed daemon. Anything else, including a different daemon now behind the same socket,
 * returns `removed: false`, so callers keep the record and exit nonzero.
 */
export function removeContainer(
  containerId: string,
  daemon: DockerDaemon | undefined,
  docker: DockerCommandRunner = runDocker,
): ContainerRemoveResult {
  if (!isValidContainerId(containerId)) {
    return { containerId, removed: false, detail: `refusing invalid container ID: ${containerId}` }
  }
  const problem = daemon === undefined ? null : dockerDaemonProblem(daemon, docker)
  if (problem !== null) {
    return { containerId, removed: false, detail: `kept container ${containerId}: ${problem}` }
  }
  const result = docker(['rm', '-f', '--', containerId], daemon)
  const stdout = result.stdout.trim()
  if (succeeded(result) && stdout === containerId) {
    return { containerId, removed: true, detail: `removed container ${containerId}` }
  }
  // `rm -f` exits 0 for a missing ID, silently on current CLIs and with the diagnostic on older ones.
  const absent =
    result.error === null &&
    stdout === '' &&
    (result.stderr.trim() === '' ? result.status === 0 : reportsOnlyAbsence(result.stderr, containerId))
  if (absent && daemon !== undefined) {
    const changed = daemonChangedDuring(daemon, docker)
    return changed === null
      ? { containerId, removed: true, detail: `container ${containerId} already absent from ${daemon.daemonId}` }
      : { containerId, removed: false, detail: `kept container ${containerId}: ${changed}` }
  }
  if (absent) {
    return {
      containerId,
      removed: false,
      detail: `kept container ${containerId}: the current Docker daemon has no such container, but its record names no daemon, so it may still run on another one`,
    }
  }
  return {
    containerId,
    removed: false,
    detail: `could not remove container ${containerId}: ${succeeded(result) ? `unexpected docker rm output: ${JSON.stringify(stdout)}` : dockerFailureDetail(result)}`,
  }
}

export interface TrackedContainer {
  name: string
  containerId: string
  daemon: DockerDaemon | undefined
  /** Set when the records name different daemons for this ID; nothing may then ask any daemon about it. */
  conflict: string | null
}

const sameDaemon = (a: DockerDaemon, b: DockerDaemon): boolean =>
  a.daemonId === b.daemonId && a.endpoint === b.endpoint && a.context === b.context && a.dockerConfig === b.dockerConfig

/**
 * Every recorded container once, keyed by ID: containers.json first, then run.json emulators, then trezor-agent.json.
 * A record's daemon comes from the first source that names one. Two records naming different daemons for one ID mark
 * it as a conflict, so no command asks the wrong daemon to remove it.
 */
export function trackContainers(
  recorded: readonly RecordedContainer[],
  emulators: readonly EmulatorState[],
  trezorAgent?: TrezorAgentRecord | null,
): Map<string, TrackedContainer> {
  const tracked = new Map<string, TrackedContainer>()
  const merge = (name: string, containerId: string, daemon: DockerDaemon | undefined): void => {
    const existing = tracked.get(containerId)
    if (existing === undefined) {
      tracked.set(containerId, { name, containerId, daemon, conflict: null })
    } else if (existing.daemon === undefined) {
      existing.daemon = daemon
    } else if (daemon !== undefined && !sameDaemon(existing.daemon, daemon) && existing.conflict === null) {
      existing.conflict = `the run's records name different Docker daemons for container ${containerId} (${describeDaemon(existing.daemon)} as ${existing.daemon.daemonId}, ${describeDaemon(daemon)} as ${daemon.daemonId}); fix containers.json, run.json or trezor-agent.json by hand`
    }
  }
  for (const entry of recorded) {
    merge(entry.name, entry.containerId, entry.daemon)
  }
  for (const emulator of emulators) {
    merge(`emulator:${emulator.device}`, emulator.containerId, emulator.daemon)
  }
  if (trezorAgent !== undefined && trezorAgent !== null) {
    merge('emulator:trezor', trezorAgent.containerId, trezorAgent.daemon)
  }
  return tracked
}

/** Inspects a tracked container on its daemon; a conflicting record is unavailable without asking any daemon. */
export function inspectTracked(
  containerId: string,
  tracked: TrackedContainer | undefined,
  docker: DockerCommandRunner = runDocker,
): ContainerInspectResult {
  return tracked !== undefined && tracked.conflict !== null
    ? { state: 'unavailable', detail: tracked.conflict }
    : inspectContainer(containerId, tracked?.daemon, docker)
}

type IntentLookup =
  | { status: 'created'; containerId: string }
  | { status: 'absent' }
  | { status: 'unknown'; detail: string }

/** Where `docker create --cidfile` writes a journaled container's ID: inside the run folder, named for the container. */
export function cidFileOf(paths: RunPaths, containerName: string): string {
  return join(paths.runDir, 'cids', `${containerName}.cid`)
}

function readCidFile(file: string): string | null {
  try {
    const id = readFileSync(file, 'utf8').trim()
    return isValidContainerId(id) ? id : null
  } catch {
    return null
  }
}

/**
 * What became of a journaled create: the ID Docker wrote to the cidfile, or else what its daemon says of the name. A
 * name that isn't this run's is left unresolved, so its record stays for inspection and nothing is removed.
 */
function lookUpIntent(paths: RunPaths, intent: ContainerIntent, docker: DockerCommandRunner): IntentLookup {
  if (!containerNamePattern(paths.runId).test(intent.containerName)) {
    return { status: 'unknown', detail: `${intent.containerName} is not named for run ${paths.runId}` }
  }
  const fromFile = readCidFile(cidFileOf(paths, intent.containerName))
  if (fromFile !== null) {
    return { status: 'created', containerId: fromFile }
  }
  const problem = dockerDaemonProblem(intent.daemon, docker)
  if (problem !== null) {
    return { status: 'unknown', detail: problem }
  }
  const result = docker(['inspect', '--type', 'container', '-f', '{{.Id}}', '--', intent.containerName], intent.daemon)
  const id = result.stdout.trim()
  if (succeeded(result) && isValidContainerId(id)) {
    return { status: 'created', containerId: id }
  }
  if (result.error === null && reportsOnlyAbsence(result.stderr, intent.containerName)) {
    const changed = daemonChangedDuring(intent.daemon, docker)
    return changed === null ? { status: 'absent' } : { status: 'unknown', detail: changed }
  }
  return { status: 'unknown', detail: dockerFailureDetail(result) }
}

/** Turns each selected journaled create into a containers.json record, or drops it when nothing was created. */
function resolveIntents(
  paths: RunPaths,
  tracking: RunTracking,
  docker: DockerCommandRunner,
  select: (name: string) => boolean,
): string[] {
  const file = readIntentsFile(paths)
  if (file.status === 'invalid') {
    return [`${invalidMessage(file)}; keeping ${paths.runDir}`]
  }
  const errors: string[] = []
  for (const intent of file.status === 'ok' ? file.value : []) {
    if (!select(intent.name)) {
      continue
    }
    const found = lookUpIntent(paths, intent, docker)
    if (found.status === 'unknown') {
      errors.push(`${intent.name}: cannot tell whether ${intent.containerName} was created: ${found.detail}`)
      continue
    }
    if (found.status === 'created' && !readContainers(paths).some((c) => c.containerId === found.containerId)) {
      const { name, image, startedAt, daemon } = intent
      tracking.recordContainer({ name, containerId: found.containerId, image, startedAt, daemon })
    }
    tracking.dropIntent(intent.containerName)
  }
  return errors
}

export interface RemovedContainers {
  results: ContainerRemoveResult[]
  errors: string[]
}

export interface RemoveContainersOptions {
  /** Which recorded names to remove, such as `emulator:ledger`; every one when left out. */
  select?: (name: string) => boolean
  remove?: (containerId: string, daemon: DockerDaemon | undefined) => ContainerRemoveResult
  docker?: DockerCommandRunner
  log?: (line: string) => void
}

/**
 * Holding the run's lock: resolves interrupted creates, removes each selected recorded container on its own daemon,
 * and forgets from containers.json and run.json only those Docker confirms gone. Returns what failed.
 */
export function removeRunContainers(
  paths: RunPaths,
  tracking: RunTracking,
  { select = () => true, remove = removeContainer, docker = runDocker, log = console.log }: RemoveContainersOptions,
): RemovedContainers {
  // An interrupted create can't be recorded into a journal that doesn't parse, so nothing is touched until it is fixed.
  const before = readContainersFile(paths)
  if (before.status === 'invalid') {
    return { results: [], errors: [`${invalidMessage(before)}; keeping ${paths.runDir}`] }
  }
  const errors = resolveIntents(paths, tracking, docker, select)
  const containersFile = readContainersFile(paths)
  const stateResult = readRunState(paths)
  const state = stateResult.status === 'ok' ? stateResult.value : null
  const trezorAgentFile = trezorAgentRecordFile(paths)
  const trezorAgentResult = select('emulator:trezor')
    ? readJsonFile(TrezorAgentRecordSchema, trezorAgentFile)
    : ({ status: 'missing', file: trezorAgentFile } as const)
  if (trezorAgentResult.status === 'invalid') {
    errors.push(`emulator:trezor: ${invalidMessage(trezorAgentResult)}; keeping ${trezorAgentFile}`)
  }
  const tracked = trackContainers(
    containersFile.status === 'ok' ? containersFile.value : [],
    state?.emulators ?? [],
    trezorAgentResult.status === 'ok' ? trezorAgentResult.value : null,
  )
  const results: ContainerRemoveResult[] = []
  const removed = new Set<string>()
  for (const { name, containerId, daemon, conflict } of tracked.values()) {
    if (!select(name)) {
      continue
    }
    const result =
      conflict === null
        ? remove(containerId, daemon)
        : { containerId, removed: false, detail: `kept container ${containerId}: ${conflict}` }
    results.push(result)
    log(`${name}: ${result.detail}`)
    if (result.removed) {
      removed.add(containerId)
    } else {
      errors.push(`${name}: ${result.detail}`)
    }
  }
  if (removed.size > 0) {
    if (containersFile.status === 'ok') {
      tracking.forgetContainers(removed)
    }
    if (state?.emulators !== undefined) {
      tracking.writeRunState({ ...state, emulators: state.emulators.filter((e) => !removed.has(e.containerId)) })
    }
    if (trezorAgentResult.status === 'ok' && removed.has(trezorAgentResult.value.containerId)) {
      rmSync(trezorAgentFile, { force: true })
    }
  }
  return { results, errors }
}

/** The words `createTrackedContainer` puts in a Docker name: Speculos, the app-bitcoin builder, or Trezor. */
const CONTAINER_ROLES = ['ledger', 'elf', 'trezor'] as const

/** The exact Docker names this run creates, so run `a` never claims a container named for run `a-b`. */
function containerNamePattern(runId: string): RegExp {
  const escaped = runId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^bcc-verify-${escaped}-(?:${CONTAINER_ROLES.join('|')})-[0-9a-f]{8}$`)
}

export interface CreateContainerSpec {
  /** The record's name, such as `emulator:ledger`. */
  name: string
  /** The word for the Docker name. */
  role: (typeof CONTAINER_ROLES)[number]
  image: string
  daemon: DockerDaemon
  /** `docker create` options before the image, and the command after it. */
  options: string[]
  command: string[]
}

/**
 * Creates a container so that no interruption can leave it unrecorded: under the run's lock `refuse` may veto it and
 * the intent is journaled; then `docker create --cidfile` runs on the pinned daemon; then the ID is recorded in
 * containers.json. The container is created, not started.
 */
export async function createTrackedContainer(
  paths: RunPaths,
  spec: CreateContainerSpec,
  refuse: () => string | null = () => null,
  docker: DockerCommandRunner = runDocker,
): Promise<Result<string, string>> {
  const containerName = `bcc-verify-${paths.runId}-${spec.role}-${randomBytes(4).toString('hex')}`
  const cidFile = cidFileOf(paths, containerName)
  const intent: ContainerIntent = {
    name: spec.name,
    containerName,
    image: spec.image,
    startedAt: new Date().toISOString(),
    daemon: spec.daemon,
  }
  const refused = await withRunLock(paths, (tracking) => {
    const reason = refuse()
    if (reason === null) {
      tracking.addIntent(intent)
      mkdirSync(dirname(cidFile), { recursive: true })
    }
    return reason
  })
  if (refused !== null) {
    return Err(refused)
  }
  const problem = dockerDaemonProblem(spec.daemon, docker)
  const created =
    problem === null
      ? docker(
          ['create', '--cidfile', cidFile, '--name', containerName, ...spec.options, spec.image, ...spec.command],
          spec.daemon,
        )
      : null
  const createdOk = created !== null && succeeded(created)
  const echoed = createdOk ? created.stdout.trim() : ''
  const known = readCidFile(cidFile) ?? (isValidContainerId(echoed) ? echoed : null)
  // A create that ran and failed may still have made the container, so its daemon is asked by name first.
  const found: IntentLookup =
    known !== null
      ? { status: 'created', containerId: known }
      : created === null
        ? { status: 'absent' }
        : lookUpIntent(paths, intent, docker)
  const failure = problem ?? `docker create failed: ${created === null ? 'not run' : dockerFailureDetail(created)}`
  let recorded: Result<string, string>
  try {
    recorded = await withRunLock(paths, (tracking) => {
      if (found.status === 'unknown') {
        return Err(
          `${failure}; whether it made ${containerName} is unknown (${found.detail}), so its intent stays for cleanup`,
        )
      }
      if (found.status === 'absent') {
        tracking.dropIntent(containerName)
        return Err(failure)
      }
      const { name, image } = spec
      tracking.recordContainer({
        name,
        containerId: found.containerId,
        image,
        startedAt: intent.startedAt,
        daemon: spec.daemon,
      })
      tracking.dropIntent(containerName)
      return Ok(found.containerId)
    })
  } catch (error) {
    // Cleanup removed the run while Docker was creating: nothing records the container, so remove it here.
    const removal =
      found.status === 'created' ? `; ${removeContainer(found.containerId, spec.daemon, docker).detail}` : ''
    return Err(`${error instanceof Error ? error.message : String(error)}${removal}`)
  }
  if (recorded.isOk() && !createdOk) {
    const containerId = recorded.unwrap()
    return Err(
      `${failure}, after creating ${containerId}; ${await discardContainer(paths, containerId, spec.daemon, docker)}`,
    )
  }
  return recorded
}

/** Removes one container this run created and forgets it once Docker confirms it gone. Returns what happened. */
export async function discardContainer(
  paths: RunPaths,
  containerId: string,
  daemon: DockerDaemon,
  docker: DockerCommandRunner = runDocker,
): Promise<string> {
  const result = removeContainer(containerId, daemon, docker)
  if (result.removed) {
    await forgetContainer(paths, containerId).catch(() => undefined)
    return result.detail
  }
  return `${result.detail}; it stays recorded, so run ${HELPER} cleanup`
}

export interface CleanupDeps {
  stopProcess?: (recorded: RecordedProcess) => Promise<StopOutcome>
  readGroupSnapshot?: (leader: number) => ScopedProcessSnapshot
  removeContainer?: (containerId: string, daemon: DockerDaemon | undefined) => ContainerRemoveResult
  docker?: DockerCommandRunner
  evidenceRoot?: string
  log?: (line: string) => void
}

export interface CleanupSummary {
  ok: boolean
  errors: string[]
  stoppedProcesses: RecordedProcess[]
  removedContainers: ContainerRemoveResult[]
  keptLogsDir: string | null
  removedRunDir: boolean
}

/**
 * Holding the run's lock, stops every process group recorded for this run (including emulator bridges), removes
 * every recorded container on its own daemon, keeps logs under `verify-output/<run-id>/logs/`, and deletes the run's
 * scratch folder. An invalid run.json doesn't block that: containers.json and processes.json, written first, are the
 * journal. The folder stays, and the summary fails, while a container isn't confirmed removed, a journal is invalid,
 * or run.json is invalid with no processes.json to say which processes the run started.
 */
export async function cleanupRunResources(paths: RunPaths, deps: CleanupDeps = {}): Promise<CleanupSummary> {
  return withRunLock(paths, async (tracking) => cleanupLocked(paths, tracking, deps))
}

async function cleanupLocked(paths: RunPaths, tracking: RunTracking, deps: CleanupDeps): Promise<CleanupSummary> {
  const stop = deps.stopProcess ?? stopProcess
  const evidenceRoot = deps.evidenceRoot ?? EVIDENCE_ROOT
  const log = deps.log ?? console.log

  const busy = liveStartProblem(paths)
  if (busy !== null) {
    log(busy)
    return {
      ok: false,
      errors: [busy],
      stoppedProcesses: [],
      removedContainers: [],
      keptLogsDir: null,
      removedRunDir: false,
    }
  }
  const stateResult = readRunState(paths)
  const processesFile = readProcessesFile(paths)
  const errors: string[] = []
  if (stateResult.status === 'invalid') {
    log(`${invalidMessage(stateResult)}; cleaning up from containers.json and processes.json`)
    if (processesFile.status === 'missing') {
      errors.push(
        `${invalidMessage(stateResult)} and ${paths.processesFile} is missing, so nothing says which processes this run started; stop them by hand, then delete ${paths.runDir}`,
      )
    }
  }
  // An invalid containers.json is reported by the container removal below.
  if (processesFile.status === 'invalid') {
    errors.push(`${invalidMessage(processesFile)}; keeping ${paths.runDir}`)
  }
  const state = stateResult.status === 'ok' ? stateResult.value : null

  const processes: RecordedProcess[] = []
  const seenProcesses = new Set<string>()
  const addProcess = ({ name, pid, startedAt }: RecordedProcess): void => {
    const key = `${pid}:${startedAt}`
    if (!seenProcesses.has(key)) {
      seenProcesses.add(key)
      processes.push({ name, pid, startedAt })
    }
  }
  for (const recorded of processesFile.status === 'ok' ? processesFile.value : []) {
    addProcess(recorded)
  }
  // Also in processes.json, unless it is corrupt: then these are the processes cleanup can still find.
  if (state !== null) {
    addProcess(state.fakes)
    addProcess(state.sentinel)
  }
  for (const emulator of state?.emulators ?? []) {
    if (emulator.bridge !== undefined) {
      addProcess(emulator.bridge)
    }
  }
  const unresolvedTrezorRecord = readUnresolvedTrezorBridge(paths)
  const deferredTrezorBridges: RecordedProcess[] = []
  const genericProcesses: RecordedProcess[] = []
  for (const recorded of processes) {
    if (isDeferredTrezorBridge(recorded, unresolvedTrezorRecord)) {
      deferredTrezorBridges.push(recorded)
    } else {
      genericProcesses.push(recorded)
    }
  }
  const confirmedStopped: RecordedProcess[] = []
  const confirmedGoneBridges: RecordedProcess[] = []
  let ledgerBridgeUnresolved = false
  let trezorBridgeUnresolved = false
  for (const recorded of genericProcesses) {
    const outcome = await stop(recorded)
    if (outcome.state === 'unknown' || outcome.state === 'still-running') {
      errors.push(`${recorded.name} (PID ${recorded.pid}): ${outcome.detail}; keeping ${paths.runDir}`)
      if (recorded.name === 'ledger-bridge') {
        ledgerBridgeUnresolved = true
      }
      if (recorded.name === 'trezor-bridge') {
        trezorBridgeUnresolved = true
      }
    } else {
      confirmedStopped.push(recorded)
      if (recorded.name === 'ledger-bridge' || recorded.name === 'trezor-bridge') {
        confirmedGoneBridges.push(recorded)
      }
    }
  }
  if (
    unresolvedTrezorRecord.status !== 'missing' &&
    (processesFile.status === 'invalid' || stateResult.status === 'invalid')
  ) {
    trezorBridgeUnresolved = true
    const invalidSources: string[] = []
    if (processesFile.status === 'invalid') {
      invalidSources.push(paths.processesFile)
    }
    if (stateResult.status === 'invalid') {
      invalidSources.push(paths.stateFile)
    }
    errors.push(
      `trezor-bridge recovery deferred because ${invalidSources.join(' and ')} is unreadable; keeping ${unresolvedTrezorBridgeFile(paths)} and ${paths.runDir}`,
    )
  } else {
    const unresolvedBridge = await resolveUnresolvedTrezorBridge(paths, {
      stopProcess: stop,
      readGroupSnapshot: deps.readGroupSnapshot,
      beforeUnlink: () => {
        retireDeferredTrezorBridges(tracking, state, processesFile.status === 'ok', deferredTrezorBridges)
      },
    })
    if (!unresolvedBridge.ok) {
      trezorBridgeUnresolved = true
      errors.push(`${unresolvedBridge.error}; keeping ${paths.runDir}`)
    } else if (unresolvedBridge.stopped !== undefined) {
      confirmedStopped.push(unresolvedBridge.stopped)
    }
  }
  const removal = removeRunContainers(paths, tracking, {
    select: (name) =>
      (!ledgerBridgeUnresolved || name !== 'emulator:ledger') &&
      (!trezorBridgeUnresolved || name !== 'emulator:trezor'),
    remove: deps.removeContainer ?? removeContainer,
    docker: deps.docker ?? runDocker,
    log,
  })
  errors.push(...removal.errors)
  if (processesFile.status === 'ok' && confirmedGoneBridges.length > 0) {
    tracking.forgetEmulatorBridges(confirmedGoneBridges)
  }

  let keptLogsDir: string | null = null
  if (existsSync(paths.logsDir)) {
    keptLogsDir = join(evidenceRoot, paths.runId, 'logs')
    cpSync(paths.logsDir, keptLogsDir, { recursive: true })
    log(`Logs kept in ${keptLogsDir}`)
  }

  const summary = { stoppedProcesses: confirmedStopped, removedContainers: removal.results, keptLogsDir }
  if (errors.length > 0) {
    log(`Kept ${paths.runDir} because cleanup had errors`)
    return { ok: false, errors, ...summary, removedRunDir: false }
  }
  rmSync(paths.runDir, { recursive: true, force: true })
  log(`Removed ${paths.runDir}`)
  return { ok: true, errors: [], ...summary, removedRunDir: true }
}

/** True when the run's own Sentinel is alive and holds its port, so its URL reaches this run and no other. */
export function ownsSentinel(state: RunState): boolean {
  const { portOwned, processOurs } = ownsProcessOnPort(state.sentinel, state.sentinel.port)
  return processOurs && portOwned
}

/** True when Sentinel at `url` serves the built web app, not just its API. */
export async function servesWebApp(url: string): Promise<boolean> {
  return (await (await fetch(url)).text()).includes('<div id="root"')
}

export function isMacScreenLocked(): boolean {
  if (process.platform !== 'darwin') {
    return false
  }
  const jxa =
    'ObjC.import("CoreGraphics"); const d = $.CGSessionCopyCurrentDictionary(); d ? Boolean(ObjC.deepUnwrap(ObjC.castRefToObject(d)).CGSSessionScreenIsLocked) : false'
  const res = runCommandResult('osascript', ['-l', 'JavaScript', '-e', jxa], {
    env: ChildEnv.with(),
    timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
  })
  if (res.error === null && res.status === 0) {
    const out = res.stdout.trim()
    if (out === 'true') {
      return true
    }
    if (out === 'false') {
      return false
    }
  }
  const ioreg = runCommandResult('ioreg', ['-n', 'Root', '-d1'], {
    env: ChildEnv.with(),
    timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
  })
  return ioreg.error === null && ioreg.status === 0 && /"CGSSessionScreenIsLocked"\s*=\s*Yes\b/.test(ioreg.stdout)
}

export const HelperStatRecordSchema = z.object({
  command: z.string(),
  startupMs: z.number(),
  spawns: z.number(),
  elapsedMs: z.number(),
  time: z.string(),
})

export type HelperStatRecord = z.infer<typeof HelperStatRecordSchema>

export function beginHelperStats(command: string): (runId: string | undefined) => void {
  const startupMs = Math.round(process.uptime() * 1_000)
  const startSpawns = processSpawnCount()
  const t0 = Date.now()
  return (runId: string | undefined): void => {
    if (runId === undefined) {
      return
    }
    try {
      const paths = runPaths(runId)
      if (!existsSync(paths.runDir)) {
        return
      }
      mkdirSync(paths.logsDir, { recursive: true })
      const entry: HelperStatRecord = {
        command,
        startupMs,
        spawns: Math.max(0, processSpawnCount() - startSpawns),
        elapsedMs: Math.max(0, Date.now() - t0),
        time: new Date().toISOString(),
      }
      appendFileSync(join(paths.logsDir, 'helper-stats.jsonl'), `${JSON.stringify(entry)}\n`)
    } catch {
      void runId
    }
  }
}

export function trackHelperStats(command: string): (runId: string) => void {
  const finish = beginHelperStats(command)
  let trackedRunId: string | undefined
  let recorded = false
  process.once('exit', () => {
    if (recorded) {
      return
    }
    recorded = true
    finish(trackedRunId)
  })
  return (runId: string): void => {
    trackedRunId = runId
  }
}

export function fail(message: string): never {
  console.error(message)
  process.exit(1)
}
