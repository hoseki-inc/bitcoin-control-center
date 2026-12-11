import { createHash } from 'node:crypto'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { type Server as TcpServer, createServer as createTcpServer } from 'node:net'
import { loadavg, cpus as osCpus, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { type Browser, chromium } from 'playwright-core'
import ts from 'typescript'
import { z } from 'zod'
import { ensureTrezorEmu, ensureTrezorRuntimeImage, trezorDockerArch } from './emulators/trezor-image'
import { RecordSchema } from './evidence-record'
import { ensureHelperBundles, pruneStaleHelperBundles } from './helper-bundle'
import { type ProcessIdentity, tryAcquireLock } from './lock'
import {
  AUDIT_COMMAND_TIMEOUT_MS,
  ChildEnv,
  type ChildProcess,
  PROBE_COMMAND_TIMEOUT_MS,
  processSpawnCount,
  runAsync,
  runCommandResult,
  runToFileAsync,
  setActiveHelperBundle,
  spawnDetached,
  verifyAllowInject,
  verifyCliHelperEnv,
  verifyHelperEnv,
} from './process'
import {
  CHROME_EXECUTABLE,
  HELPER_BIN,
  type HelperCallOptions,
  runHelperAsync,
  runHelperChecked,
  runRecipeWithContext,
} from './round-drivers/context'
import {
  runAcknowledgedUncertainExercise,
  runAddLedgerRecipe,
  runDuplicateLaunchExercise,
  runHardwareTestPageRecipe,
  runInterruptLaunchExercise,
  runKilledBridgeExercise,
  runManualExercise,
  runPackagedSignLedgerRecipe,
  runQuarantineExercise,
  runStaleProcessExercise,
  runUnconfirmedStopExercise,
} from './round-drivers/recipes-ledger'
import {
  runAddTrezorRecipe,
  runHardwareTestPageTrezorRecipe,
  runMultisigVerifyTrezorRecipe,
  runPackagedSignTrezorRecipe,
} from './round-drivers/recipes-trezor'
import {
  LEDGER_MAPPED_RECIPES,
  PACKAGED_EMULATOR_RECIPES,
  TREZOR_MAPPED_RECIPES,
  getStandardDriver,
  launchSpecForMappedRecipe,
} from './round-drivers/registry'
import {
  EXTRA_RECIPES_WITHOUT_HEALTHY_DOCTOR,
  type GateName,
  type GateOutcome,
  type LeftoversAuditResult,
  type LiveSuiteOutcome,
  MANUAL_CLI_TRANSCRIPT_RECIPES,
  type PackageBuildOutcome,
  type PlannedRun,
  type RoundExecutionMeta,
  type RoundLane,
  type RoundParityReport,
  type RoundStampPair,
  type RoundVerdict,
  type RunLedgerEntry,
  type SlowTestRecord,
  type UnitPassOutcome,
  buildRoundPlan,
  evaluateRoundParity,
  loadMappedRecipeIds,
  readBaselineCounts,
  verifyManualCliTranscript,
} from './round-parity'
import { webBuildEnv } from './rules'
import {
  EVIDENCE_ROOT,
  HelperStatRecordSchema,
  LEDGER_MODELS,
  REPO_ROOT,
  type RecordedProcess,
  type RoundTreeStamp,
  type RunState,
  type StopGroupsResult,
  TREZOR_MODELS,
  buildStamp,
  buildStampAsync,
  captureDockerDaemon,
  cleanupRunResources,
  isMacScreenLocked,
  isOurProcess,
  processGroups,
  processIdentity,
  processStartTime,
  readJsonOrThrow,
  readProcessesFile,
  readRunState,
  roundLocksDir,
  roundTreeStamp,
  runDocker,
  runPaths,
  stopProcess,
  stopRecordedGroups,
  strictListeningPidsByPort,
  trezorEmuCacheDir,
  wait,
} from './run'
import { isCleanShutdownStepDetail } from './smoke-helpers'
import { prepareSentinelBuild, prepareWebBuild, sentinelEsbuildArgs } from './web-build-cache'

const VITE_BIN = join(REPO_ROOT, 'node_modules/.bin/vite')
const ESBUILD_BIN = join(REPO_ROOT, 'node_modules/.bin/esbuild')
const DEFAULT_APP_BUNDLE = join(REPO_ROOT, 'desktop/release/mac-arm64/Bitcoin Control Center.app')
const STRIKE_TEST_PATH = 'apps/api-sentinel/src/features/exchanges/strike.test.ts'
const PROD_SCOPE_PATHS = ['apps/', 'packages/', 'desktop/src', 'start9/', 'umbrel/'] as const
const PROD_SCOPE_TEST_EXCLUDES = [
  ':(exclude)*.test.ts',
  ':(exclude)*.test.tsx',
  ':(exclude)*.spec.ts',
  ':(exclude)*.spec.tsx',
] as const
export const PROD_SCOPE_PATHSPECS = [...PROD_SCOPE_PATHS, ...PROD_SCOPE_TEST_EXCLUDES] as const

const VitestAssertionSchema = z.object({
  title: z.string(),
  fullName: z.string().optional(),
  ancestorTitles: z.array(z.string()).optional(),
  status: z.string(),
  duration: z.number().nullable().optional(),
})

const VitestSuiteSchema = z.object({
  name: z.string(),
  assertionResults: z.array(VitestAssertionSchema),
})

const VitestReportSchema = z.object({
  numPassedTests: z.number(),
  numFailedTests: z.number(),
  numPendingTests: z.number(),
  testResults: z.array(VitestSuiteSchema),
})

const SmokeJsonSchema = z.object({
  status: z.string(),
  cleanedUp: z.boolean(),
  steps: z.array(z.object({ detail: z.string() })),
  torRetried: z.boolean().optional(),
  torDiagnostics: z.string().nullable().optional(),
})

export function applySmokeJsonToRetryState(
  smoke: z.infer<typeof SmokeJsonSchema>,
  retryState: RunRetryState,
  smokeJsonPath?: string,
): void {
  if (smoke.torRetried === true) {
    retryState.retried = true
    const pointer = smokeJsonPath ?? 'smoke.json'
    retryState.retryNote = `fresh Tor control (${smoke.status}; see ${pointer})`
  }
}

export function applySmokeJsonFileToRetryState(
  smokeJsonPath: string,
  retryState: RunRetryState,
): z.infer<typeof SmokeJsonSchema> | null {
  if (!existsSync(smokeJsonPath)) {
    return null
  }
  try {
    const parsed = parseUnknown(SmokeJsonSchema, JSON.parse(readFileSync(smokeJsonPath, 'utf8')))
    if (parsed.isErr()) {
      return null
    }
    const smoke = parsed.unwrap()
    applySmokeJsonToRetryState(smoke, retryState, smokeJsonPath)
    return smoke
  } catch {
    return null
  }
}

const RunLedgerEntrySchema = z.object({
  run: z.string(),
  recipe: z.string(),
  variant: z.string(),
  phase: z.enum(['touched', 'manual', 'failure', 'smoke', 'regression', 'shutdown']),
  lane: z.enum(['web', 'ledger', 'trezor', 'electron']),
  result: z.enum(['Verified', 'Failed']),
  reason: z.string(),
  durationMs: z.number(),
  budgetMs: z.number().optional(),
  headroomMs: z.number().optional(),
  headroomPct: z.number().optional(),
  doctorPassed: z.boolean(),
  evidenceExists: z.boolean(),
  cleanupClean: z.boolean(),
  logFileExists: z.boolean(),
  buildTreeMatch: z.boolean().optional(),
  smokeClean: z.boolean().optional(),
  releaseTraceOk: z.boolean().optional(),
  manualCliTranscriptOk: z.boolean().optional(),
  retried: z.boolean().optional(),
  retryNote: z.string().optional(),
  hostStall: z.boolean().optional(),
  spawns: z.number().optional(),
  loadAvg1m: z.number().optional(),
  logFile: z.string(),
  time: z.string(),
})

export class RoundUsageError extends Error {
  public constructor(message: string) {
    super(message)
    this.name = 'RoundUsageError'
  }
}

export interface LaneCapsInputs {
  cpus: number
  dockerCpus: number
}

export interface LaneCaps {
  web: number
  ledger: number
  trezor: number
  electron: number
}

export interface HostLaneCapsInfo {
  inputs: LaneCapsInputs & { dockerCpusSource: 'docker' | 'host-fallback' }
  defaults: LaneCaps
  resolved: LaneCaps
}

export const DEFAULT_DOCKER_EMULATOR_SLOTS = 3
export const DEFAULT_GLOBAL_JOURNEY_SLOTS = 6

export function dockerEmulatorSlotsFor(dockerCpus: number): number {
  return Math.min(DEFAULT_DOCKER_EMULATOR_SLOTS, Math.max(1, Math.floor(dockerCpus / 3)))
}

/** Caps total concurrent Phase 4 journeys across all four lanes so host load stays bounded. */
export function globalJourneySlotsFor(cpus: number): number {
  return Math.min(DEFAULT_GLOBAL_JOURNEY_SLOTS, Math.max(2, Math.floor(cpus / 2)))
}

export function laneCaps({ cpus, dockerCpus }: LaneCapsInputs): LaneCaps {
  const emulatorPerBrand = Math.min(2, Math.max(1, Math.floor(dockerCpus / 4)))
  return {
    web: Math.min(4, Math.max(2, Math.floor(cpus / 2) - 1)),
    ledger: emulatorPerBrand,
    trezor: emulatorPerBrand,
    electron: Math.min(2, Math.max(1, Math.floor(cpus / 4))),
  }
}

export interface DetectedHostLaneCaps {
  inputs: LaneCapsInputs & { dockerCpusSource: 'docker' | 'host-fallback' }
  defaults: LaneCaps
}

export function detectHostLaneCaps(): DetectedHostLaneCaps {
  const hostCpus = Math.max(1, osCpus().length)
  let dockerCpus = hostCpus
  let dockerCpusSource: 'docker' | 'host-fallback' = 'host-fallback'
  const res = runDocker(['info', '--format', '{{.NCPU}}'])
  if (res.status === 0 && res.error === null) {
    const parsed = Number(res.stdout.trim())
    if (Number.isInteger(parsed) && parsed >= 1) {
      dockerCpus = parsed
      dockerCpusSource = 'docker'
    }
  }
  const inputs = { cpus: hostCpus, dockerCpus, dockerCpusSource }
  return { inputs, defaults: laneCaps(inputs) }
}

export function resolveLaneConcurrency(
  detected: { inputs: LaneCapsInputs & { dockerCpusSource: 'docker' | 'host-fallback' }; defaults: LaneCaps },
  overrides: { web?: number; ledger?: number; trezor?: number; electron?: number } = {},
): HostLaneCapsInfo {
  return {
    inputs: detected.inputs,
    defaults: detected.defaults,
    resolved: {
      web: overrides.web ?? detected.defaults.web,
      ledger: overrides.ledger ?? detected.defaults.ledger,
      trezor: overrides.trezor ?? detected.defaults.trezor,
      electron: overrides.electron ?? detected.defaults.electron,
    },
  }
}

export interface SlotSemaphore {
  readonly limit: number
  acquire: (isAborted?: () => boolean) => Promise<(() => void) | null>
  cancelWaiters: () => void
  activeCount: () => number
}

export function createSlotSemaphore(limit: number): SlotSemaphore {
  const normalizedLimit = Math.max(1, Math.floor(limit))
  let active = 0
  const waiters: Array<(release: (() => void) | null) => void> = []

  const makeRelease = (): (() => void) => {
    let released = false
    return () => {
      if (released) {
        return
      }
      released = true
      active -= 1
      const next = waiters.shift()
      if (next !== undefined) {
        active += 1
        next(makeRelease())
      }
    }
  }

  return {
    limit: normalizedLimit,
    acquire: async (isAborted) => {
      if (isAborted?.() === true) {
        return null
      }
      if (active < normalizedLimit) {
        active += 1
        return makeRelease()
      }
      return new Promise<(() => void) | null>((grant) => {
        waiters.push(grant)
      })
    },
    cancelWaiters: () => {
      while (waiters.length > 0) {
        const next = waiters.shift()
        next?.(null)
      }
    },
    activeCount: () => active,
  }
}

export function usesDockerEmulator(item: Pick<PlannedRun, 'lane' | 'recipe'>): boolean {
  return item.lane === 'ledger' || item.lane === 'trezor' || PACKAGED_EMULATOR_RECIPES.has(item.recipe)
}

export interface LowHeadroomJourney {
  run: string
  recipe: string
  variant: string
  budgetMs: number
  elapsedMs: number
  headroomMs: number
  headroomPct: number
}

export function buildTrezorLaunchArgs(recipe: string, runId: string, appBundle?: string): string[] {
  const spec = launchSpecForMappedRecipe(recipe, appBundle)
  return ['launch', ...spec.flags, '--run', runId]
}

export const DEFAULT_TREZOR_CONCURRENCY = 2

export interface RoundOptions {
  prefix: string
  outDir: string
  webConcurrency: number
  ledgerConcurrency: number
  trezorConcurrency?: number
  electronConcurrency: number
  laneCapsInfo?: HostLaneCapsInfo
  compareBaselinePath?: string
  onlyRecipes?: readonly string[]
  skipGates?: boolean
  enforceNoProdDiff?: boolean
  allowPartial?: boolean
  injectFailRecipe?: string
  injectStampChange?: boolean
  injectLeakedProcess?: boolean
  injectWatchdogMs?: number
}

export interface PhaseTiming {
  phase: string
  durationMs: number
  startedAt: string
  finishedAt: string
}

export interface RoundSummaryOptions {
  webConcurrency: number
  ledgerConcurrency: number
  trezorConcurrency?: number
  electronConcurrency: number
  onlyRecipes?: readonly string[]
  skipGates: boolean
  enforceNoProdDiff: boolean
  allowPartial: boolean
  compareBaselinePath?: string
  hasInjectFlags: boolean
}

export interface StallInterval {
  startedAtMs: number
  endedAtMs: number
  durationMs: number
}

export interface StallProbe {
  start: () => void
  stop: () => void
  isStalled: () => boolean
  intervals: () => readonly StallInterval[]
  overlaps: (startMs: number, endMs: number) => boolean
  waitForAdmission: (maxHoldMs?: number) => Promise<number>
}

export interface StallProbeOptions {
  intervalMs?: number
  thresholdMs?: number
  now?: () => number
  spawnProbe?: () => Promise<void>
}

export function createStallProbe(options: StallProbeOptions = {}): StallProbe {
  const intervalMs = options.intervalMs ?? 1_000
  const thresholdMs = options.thresholdMs ?? 10_000
  const now = options.now ?? ((): number => Date.now())
  const spawnProbe =
    options.spawnProbe ??
    (async (): Promise<void> => {
      await runAsync('/usr/bin/true', [], { env: ChildEnv.with(), detached: false, timeoutMs: 30_000 })
    })

  const recorded: StallInterval[] = []
  let running = false
  let inFlight = false
  let tickTimer: NodeJS.Timeout | undefined
  let stallTimer: NodeJS.Timeout | undefined
  let activeStallStartMs: number | null = null
  const waiters = new Set<() => void>()

  const wakeWaiters = (): void => {
    for (const wake of [...waiters]) {
      waiters.delete(wake)
      wake()
    }
  }

  const closeActiveStall = (): void => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer)
      stallTimer = undefined
    }
    if (activeStallStartMs !== null) {
      const endedAtMs = now()
      recorded.push({
        startedAtMs: activeStallStartMs,
        endedAtMs,
        durationMs: Math.max(0, endedAtMs - activeStallStartMs),
      })
      activeStallStartMs = null
      wakeWaiters()
    }
  }

  const scheduleNext = (): void => {
    if (!running || tickTimer !== undefined) {
      return
    }
    tickTimer = setTimeout(() => {
      tickTimer = undefined
      void runTick()
    }, intervalMs)
  }

  const runTick = async (): Promise<void> => {
    if (!running || inFlight) {
      return
    }
    inFlight = true
    const probeStartMs = now()
    stallTimer = setTimeout(() => {
      stallTimer = undefined
      if (inFlight && activeStallStartMs === null) {
        activeStallStartMs = probeStartMs
      }
    }, thresholdMs)
    try {
      await spawnProbe()
    } catch {
      void probeStartMs
    } finally {
      inFlight = false
      closeActiveStall()
      scheduleNext()
    }
  }

  return {
    start: () => {
      if (running) {
        return
      }
      running = true
      void runTick()
    },
    stop: () => {
      running = false
      if (tickTimer !== undefined) {
        clearTimeout(tickTimer)
        tickTimer = undefined
      }
      closeActiveStall()
      wakeWaiters()
    },
    isStalled: () => activeStallStartMs !== null,
    intervals: () => [...recorded],
    overlaps: (startMs, endMs) => {
      if (activeStallStartMs !== null && activeStallStartMs <= endMs) {
        return true
      }
      return recorded.some((interval) => interval.startedAtMs <= endMs && interval.endedAtMs >= startMs)
    },
    waitForAdmission: async (maxHoldMs = 60_000): Promise<number> => {
      if (activeStallStartMs === null) {
        return 0
      }
      const holdStart = now()
      await new Promise<void>((done) => {
        const wake = (): void => {
          clearTimeout(timer)
          waiters.delete(wake)
          done()
        }
        const timer = setTimeout(wake, maxHoldMs)
        waiters.add(wake)
      })
      return Math.max(0, now() - holdStart)
    },
  }
}

export interface RoundSummary {
  prefix: string
  outDir: string
  ok: boolean
  fullRound: boolean
  verdict: RoundVerdict
  partialReasons: string[]
  options: RoundSummaryOptions
  wallTimeMs: number
  startedAt: string
  finishedAt: string
  phaseTimings: PhaseTiming[]
  gates: GateOutcome[]
  unitPasses: UnitPassOutcome[]
  live: LiveSuiteOutcome | null
  packageBuild: PackageBuildOutcome | null
  ledgerCount: number
  verifiedCount: number
  failedCount: number
  leftovers: LeftoversAuditResult
  stamps: RoundStampPair
  parityFailures: string[]
  pendingCoverage: string[]
  hostStalls?: StallInterval[]
  totalHelperSpawns?: number
  spawnsPerSecond?: number
  loadAvgAtJourneyStarts?: number[]
  lowHeadroomJourneys?: LowHeadroomJourney[]
  laneCaps?: HostLaneCapsInfo
}

function utcNow(): string {
  return new Date().toISOString()
}

interface ScopedProdDiffResult {
  files: string[]
  error: string | null
}

export function readScopedProdDiff(root = REPO_ROOT): ScopedProdDiffResult {
  const tracked = runCommandResult('git', ['diff', '--name-only', 'origin/main', '--', ...PROD_SCOPE_PATHSPECS], {
    cwd: root,
    env: ChildEnv.with(),
    timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
  })
  if (tracked.error !== null || tracked.status !== 0) {
    return {
      files: [],
      error: `git diff origin/main failed (status=${String(tracked.status)}): ${tracked.error ?? tracked.stderr.trim()}`,
    }
  }
  const untracked = runCommandResult(
    'git',
    ['ls-files', '--others', '--exclude-standard', '--', ...PROD_SCOPE_PATHSPECS],
    {
      cwd: root,
      env: ChildEnv.with(),
      timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
    },
  )
  if (untracked.error !== null || untracked.status !== 0) {
    return {
      files: [],
      error: `git ls-files failed (status=${String(untracked.status)}): ${untracked.error ?? untracked.stderr.trim()}`,
    }
  }
  const combined = new Set<string>()
  for (const out of [tracked.stdout, untracked.stdout]) {
    for (const line of out.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length > 0) {
        combined.add(trimmed)
      }
    }
  }
  return { files: [...combined].sort((a, b) => a.localeCompare(b)), error: null }
}

interface ContainerListResult {
  containers: string[]
  error: string | null
  exitCode: number | null
}

function listBccVerifyContainers(
  filterPrefix = 'bcc-verify',
  dockerEnvOverride: Readonly<Record<string, string>> = {},
): ContainerListResult {
  const result = runCommandResult(
    'docker',
    ['ps', '-a', '--filter', `name=${filterPrefix}`, '--format', '{{.Names}}'],
    { cwd: REPO_ROOT, env: verifyHelperEnv(dockerEnvOverride), timeoutMs: AUDIT_COMMAND_TIMEOUT_MS },
  )
  if (result.error !== null || result.status !== 0) {
    return {
      containers: [],
      error: `docker ps failed (status=${String(result.status)}): ${result.error ?? result.stderr.trim()}`,
      exitCode: result.status,
    }
  }
  const containers = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return { containers, error: null, exitCode: result.status }
}

function evalNumericExpression(node: ts.Expression): number | null {
  if (ts.isNumericLiteral(node)) {
    return Number(node.text.replace(/_/g, ''))
  }
  if (ts.isParenthesizedExpression(node)) {
    return evalNumericExpression(node.expression)
  }
  if (ts.isBinaryExpression(node)) {
    const left = evalNumericExpression(node.left)
    const right = evalNumericExpression(node.right)
    if (left === null || right === null) {
      return null
    }
    if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
      return left * right
    }
    if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return left + right
    }
    if (node.operatorToken.kind === ts.SyntaxKind.MinusToken) {
      return left - right
    }
  }
  return null
}

function readStringLiteral(node: ts.Expression | undefined): string | null {
  if (node === undefined) {
    return null
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  return null
}

function readTimeoutOption(node: ts.Expression | undefined): number | null {
  if (node === undefined) {
    return null
  }
  const direct = evalNumericExpression(node)
  if (direct !== null) {
    return direct
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
        if (name === 'timeout') {
          return evalNumericExpression(prop.initializer)
        }
      }
    }
  }
  return null
}

function rootCalleeIdentifier(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) {
    return expr.text
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return rootCalleeIdentifier(expr.expression)
  }
  if (ts.isCallExpression(expr)) {
    return rootCalleeIdentifier(expr.expression)
  }
  return null
}

export interface ExtractedTestTimeouts {
  byFullName: Map<string, number>
  byLeafTitle: Map<string, number>
}

export function extractTestTimeouts(filePath: string): ExtractedTestTimeouts {
  const byFullName = new Map<string, number>()
  const byLeafTitle = new Map<string, number>()
  if (!existsSync(filePath)) {
    return { byFullName, byLeafTitle }
  }
  const sourceText = readFileSync(filePath, 'utf8')
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true)
  const suiteStack: string[] = []
  const timeoutStack: number[] = [5_000]

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const root = rootCalleeIdentifier(node.expression)
      if (root === 'describe') {
        const name = readStringLiteral(node.arguments[0])
        const suiteTimeout =
          readTimeoutOption(node.arguments[1]) ??
          readTimeoutOption(node.arguments[2]) ??
          timeoutStack[timeoutStack.length - 1] ??
          5_000
        if (name !== null) {
          suiteStack.push(name)
          timeoutStack.push(suiteTimeout)
          for (const arg of node.arguments) {
            visit(arg)
          }
          timeoutStack.pop()
          suiteStack.pop()
          return
        }
      } else if (root === 'it' || root === 'test') {
        const title = readStringLiteral(node.arguments[0])
        if (title !== null) {
          const explicit =
            readTimeoutOption(node.arguments[1]) ??
            readTimeoutOption(node.arguments[2]) ??
            readTimeoutOption(node.arguments[3])
          const effective = explicit ?? timeoutStack[timeoutStack.length - 1] ?? 5_000
          const fullName = [...suiteStack, title].join(' ').trim()
          byFullName.set(fullName, effective)
          if (!byLeafTitle.has(title)) {
            byLeafTitle.set(title, effective)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return { byFullName, byLeafTitle }
}

interface ParsedVitestReport {
  passed: number
  failed: number
  skipped: number
  slowest: SlowTestRecord[]
  overThirdTimeout: SlowTestRecord[]
}

export function parseVitestReport(jsonFile: string): ParsedVitestReport {
  if (!existsSync(jsonFile)) {
    return { passed: 0, failed: 1, skipped: 0, slowest: [], overThirdTimeout: [] }
  }
  const parsed = parseUnknown(VitestReportSchema, JSON.parse(readFileSync(jsonFile, 'utf8')))
  if (parsed.isErr()) {
    return { passed: 0, failed: 1, skipped: 0, slowest: [], overThirdTimeout: [] }
  }
  const report = parsed.unwrap()
  const records: SlowTestRecord[] = []
  const timeoutCache = new Map<string, ExtractedTestTimeouts>()
  for (const suite of report.testResults) {
    let extracted = timeoutCache.get(suite.name)
    if (extracted === undefined) {
      extracted = extractTestTimeouts(suite.name)
      timeoutCache.set(suite.name, extracted)
    }
    for (const assertion of suite.assertionResults) {
      if (assertion.status === 'passed') {
        const joined = [...(assertion.ancestorTitles ?? []), assertion.title].join(' ').trim()
        const fullKey = (assertion.fullName ?? '').trim()
        const timeoutMs =
          extracted.byFullName.get(joined) ??
          (fullKey === '' ? undefined : extracted.byFullName.get(fullKey)) ??
          extracted.byLeafTitle.get(assertion.title) ??
          5_000
        records.push({
          title: joined || assertion.title,
          durationMs: Math.round(assertion.duration ?? 0),
          timeoutMs,
        })
      }
    }
  }
  records.sort((a, b) => b.durationMs - a.durationMs)
  return {
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    skipped: report.numPendingTests,
    slowest: records.slice(0, 3),
    overThirdTimeout: records.filter((item) => item.durationMs > item.timeoutMs / 3),
  }
}

export interface RunRetryState {
  retried: boolean
  retryNote?: string
}

interface AbortState {
  aborted: boolean
}

interface SignalShutdownState {
  promise: Promise<never> | null
}

interface ChildTracker {
  track: (child: ChildProcess, name: string) => void
  onBrowser: (browser: Browser, handle?: CloseableBrowser) => void
  onBrowserClosed: (browser: Browser) => void
}

export const PACKAGING_DEP_PREFIXES = ['desktop', 'start9', 'start9/runtime'] as const
export type PackagingDepPrefix = (typeof PACKAGING_DEP_PREFIXES)[number]
export const PACKAGING_LOCK_STAMP_NAME = '.bcc-lock-sha256'

export interface PackagingDepCommandResult {
  code: number | null
  timedOut: boolean
}

export interface EnsurePackagingDepsOptions {
  repoRoot?: string
  outDir: string
  prefixes?: readonly string[]
  tracker?: ChildTracker
  isAborted?: () => boolean
  runInstall?: (prefix: string, logFile: string) => Promise<PackagingDepCommandResult>
}

export interface EnsurePackagingDepsOutcome {
  installed: string[]
  reused: string[]
  logFile: string
}

function sha256FileHex(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export async function ensurePackagingDependencies(
  options: EnsurePackagingDepsOptions,
): Promise<EnsurePackagingDepsOutcome> {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const prefixes = options.prefixes ?? PACKAGING_DEP_PREFIXES
  const logFile = join(options.outDir, 'packaging-deps.log')
  const installed: string[] = []
  const reused: string[] = []
  mkdirSync(options.outDir, { recursive: true })
  writeFileSync(logFile, `${utcNow()} ensurePackagingDependencies (${prefixes.join(', ')})\n`)

  for (const prefix of prefixes) {
    if (options.isAborted?.() === true) {
      appendFileSync(logFile, `${utcNow()} aborted before ${prefix}\n`)
      break
    }
    const prefixDir = join(repoRoot, prefix)
    const lockFile = join(prefixDir, 'package-lock.json')
    if (!existsSync(lockFile)) {
      const msg = `Packaging dependency install failed for ${prefix}: missing ${lockFile}`
      appendFileSync(logFile, `${utcNow()} ${msg}\n`)
      throw new Error(msg)
    }
    const lockHash = sha256FileHex(lockFile)
    const nodeModulesDir = join(prefixDir, 'node_modules')
    const stampFile = join(nodeModulesDir, PACKAGING_LOCK_STAMP_NAME)
    const canReuse =
      existsSync(nodeModulesDir) &&
      statSync(nodeModulesDir).isDirectory() &&
      existsSync(stampFile) &&
      readFileSync(stampFile, 'utf8').trim() === lockHash

    if (canReuse) {
      reused.push(prefix)
      appendFileSync(logFile, `${utcNow()} Reusing ${prefix}/node_modules (matches package-lock.json)\n`)
      continue
    }

    appendFileSync(logFile, `${utcNow()} npm ci --prefix ${prefix} --ignore-scripts\n`)
    const res =
      options.runInstall !== undefined
        ? await options.runInstall(prefix, logFile)
        : await runToFileAsync('npm', ['ci', '--prefix', prefix, '--ignore-scripts'], {
            cwd: repoRoot,
            env: verifyHelperEnv({ NO_COLOR: '1', CI: '1' }),
            logFile,
            timeoutMs: 300_000,
            onSpawn: (child) => {
              options.tracker?.track(child, `packaging-deps-${prefix.replace(/\//g, '-')}`)
            },
          })
    appendFileSync(logFile, `${utcNow()} ${prefix} exit ${String(res.code)} timedOut=${String(res.timedOut)}\n`)
    if (res.timedOut || res.code !== 0) {
      const detail = res.timedOut ? 'timed out' : `exit ${String(res.code)}`
      throw new Error(`Packaging dependency install failed for ${prefix} (${detail}; see ${logFile})`)
    }
    if (!existsSync(nodeModulesDir) || !statSync(nodeModulesDir).isDirectory()) {
      throw new Error(`Packaging dependency install failed for ${prefix}: ${nodeModulesDir} missing after npm ci`)
    }
    writeFileSync(stampFile, lockHash)
    installed.push(prefix)
  }

  return { installed, reused, logFile }
}

export interface Phase1aGatesCallbacks {
  ensureDeps: () => Promise<void>
  isAborted?: () => boolean
  runFormat: () => Promise<GateOutcome>
  runOxlint: () => Promise<GateOutcome>
  runLint: () => Promise<GateOutcome>
  runCheck: () => Promise<GateOutcome>
  runRoutes: () => Promise<GateOutcome>
  warmWebCache: () => Promise<void>
  prepareHelpers: () => Promise<void>
}

export async function runPhase1aGates(
  callbacks: Phase1aGatesCallbacks,
): Promise<[GateOutcome, GateOutcome, GateOutcome, GateOutcome, GateOutcome] | null> {
  await callbacks.ensureDeps()
  if (callbacks.isAborted?.() === true) {
    return null
  }
  const [format, oxlint, lint, check, routes] = await Promise.all([
    callbacks.runFormat(),
    callbacks.runOxlint(),
    callbacks.runLint(),
    callbacks.runCheck(),
    callbacks.runRoutes(),
    callbacks.warmWebCache(),
    callbacks.prepareHelpers(),
  ])
  return [format, oxlint, lint, check, routes]
}

async function runGate(
  name: GateName,
  command: string,
  args: readonly string[],
  outDir: string,
  tracker: ChildTracker,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<GateOutcome> {
  const logFile = join(outDir, `${name}.log`)
  const startedAt = utcNow()
  const t0 = Date.now()
  writeFileSync(logFile, `${startedAt} ${command} ${args.join(' ')}\n`)
  const res = await runToFileAsync(command, [...args], {
    cwd: REPO_ROOT,
    env: verifyHelperEnv({ NO_COLOR: '1', CI: '1', ...extraEnv }),
    logFile,
    timeoutMs: 900_000,
    onSpawn: (child) => {
      tracker.track(child, `gate-${name}`)
    },
  })
  const finishedAt = utcNow()
  appendFileSync(logFile, `\n${finishedAt} exit ${String(res.code)}\n`)
  let exitCode = res.timedOut ? 124 : res.code
  let knownFlakeNote: string | undefined

  if (name === 'test' && exitCode !== 0) {
    const content = readFileSync(logFile, 'utf8')
    const failLines = content.split('\n').filter((line) => /(?:^|:\s+)FAIL\s+/.test(line))
    const onlyStrikeFailed = failLines.length > 0 && failLines.every((line) => line.includes('strike.test.ts'))
    if (onlyStrikeFailed) {
      const soloLog = join(outDir, 'strike-recheck.log')
      writeFileSync(
        soloLog,
        `${utcNow()} corepack pnpm exec vitest run --root apps/api-sentinel src/features/exchanges/strike.test.ts\n`,
      )
      const solo = await runToFileAsync(
        'corepack',
        ['pnpm', 'exec', 'vitest', 'run', '--root', 'apps/api-sentinel', 'src/features/exchanges/strike.test.ts'],
        {
          cwd: REPO_ROOT,
          env: verifyHelperEnv({ NO_COLOR: '1', CI: '1' }),
          logFile: soloLog,
          timeoutMs: 120_000,
          onSpawn: (child) => {
            tracker.track(child, 'gate-strike-recheck')
          },
        },
      )
      appendFileSync(soloLog, `\n${utcNow()} exit ${String(solo.code)}\n`)
      if (solo.code === 0) {
        const rerunLog = join(outDir, 'test-recheck.log')
        writeFileSync(rerunLog, `${utcNow()} corepack pnpm test\n`)
        const rerun = await runToFileAsync('corepack', ['pnpm', 'test'], {
          cwd: REPO_ROOT,
          env: verifyHelperEnv({ NO_COLOR: '1', CI: '1', TURBO_FORCE: 'true', TURBO_CONCURRENCY: '1' }),
          logFile: rerunLog,
          timeoutMs: 900_000,
          onSpawn: (child) => {
            tracker.track(child, 'gate-test-recheck')
          },
        })
        appendFileSync(rerunLog, `\n${utcNow()} exit ${String(rerun.code)}\n`)
        if (rerun.code === 0) {
          exitCode = 0
          knownFlakeNote = `Pre-existing unrelated flake in ${STRIKE_TEST_PATH} passed solo (${soloLog}) and full suite recheck passed (${rerunLog})`
        }
      }
    }
  }

  const outcome: GateOutcome = {
    name,
    command: `${command} ${args.join(' ')}`,
    exitCode,
    durationMs: Date.now() - t0,
    logFile,
    startedAt,
    finishedAt,
  }
  if (knownFlakeNote !== undefined) {
    outcome.knownFlakeNote = knownFlakeNote
  }
  return outcome
}

async function runDesktopPackageBuild(outDir: string, tracker: ChildTracker): Promise<PackageBuildOutcome> {
  const logFile = join(outDir, 'package.log')
  const t0 = Date.now()
  writeFileSync(logFile, `${utcNow()} ./desktop/build.sh --mac-dir\n`)
  const res = await runToFileAsync('/bin/bash', [join(REPO_ROOT, 'desktop/build.sh'), '--mac-dir'], {
    cwd: REPO_ROOT,
    env: ChildEnv.with({ NO_COLOR: '1', CI: '1' }),
    logFile,
    timeoutMs: 600_000,
    onSpawn: (child) => {
      tracker.track(child, 'desktop-package-build')
    },
  })
  appendFileSync(logFile, `\n${utcNow()} exit ${String(res.code)}\n`)
  return {
    exitCode: res.timedOut ? 124 : res.code,
    durationMs: Date.now() - t0,
    appBundle: DEFAULT_APP_BUNDLE,
    logFile,
  }
}

async function warmWebBuildCache(
  outDir: string,
  build: ReturnType<typeof buildStamp>,
  tracker: ChildTracker,
): Promise<void> {
  const warmDir = mkdtempSync(join(tmpdir(), 'bcc-verify-warm-'))
  const tasks: Array<Promise<void>> = [false, true].map(async (desktop) => {
    const logFile = join(outDir, `warm-${desktop ? 'desktop' : 'web'}.log`)
    writeFileSync(logFile, `${utcNow()} warm ${desktop ? 'desktop' : 'web'} build\n`)
    await prepareWebBuild({
      build,
      desktop,
      outDir: join(warmDir, desktop ? 'desktop' : 'web'),
      verifyStamp: async () => buildStampAsync(),
      buildInto: async (stagingDir) => {
        const res = await runToFileAsync(
          VITE_BIN,
          ['build', '--mode', 'production.sentinel', '--outDir', stagingDir, '--emptyOutDir'],
          {
            cwd: join(REPO_ROOT, 'apps/control-center'),
            env: webBuildEnv(desktop),
            logFile,
            timeoutMs: 300_000,
            onSpawn: (child) => {
              tracker.track(child, desktop ? 'warm-desktop' : 'warm-web')
            },
          },
        )
        if (res.timedOut || res.code !== 0) {
          throw new Error(`warm ${desktop ? 'desktop' : 'web'} build failed (code=${String(res.code)})`)
        }
      },
    })
  })
  if (existsSync(ESBUILD_BIN)) {
    tasks.push(
      (async (): Promise<void> => {
        const logFile = join(outDir, 'warm-sentinel.log')
        writeFileSync(logFile, `${utcNow()} warm sentinel build\n`)
        await prepareSentinelBuild({
          build,
          outDir: join(warmDir, 'sentinel'),
          verifyStamp: async () => buildStampAsync(),
          buildInto: async (stagingDir) => {
            const res = await runToFileAsync(ESBUILD_BIN, sentinelEsbuildArgs(join(stagingDir, 'cli.js')), {
              cwd: join(REPO_ROOT, 'apps/api-sentinel'),
              env: ChildEnv.with(),
              logFile,
              timeoutMs: 180_000,
              onSpawn: (child) => {
                tracker.track(child, 'warm-sentinel')
              },
            })
            if (res.timedOut || res.code !== 0) {
              throw new Error(`warm sentinel build failed (code=${String(res.code)})`)
            }
            cpSync(join(REPO_ROOT, 'apps/api-sentinel/drizzle'), join(stagingDir, 'drizzle'), {
              recursive: true,
            })
          },
        })
      })(),
    )
  }
  try {
    await Promise.all(tasks)
  } finally {
    rmSync(warmDir, { recursive: true, force: true })
  }
}

async function runUnitPass(pass: 1 | 2 | 3, outDir: string, tracker: ChildTracker): Promise<UnitPassOutcome> {
  const loaded = pass === 2
  const logFile = join(outDir, `unit${pass}.log`)
  const jsonFile = join(outDir, `unit${pass}.json`)
  const loadRecorded: RecordedProcess[] = []
  const t0 = Date.now()
  let observedLoadWorkers = 0
  let remainingYesCount = 0
  let exitCode: number | null = null
  try {
    if (loaded) {
      for (let i = 0; i < 8; i += 1) {
        const child = spawnDetached('yes', [], { env: ChildEnv.with(), stdio: 'ignore' })
        tracker.track(child, `load-yes-${i + 1}`)
        if (child.pid !== undefined) {
          const startedAt = processStartTime(child.pid)
          if (startedAt !== null) {
            loadRecorded.push({ name: `load-yes-${i + 1}`, pid: child.pid, startedAt })
          }
        }
      }
    }
    writeFileSync(logFile, `${utcNow()} corepack pnpm exec vitest run --root tools/verify\n`)
    const res = await runToFileAsync(
      'corepack',
      [
        'pnpm',
        'exec',
        'vitest',
        'run',
        '--root',
        'tools/verify',
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${jsonFile}`,
      ],
      {
        cwd: REPO_ROOT,
        env: verifyHelperEnv({ NO_COLOR: '1', CI: '1' }),
        logFile,
        timeoutMs: 300_000,
        onSpawn: (child) => {
          tracker.track(child, `unit${pass}`)
        },
      },
    )
    exitCode = res.timedOut ? 124 : res.code
    appendFileSync(logFile, `\n${utcNow()} exit ${String(exitCode)}\n`)
  } finally {
    if (loadRecorded.length > 0) {
      observedLoadWorkers = loadRecorded.filter((proc) => isOurProcess(proc)).length
      const stopped = await stopRecordedGroups(loadRecorded, stopProcess, { confirmMs: 1_000 })
      remainingYesCount = stopped.unresolved.length + loadRecorded.filter((proc) => isOurProcess(proc)).length
      const pids = loadRecorded.map((proc) => proc.pid)
      writeFileSync(
        join(outDir, 'load.log'),
        `${utcNow()} load PIDs [${pids.join(', ')}]\nobserved alive before teardown: ${observedLoadWorkers}\nremaining yes count: ${remainingYesCount}\n`,
      )
    }
  }
  const parsed = parseVitestReport(jsonFile)
  return {
    pass,
    loaded,
    exitCode,
    durationMs: Date.now() - t0,
    passed: parsed.passed,
    failed: parsed.failed,
    skipped: parsed.skipped,
    loadWorkers: observedLoadWorkers,
    remainingYesCount,
    slowest: parsed.slowest,
    overThirdTimeout: parsed.overThirdTimeout,
    logFile,
    jsonFile,
  }
}

export interface ProcessTreeRow {
  pid: number
  ppid: number
  pgid: number
}

export type ProcessTreeSnapshot = { ok: true; rows: ProcessTreeRow[] } | { ok: false; detail: string }

export interface LiveRunEntry {
  parentTmp: string
  runId: string
}

export interface LiveTeardownResult {
  preservedTmpRoot: string | null
  cleanupSucceeded: boolean
  cleanupErrors: string[]
  auditErrors: string[]
  afterLiveContainers: string[]
  afterLiveAuditError: string | null
}

export interface LiveStageState {
  started: boolean
  startedAtMs: number
  logFile: string
  jsonFile: string
  child: ChildProcess | null
  recorded: RecordedProcess | null
  tmpRoot: string | null
  baselineListingOk: boolean
  baselineContainers: ReadonlySet<string>
  baselineAuditError: string | null
  teardownPromise: Promise<LiveTeardownResult> | null
  teardownResult: LiveTeardownResult | null
}

export interface LiveStageTeardownOutcome {
  reason: 'success' | 'failure' | 'timeout' | 'interrupt'
}

export interface LiveStageCommandOutcome {
  status: number | null
  error: string | null
  detail: string
}

export interface LiveStageTeardownDeps {
  readProcessTree?: () => ProcessTreeSnapshot
  getStartTime?: (pid: number) => string | null
  identify?: (pid: number) => ProcessIdentity
  signalGroup?: (leaderPid: number, signal: NodeJS.Signals) => void
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void
  stopGroups?: (records: readonly RecordedProcess[]) => Promise<StopGroupsResult>
  runCleanup?: (runId: string, parentTmp: string) => LiveStageCommandOutcome
  listContainers?: (prefix: string) => ContainerListResult
  removeContainer?: (name: string) => LiveStageCommandOutcome
  wait?: (ms: number) => Promise<void>
  graceMs?: number
}

interface CapturedDescendants {
  detachedGroups: RecordedProcess[]
  orphanPids: RecordedProcess[]
  error: string | null
}

interface LiveSweepResult {
  cleanupErrors: string[]
  auditErrors: string[]
}

interface LiveTimeoutState {
  timedOut: boolean
}

export function createLiveStageState(): LiveStageState {
  return {
    started: false,
    startedAtMs: 0,
    logFile: '',
    jsonFile: '',
    child: null,
    recorded: null,
    tmpRoot: null,
    baselineListingOk: true,
    baselineContainers: new Set<string>(),
    baselineAuditError: null,
    teardownPromise: null,
    teardownResult: null,
  }
}

function readProcessTreeSnapshot(): ProcessTreeSnapshot {
  const psRes = runCommandResult('ps', ['-axo', 'pid=,ppid=,pgid='], {
    env: ChildEnv.with(),
    timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
  })
  if (psRes.error !== null || psRes.status !== 0) {
    return { ok: false, detail: `ps failed (status=${String(psRes.status)}): ${psRes.error ?? psRes.stderr.trim()}` }
  }
  const rows: ProcessTreeRow[] = []
  for (const line of psRes.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]) })
    }
  }
  return { ok: true, rows }
}

function isRecordedRunning(recorded: RecordedProcess, identify: (pid: number) => ProcessIdentity): boolean {
  const id = identify(recorded.pid)
  return id.state === 'running' && id.startedAt === recorded.startedAt
}

function captureOwnedDescendants(
  leader: RecordedProcess,
  readTree: () => ProcessTreeSnapshot,
  getStartTime: (pid: number) => string | null,
): CapturedDescendants {
  const tree = readTree()
  if (!tree.ok) {
    return { detachedGroups: [], orphanPids: [], error: tree.detail }
  }
  const ownedPids = new Set<number>([leader.pid])
  let changed = true
  while (changed) {
    changed = false
    for (const row of tree.rows) {
      if (row.pid === process.pid || ownedPids.has(row.pid)) {
        continue
      }
      if (ownedPids.has(row.ppid) || row.pgid === leader.pid) {
        ownedPids.add(row.pid)
        changed = true
      }
    }
  }
  const detachedLeaderPids = new Set<number>()
  const detachedGroups: RecordedProcess[] = []
  for (const row of tree.rows) {
    if (row.pid === leader.pid || !ownedPids.has(row.pid)) {
      continue
    }
    if (row.pid === row.pgid) {
      detachedLeaderPids.add(row.pid)
      const startedAt = getStartTime(row.pid)
      if (startedAt !== null) {
        detachedGroups.push({ name: `live-descendant-${row.pid}`, pid: row.pid, startedAt })
      }
    }
  }
  const orphanPids: RecordedProcess[] = []
  for (const row of tree.rows) {
    if (row.pid === leader.pid || !ownedPids.has(row.pid)) {
      continue
    }
    if (row.pgid !== leader.pid && !detachedLeaderPids.has(row.pgid)) {
      const startedAt = getStartTime(row.pid)
      if (startedAt !== null) {
        orphanPids.push({ name: `live-orphan-${row.pid}`, pid: row.pid, startedAt })
      }
    }
  }
  return { detachedGroups, orphanPids, error: null }
}

function collectRunsUnderParentTmp(parentTmp: string, out: LiveRunEntry[]): void {
  const verifyBase = join(parentTmp, 'bcc-verify')
  if (!existsSync(verifyBase)) {
    return
  }
  let repoHashes: string[] = []
  try {
    repoHashes = readdirSync(verifyBase)
  } catch {
    return
  }
  for (const hashDir of repoHashes) {
    const hashPath = join(verifyBase, hashDir)
    let runIds: string[] = []
    try {
      runIds = readdirSync(hashPath)
    } catch {
      continue
    }
    for (const runId of runIds) {
      out.push({ parentTmp, runId })
    }
  }
}

function discoverLiveTmpRuns(tmpRoot: string): LiveRunEntry[] {
  if (!existsSync(tmpRoot)) {
    return []
  }
  const discovered: LiveRunEntry[] = []
  collectRunsUnderParentTmp(tmpRoot, discovered)
  let topEntries: string[] = []
  try {
    topEntries = readdirSync(tmpRoot)
  } catch {
    return discovered
  }
  for (const tempSub of topEntries) {
    if (tempSub === 'bcc-verify') {
      continue
    }
    collectRunsUnderParentTmp(join(tmpRoot, tempSub), discovered)
  }
  return discovered
}

function defaultRunLiveCleanup(runId: string, parentTmp: string): LiveStageCommandOutcome {
  const res = runCommandResult(HELPER_BIN, ['cleanup', '--run', runId], {
    cwd: REPO_ROOT,
    env: verifyCliHelperEnv({ TMPDIR: parentTmp }),
    timeoutMs: 120_000,
  })
  return {
    status: res.status,
    error: res.error,
    detail: res.error ?? (res.stderr.trim() || res.stdout.trim() || `exit ${String(res.status)}`),
  }
}

function defaultRemoveContainer(name: string): LiveStageCommandOutcome {
  const res = runDocker(['rm', '-f', name])
  return {
    status: res.status,
    error: res.error,
    detail: res.error ?? (res.stderr.trim() || res.stdout.trim() || `exit ${String(res.status)}`),
  }
}

function sweepLiveTmpRoot(
  tmpRoot: string,
  liveStage: LiveStageState,
  runCleanup: (runId: string, parentTmp: string) => LiveStageCommandOutcome,
  listContainers: (prefix: string) => ContainerListResult,
  removeContainer: (name: string) => LiveStageCommandOutcome,
): LiveSweepResult {
  const cleanupErrors: string[] = []
  const auditErrors: string[] = []
  const discovered = discoverLiveTmpRuns(tmpRoot)
  const discoveredRunIds = new Set<string>()
  for (const entry of discovered) {
    discoveredRunIds.add(entry.runId)
    const res = runCleanup(entry.runId, entry.parentTmp)
    if (res.error !== null || res.status !== 0) {
      cleanupErrors.push(`cleanup --run ${entry.runId} failed: ${res.detail}`)
    }
  }
  if (!liveStage.baselineListingOk) {
    auditErrors.push(liveStage.baselineAuditError ?? 'Baseline Docker listing failed before Stage 3')
    return { cleanupErrors, auditErrors }
  }
  if (discoveredRunIds.size === 0) {
    return { cleanupErrors, auditErrors }
  }
  const after = listContainers('bcc-verify')
  if (after.error !== null) {
    auditErrors.push(after.error)
    return { cleanupErrors, auditErrors }
  }
  for (const name of after.containers) {
    if (liveStage.baselineContainers.has(name)) {
      continue
    }
    let matchedOwned = false
    for (const runId of discoveredRunIds) {
      if (name.startsWith(`bcc-verify-${runId}-`)) {
        matchedOwned = true
        break
      }
    }
    if (!matchedOwned) {
      continue
    }
    const rmRes = removeContainer(name)
    if (rmRes.error !== null || rmRes.status !== 0) {
      cleanupErrors.push(`docker rm -f ${name} failed: ${rmRes.detail}`)
    }
  }
  return { cleanupErrors, auditErrors }
}

async function stopOrphanPids(
  orphans: readonly RecordedProcess[],
  identify: (pid: number) => ProcessIdentity,
  sendProcess: (pid: number, signal: NodeJS.Signals) => void,
  sleep: (ms: number) => Promise<void>,
): Promise<string[]> {
  const errors: string[] = []
  for (const rec of orphans) {
    if (!isRecordedRunning(rec, identify)) {
      continue
    }
    try {
      sendProcess(rec.pid, 'SIGTERM')
    } catch {
      void rec.pid
    }
    const termDeadline = Date.now() + 1_500
    while (Date.now() < termDeadline && isRecordedRunning(rec, identify)) {
      await sleep(50)
    }
    if (isRecordedRunning(rec, identify)) {
      try {
        sendProcess(rec.pid, 'SIGKILL')
      } catch {
        void rec.pid
      }
      const killDeadline = Date.now() + 500
      while (Date.now() < killDeadline && isRecordedRunning(rec, identify)) {
        await sleep(50)
      }
    }
    if (isRecordedRunning(rec, identify)) {
      errors.push(`${rec.name} (PID ${rec.pid}) still running after SIGKILL`)
    }
  }
  return errors
}

export async function teardownLiveStage(
  liveStage: LiveStageState,
  outcome: LiveStageTeardownOutcome,
  deps: LiveStageTeardownDeps = {},
): Promise<LiveTeardownResult> {
  if (liveStage.teardownPromise !== null) {
    return liveStage.teardownPromise
  }
  const run = async (): Promise<LiveTeardownResult> => {
    const readTree = deps.readProcessTree ?? readProcessTreeSnapshot
    const getStartTime = deps.getStartTime ?? processStartTime
    const identify = deps.identify ?? processIdentity
    const sendGroup =
      deps.signalGroup ??
      ((leaderPid: number, signal: NodeJS.Signals) => {
        process.kill(-leaderPid, signal)
      })
    const sendProcess =
      deps.signalProcess ??
      ((pid: number, signal: NodeJS.Signals) => {
        process.kill(pid, signal)
      })
    const stopGroups =
      deps.stopGroups ??
      (async (records: readonly RecordedProcess[]) => stopRecordedGroups(records, stopProcess, { confirmMs: 1_500 }))
    const runCleanup = deps.runCleanup ?? defaultRunLiveCleanup
    const listContainers = deps.listContainers ?? listBccVerifyContainers
    const removeContainer = deps.removeContainer ?? defaultRemoveContainer
    const sleep = deps.wait ?? wait
    const graceMs = deps.graceMs ?? 6_000

    const cleanupErrors: string[] = []
    const auditErrors: string[] = []
    const { child, recorded, tmpRoot } = liveStage
    liveStage.child = null
    liveStage.recorded = null

    const detachedByPid = new Map<number, RecordedProcess>()
    const orphanByPid = new Map<number, RecordedProcess>()
    const mergeDescendants = (leader: RecordedProcess): void => {
      const captured = captureOwnedDescendants(leader, readTree, getStartTime)
      if (captured.error !== null) {
        auditErrors.push(captured.error)
      }
      for (const rec of captured.detachedGroups) {
        if (!detachedByPid.has(rec.pid)) {
          detachedByPid.set(rec.pid, rec)
        }
      }
      for (const rec of captured.orphanPids) {
        if (!orphanByPid.has(rec.pid) && !detachedByPid.has(rec.pid)) {
          orphanByPid.set(rec.pid, rec)
        }
      }
    }

    if (recorded !== null && isRecordedRunning(recorded, identify)) {
      mergeDescendants(recorded)
      if (child === null || (child.exitCode === null && child.signalCode === null)) {
        try {
          sendGroup(recorded.pid, 'SIGINT')
        } catch {
          void recorded.pid
        }
      }
      const deadline = Date.now() + graceMs
      let rescanned = false
      while (Date.now() < deadline && isRecordedRunning(recorded, identify)) {
        await sleep(50)
        if (!rescanned && isRecordedRunning(recorded, identify)) {
          rescanned = true
          mergeDescendants(recorded)
        }
      }
      if (isRecordedRunning(recorded, identify)) {
        const stopRes = await stopGroups([recorded])
        for (const item of stopRes.unresolved) {
          cleanupErrors.push(item.detail)
        }
      }
    }

    const detachedGroups = [...detachedByPid.values()]
    if (detachedGroups.length > 0) {
      const stopRes = await stopGroups(detachedGroups)
      for (const item of stopRes.unresolved) {
        cleanupErrors.push(item.detail)
      }
    }

    const orphanPids = [...orphanByPid.values()]
    if (orphanPids.length > 0) {
      const orphanErrs = await stopOrphanPids(orphanPids, identify, sendProcess, sleep)
      cleanupErrors.push(...orphanErrs)
    }

    if (tmpRoot !== null) {
      const sweep = sweepLiveTmpRoot(tmpRoot, liveStage, runCleanup, listContainers, removeContainer)
      cleanupErrors.push(...sweep.cleanupErrors)
      auditErrors.push(...sweep.auditErrors)
    }

    const afterAudit = listContainers('bcc-verify')
    if (afterAudit.error !== null && !auditErrors.includes(afterAudit.error)) {
      auditErrors.push(afterAudit.error)
    }
    const combinedAuditError = auditErrors.length > 0 ? auditErrors.join('; ') : null
    const cleanupSucceeded =
      cleanupErrors.length === 0 && combinedAuditError === null && afterAudit.containers.length === 0

    let preservedTmpRoot: string | null = null
    if (tmpRoot !== null) {
      if (outcome.reason === 'success' && cleanupSucceeded) {
        rmSync(tmpRoot, { recursive: true, force: true })
        liveStage.tmpRoot = null
      } else {
        preservedTmpRoot = tmpRoot
      }
    }

    const result: LiveTeardownResult = {
      preservedTmpRoot,
      cleanupSucceeded,
      cleanupErrors,
      auditErrors,
      afterLiveContainers: afterAudit.containers,
      afterLiveAuditError: combinedAuditError,
    }
    liveStage.teardownResult = result
    return result
  }
  liveStage.teardownPromise = run()
  return liveStage.teardownPromise
}

async function stopLiveStageCleanly(liveStage: LiveStageState): Promise<LiveTeardownResult | null> {
  if (!liveStage.started && liveStage.tmpRoot === null && liveStage.recorded === null) {
    return null
  }
  return teardownLiveStage(liveStage, { reason: 'interrupt' })
}

async function warmTrezorCache(logFile: string): Promise<void> {
  const daemon = captureDockerDaemon()
  if (daemon.isErr()) {
    appendFileSync(logFile, `${utcNow()} Trezor warm-up skipped: ${daemon.unwrapErr()}\n`)
    return
  }
  const arch = trezorDockerArch(daemon.unwrap())
  if (arch.isErr()) {
    appendFileSync(logFile, `${utcNow()} Trezor warm-up skipped: ${arch.unwrapErr()}\n`)
    return
  }
  const cacheDir = trezorEmuCacheDir()
  const log = (line: string): void => {
    appendFileSync(logFile, `${utcNow()} [trezor-warm] ${line}\n`)
  }
  await ensureTrezorRuntimeImage({ cacheDir, arch: arch.unwrap(), daemon: daemon.unwrap(), log })
  for (const model of TREZOR_MODELS) {
    await ensureTrezorEmu({ cacheDir, arch: arch.unwrap(), model, log })
  }
}

async function runLiveSpeculos(outDir: string, liveStage: LiveStageState): Promise<LiveSuiteOutcome> {
  const logFile = join(outDir, 'live.log')
  const jsonFile = join(outDir, 'live.json')
  const liveTmpRoot = mkdtempSync(join(tmpdir(), 'bcc-verify-live-'))
  writeFileSync(logFile, `${utcNow()} warming Trezor runtime image and binary cache\n`)
  await warmTrezorCache(logFile)
  const baseline = listBccVerifyContainers('bcc-verify')
  const t0 = Date.now()
  liveStage.started = true
  liveStage.startedAtMs = t0
  liveStage.logFile = logFile
  liveStage.jsonFile = jsonFile
  liveStage.tmpRoot = liveTmpRoot
  liveStage.baselineListingOk = baseline.error === null
  liveStage.baselineContainers = new Set(baseline.containers)
  liveStage.baselineAuditError = baseline.error
  liveStage.teardownPromise = null
  liveStage.teardownResult = null
  appendFileSync(
    logFile,
    `${utcNow()} BCC_VERIFY_EMULATOR_TESTS=1 corepack pnpm exec vitest run --root tools/verify emulators/ledger-integration.test.ts emulators/trezor-integration.test.ts\n`,
  )
  const timeoutState: LiveTimeoutState = { timedOut: false }
  const timeoutHandle = setTimeout(() => {
    timeoutState.timedOut = true
    void teardownLiveStage(liveStage, { reason: 'timeout' })
  }, 600_000)
  let res: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }
  try {
    res = await runToFileAsync(
      'corepack',
      [
        'pnpm',
        'exec',
        'vitest',
        'run',
        '--root',
        'tools/verify',
        'emulators/ledger-integration.test.ts',
        'emulators/trezor-integration.test.ts',
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${jsonFile}`,
      ],
      {
        cwd: REPO_ROOT,
        env: verifyHelperEnv({ BCC_VERIFY_EMULATOR_TESTS: '1', NO_COLOR: '1', CI: '1', TMPDIR: liveTmpRoot }),
        logFile,
        onSpawn: (child) => {
          liveStage.child = child
          if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
            const startedAt = processStartTime(child.pid)
            if (startedAt !== null) {
              liveStage.recorded = { name: 'live-emulators', pid: child.pid, startedAt }
            }
          }
          child.once('close', () => {
            if (liveStage.child === child) {
              liveStage.child = null
              liveStage.recorded = null
            }
          })
        },
      },
    )
  } finally {
    clearTimeout(timeoutHandle)
  }
  const exitCode = timeoutState.timedOut || res.timedOut ? 124 : res.code
  appendFileSync(logFile, `\n${utcNow()} exit ${String(exitCode)}\n`)
  const parsed = parseVitestReport(jsonFile)
  const reason: LiveStageTeardownOutcome['reason'] =
    timeoutState.timedOut || res.timedOut ? 'timeout' : exitCode === 0 && parsed.failed === 0 ? 'success' : 'failure'
  const teardown = await teardownLiveStage(liveStage, { reason })
  writeFileSync(
    join(outDir, 'after-live.log'),
    `${utcNow()} docker ps -a --filter name=bcc-verify\n${teardown.afterLiveContainers.join('\n')}${teardown.afterLiveAuditError === null ? '' : `\nERROR: ${teardown.afterLiveAuditError}`}${teardown.preservedTmpRoot === null ? '' : `\nPRESERVED_TMPDIR: ${teardown.preservedTmpRoot}`}\n${utcNow()} exit ${teardown.afterLiveAuditError === null ? '0' : '1'}\n`,
  )
  return {
    exitCode,
    durationMs: Date.now() - t0,
    passed: parsed.passed,
    failed: parsed.failed,
    skipped: parsed.skipped,
    afterLiveContainers: teardown.afterLiveContainers,
    afterLiveAuditError: teardown.afterLiveAuditError,
    preservedTmpRoot: teardown.preservedTmpRoot,
    cleanupSucceeded: teardown.cleanupSucceeded,
    cleanupErrors: teardown.cleanupErrors,
    logFile,
    jsonFile,
  }
}

export type RecordedPidStarts = Map<number, Set<string>>
export type ReadonlyRecordedPidStarts = ReadonlyMap<number, ReadonlySet<string>>

export function recordPidStart(acc: RecordedPidStarts, pid: number, startedAt: string): void {
  const trimmed = startedAt.trim()
  if (trimmed === '') {
    return
  }
  const existing = acc.get(pid)
  if (existing !== undefined) {
    existing.add(trimmed)
  } else {
    acc.set(pid, new Set([trimmed]))
  }
}

interface TrackedRunResources {
  recordedProcesses: Map<string, RecordedProcess>
  pidStarts: RecordedPidStarts
  leaderPids: Set<number>
  ports: Set<number>
  seenBuildTrees: Set<string>
}

function createTrackedRunResources(): TrackedRunResources {
  return {
    recordedProcesses: new Map(),
    pidStarts: new Map(),
    leaderPids: new Set(),
    ports: new Set(),
    seenBuildTrees: new Set(),
  }
}

function recordLeaderProcess(acc: TrackedRunResources, proc: { pid: number; startedAt: string }): void {
  acc.leaderPids.add(proc.pid)
  recordPidStart(acc.pidStarts, proc.pid, proc.startedAt)
}

function captureRunResourcesInto(runId: string, acc: TrackedRunResources, log?: (line: string) => void): void {
  const paths = runPaths(runId)
  try {
    const procsRes = readProcessesFile(paths)
    if (procsRes.status === 'ok') {
      for (const proc of procsRes.value) {
        acc.recordedProcesses.set(`${proc.pid}:${proc.startedAt}`, proc)
        recordPidStart(acc.pidStarts, proc.pid, proc.startedAt)
        acc.leaderPids.add(proc.pid)
      }
    }
  } catch (error) {
    log?.(`captureRunResources processes error: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const state = readJsonOrThrow(readRunState(paths))
    if (state !== null) {
      acc.seenBuildTrees.add(state.build.tree)
      recordLeaderProcess(acc, state.sentinel)
      recordLeaderProcess(acc, state.fakes)
      acc.ports.add(state.sentinel.port)
      acc.ports.add(state.fakes.electrumPort)
      acc.ports.add(state.fakes.mempoolPort)
      acc.ports.add(state.fakes.strikePort)
      if (state.cdpPort !== undefined) {
        acc.ports.add(state.cdpPort)
      }
      for (const emulator of state.emulators ?? []) {
        acc.ports.add(emulator.apiPort)
        if (emulator.bridge !== undefined) {
          recordLeaderProcess(acc, emulator.bridge)
          acc.ports.add(emulator.bridge.port)
          acc.ports.add(emulator.bridge.controlPort)
        }
      }
    }
  } catch (error) {
    log?.(`captureRunResources state error: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export interface PerRunCleanupAudit {
  clean: boolean
  detail: string
  errors: string[]
}

export function auditPerRunCleanup(
  runId: string,
  recordedProcesses: readonly RecordedProcess[],
  leaderPids: readonly number[],
  ports: readonly number[],
  dockerEnvOverride: Readonly<Record<string, string>> = {},
): PerRunCleanupAudit {
  const paths = runPaths(runId)
  const errors: string[] = []
  const scratchExists = existsSync(paths.runDir)
  const containerAudit = listBccVerifyContainers(`${runId}-`, dockerEnvOverride)
  if (containerAudit.error !== null) {
    errors.push(containerAudit.error)
  }
  const survivors = recordedProcesses.filter((proc) => isOurProcess(proc)).map((proc) => proc.pid)

  const leaderSet = new Set(leaderPids)
  const listenersResult = strictListeningPidsByPort(AUDIT_COMMAND_TIMEOUT_MS)
  const ownListeningPorts: number[] = []
  if (listenersResult.isErr()) {
    errors.push(listenersResult.unwrapErr())
  } else {
    const listenersByPort = listenersResult.unwrap()
    const holderPids: number[] = []
    for (const port of ports) {
      const pids = listenersByPort.get(port)
      if (pids !== undefined) {
        holderPids.push(...pids)
      }
    }
    const groups = processGroups(holderPids)
    for (const port of ports) {
      const pids = listenersByPort.get(port) ?? []
      const heldByThisRun = pids.some((pid) => {
        if (leaderSet.has(pid)) {
          return true
        }
        const pgid = groups.get(pid)
        return pgid !== undefined && leaderSet.has(pgid)
      })
      if (heldByThisRun) {
        ownListeningPorts.push(port)
      }
    }
  }

  const clean =
    !scratchExists &&
    containerAudit.containers.length === 0 &&
    survivors.length === 0 &&
    ownListeningPorts.length === 0 &&
    errors.length === 0
  const detail = `cleanup scratch_exists=${String(scratchExists)} survivors=[${survivors.join(',')}] listeners=[${ownListeningPorts.join(',')}] containers=[${containerAudit.containers.join(',')}] errors=[${errors.join('; ')}]`
  return { clean, detail, errors }
}

const DEFAULT_JOURNEY_CEILING_MS = 180_000

export const RECIPE_CEILING_MS = {
  'account-detail': DEFAULT_JOURNEY_CEILING_MS,
  'account-detail-more': DEFAULT_JOURNEY_CEILING_MS,
  'accounts-archive': DEFAULT_JOURNEY_CEILING_MS,
  'accounts-archive-offline': 240_000,
  'accounts-empty': DEFAULT_JOURNEY_CEILING_MS,
  'accounts-list': DEFAULT_JOURNEY_CEILING_MS,
  'accounts-no-price': DEFAULT_JOURNEY_CEILING_MS,
  'accounts-rename': DEFAULT_JOURNEY_CEILING_MS,
  'accounts-sync-electrum': 240_000,
  'acknowledged-uncertain': DEFAULT_JOURNEY_CEILING_MS,
  'add-account-chooser': DEFAULT_JOURNEY_CEILING_MS,
  'add-bitkey': DEFAULT_JOURNEY_CEILING_MS,
  'add-etf-holding': DEFAULT_JOURNEY_CEILING_MS,
  'add-ledger': 360_000,
  'add-manual-holding': DEFAULT_JOURNEY_CEILING_MS,
  'add-track-xpub': DEFAULT_JOURNEY_CEILING_MS,
  'app-shell': DEFAULT_JOURNEY_CEILING_MS,
  'desktop-shell': DEFAULT_JOURNEY_CEILING_MS,
  'desktop-web-shutdown': DEFAULT_JOURNEY_CEILING_MS,
  'duplicate-launch': DEFAULT_JOURNEY_CEILING_MS,
  'hardware-test-page': DEFAULT_JOURNEY_CEILING_MS,
  'hardware-test-page-trezor': DEFAULT_JOURNEY_CEILING_MS,
  'add-trezor': 600_000,
  'help-link': DEFAULT_JOURNEY_CEILING_MS,
  'home-empty-states': DEFAULT_JOURNEY_CEILING_MS,
  'home-no-price': DEFAULT_JOURNEY_CEILING_MS,
  'home-price-chart': DEFAULT_JOURNEY_CEILING_MS,
  'home-price-chart-error': DEFAULT_JOURNEY_CEILING_MS,
  'home-recent-statements': DEFAULT_JOURNEY_CEILING_MS,
  'home-summary': DEFAULT_JOURNEY_CEILING_MS,
  'home-sync-electrum': 240_000,
  'interrupt-launch': DEFAULT_JOURNEY_CEILING_MS,
  'killed-bridge': DEFAULT_JOURNEY_CEILING_MS,
  lifecycle: DEFAULT_JOURNEY_CEILING_MS,
  'manual-flex': 300_000,
  'manual-nanosp': 300_000,
  'multisig-create': DEFAULT_JOURNEY_CEILING_MS,
  'multisig-verify-trezor': 300_000,
  'not-found': DEFAULT_JOURNEY_CEILING_MS,
  'notices-dismiss': DEFAULT_JOURNEY_CEILING_MS,
  'notices-public-server': DEFAULT_JOURNEY_CEILING_MS,
  'notices-release': DEFAULT_JOURNEY_CEILING_MS,
  onboarding: DEFAULT_JOURNEY_CEILING_MS,
  'onboarding-server-own-node': DEFAULT_JOURNEY_CEILING_MS,
  'onboarding-server-public': DEFAULT_JOURNEY_CEILING_MS,
  'onboarding-server-tor': 420_000,
  'packaged-smoke': 420_000,
  'packaged-sign-trezor': 300_000,
  'packaged-sign-ledger': 300_000,
  'pending-claim-resume': DEFAULT_JOURNEY_CEILING_MS,
  'pin-lock': 240_000,
  'pin-reset': DEFAULT_JOURNEY_CEILING_MS,
  'portfolio-filter': DEFAULT_JOURNEY_CEILING_MS,
  'portfolio-history': DEFAULT_JOURNEY_CEILING_MS,
  'portfolio-monthly': DEFAULT_JOURNEY_CEILING_MS,
  'quarantine-cleanup': DEFAULT_JOURNEY_CEILING_MS,
  'settings-electrum': DEFAULT_JOURNEY_CEILING_MS,
  'settings-electrum-tor': 420_000,
  'settings-tor-dormant': 720_000,
  'settings-name': DEFAULT_JOURNEY_CEILING_MS,
  'settings-price': DEFAULT_JOURNEY_CEILING_MS,
  'settings-price-last-known': DEFAULT_JOURNEY_CEILING_MS,
  'settings-security': DEFAULT_JOURNEY_CEILING_MS,
  'settings-statement-source': DEFAULT_JOURNEY_CEILING_MS,
  'stale-process': DEFAULT_JOURNEY_CEILING_MS,
  'statement-details': DEFAULT_JOURNEY_CEILING_MS,
  'statement-details-failed': DEFAULT_JOURNEY_CEILING_MS,
  'statement-form': DEFAULT_JOURNEY_CEILING_MS,
  'statement-generate-options': DEFAULT_JOURNEY_CEILING_MS,
  'statement-pdf-download': DEFAULT_JOURNEY_CEILING_MS,
  statements: DEFAULT_JOURNEY_CEILING_MS,
  'statements-empty': DEFAULT_JOURNEY_CEILING_MS,
  'statements-failed': DEFAULT_JOURNEY_CEILING_MS,
  'statements-list': DEFAULT_JOURNEY_CEILING_MS,
  'statements-list-empty': DEFAULT_JOURNEY_CEILING_MS,
  'statements-list-pending': DEFAULT_JOURNEY_CEILING_MS,
  'statements-slow': DEFAULT_JOURNEY_CEILING_MS,
  'strike-activity-import': DEFAULT_JOURNEY_CEILING_MS,
  'strike-connect-stacks': DEFAULT_JOURNEY_CEILING_MS,
  'strike-new-stack': DEFAULT_JOURNEY_CEILING_MS,
  'unconfirmed-stop': DEFAULT_JOURNEY_CEILING_MS,
} as const satisfies Readonly<Record<string, number>>

const RECIPE_CEILING_MAP = new Map<string, number>(Object.entries(RECIPE_CEILING_MS))

export const ADD_LEDGER_WATCHDOG_MS = RECIPE_CEILING_MS['add-ledger']

export function watchdogTimeoutFor(recipe: string): number {
  const ceiling = RECIPE_CEILING_MAP.get(recipe)
  if (ceiling === undefined) {
    throw new Error(`No journey ceiling entry in RECIPE_CEILING_MS for recipe "${recipe}"`)
  }
  return ceiling
}

interface WatchdogState {
  timedOut: boolean
  disarmed: boolean
  cleanup: Promise<void> | null
}

export interface WatchdogControl {
  disarm: () => void
}

export async function withWatchdog<T>(
  ms: number,
  label: string,
  work: (control: WatchdogControl) => Promise<T>,
  onTimeout?: () => Promise<void>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const state: WatchdogState = { timedOut: false, disarmed: false, cleanup: null }
  const disarm = (): void => {
    if (state.timedOut || state.disarmed) {
      return
    }
    state.disarmed = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (state.disarmed) {
        return
      }
      state.timedOut = true
      const cleanup = (async (): Promise<void> => {
        try {
          await onTimeout?.()
        } catch {
          void label
        }
      })()
      state.cleanup = cleanup
      void cleanup.then(() => {
        reject(new Error(`Watchdog timed out after ${ms}ms on ${label}`))
      })
    }, ms)
  })
  try {
    const value = await Promise.race([work({ disarm }), timeout])
    if (state.timedOut) {
      await state.cleanup
      throw new Error(`Watchdog timed out after ${ms}ms on ${label}`)
    }
    return value
  } catch (error) {
    if (state.timedOut) {
      await state.cleanup
      throw new Error(`Watchdog timed out after ${ms}ms on ${label}`)
    }
    throw error
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

export const SHARED_BROWSER_CLOSE_TIMEOUT_MS = 5_000

export interface CloseableBrowser {
  close: () => Promise<void>
  pid: number | null
  kill?: (signal: NodeJS.Signals) => boolean
}

export interface ManagedBrowser extends CloseableBrowser {
  browser: Browser
}

export function resolveChromiumExecutablePath(): string | undefined {
  if (existsSync(CHROME_EXECUTABLE)) {
    return CHROME_EXECUTABLE
  }
  const bundled = chromium.executablePath()
  if (bundled !== '' && existsSync(bundled)) {
    return bundled
  }
  return undefined
}

export async function launchManagedChromium(): Promise<ManagedBrowser> {
  const executablePath = resolveChromiumExecutablePath()
  const launchOptions: Parameters<typeof chromium.launchServer>[0] = {
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [
      '--disable-background-networking',
      '--no-first-run',
      '--host-resolver-rules=MAP trezor.io ~NOTFOUND, MAP *.trezor.io ~NOTFOUND',
    ],
  }
  if (executablePath !== undefined) {
    launchOptions.executablePath = executablePath
  }
  const server = await chromium.launchServer(launchOptions)
  const proc = server.process()
  const pid = proc.pid ?? null
  try {
    const browser = await chromium.connect(server.wsEndpoint())
    return {
      browser,
      pid,
      close: async () => {
        await browser.close().catch(() => {})
        await server.close().catch(() => {})
      },
      kill: (signal) => proc.kill(signal),
    }
  } catch (error) {
    await server.close().catch(() => {})
    try {
      proc.kill('SIGKILL')
    } catch {
      void pid
    }
    throw error
  }
}

export interface BrowserCloseOutcome {
  timedOut: boolean
  killedPid: number | null
  signalSent: boolean
}

export async function closeBrowserBounded(
  target: CloseableBrowser,
  options: {
    timeoutMs?: number
    log?: (line: string) => void
    killProcess?: (pid: number, signal: NodeJS.Signals) => void
  } = {},
): Promise<BrowserCloseOutcome> {
  const timeoutMs = options.timeoutMs ?? SHARED_BROWSER_CLOSE_TIMEOUT_MS
  let timer: NodeJS.Timeout | undefined
  const closePromise = target
    .close()
    .catch(() => {})
    .then(() => 'closed' as const)
  const timeoutPromise = new Promise<'timeout'>((done) => {
    timer = setTimeout(() => {
      done('timeout')
    }, timeoutMs)
  })
  let outcome: 'closed' | 'timeout'
  try {
    outcome = await Promise.race([closePromise, timeoutPromise])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
  if (outcome === 'closed') {
    return { timedOut: false, killedPid: null, signalSent: false }
  }
  const pid = target.pid
  let signalSent = false
  if (pid !== null) {
    try {
      if (options.killProcess !== undefined) {
        options.killProcess(pid, 'SIGKILL')
      } else {
        process.kill(pid, 'SIGKILL')
      }
      signalSent = true
    } catch {
      try {
        signalSent = target.kill?.('SIGKILL') === true
      } catch {
        signalSent = false
      }
    }
  } else if (target.kill !== undefined) {
    try {
      signalSent = target.kill('SIGKILL')
    } catch {
      signalSent = false
    }
  }
  if (signalSent) {
    options.log?.(`Browser close timed out after ${timeoutMs}ms; sent SIGKILL to PID ${String(pid)}`)
  } else {
    options.log?.(`Browser close timed out after ${timeoutMs}ms; unable to SIGKILL (PID ${String(pid)})`)
  }
  return { timedOut: true, killedPid: signalSent ? pid : null, signalSent }
}

interface EvidenceCheckResult {
  ok: boolean
  detail: string
}

function verifyRunEvidence(entry: RunLedgerEntry, mappedSet: ReadonlySet<string>): EvidenceCheckResult {
  const runDir = join(EVIDENCE_ROOT, entry.run)
  if (!existsSync(runDir)) {
    return { ok: false, detail: `Missing evidence directory ${runDir}` }
  }
  if (entry.recipe === 'packaged-smoke') {
    const smokeFile = join(runDir, 'smoke.json')
    if (!existsSync(smokeFile)) {
      return { ok: false, detail: `Missing ${smokeFile}` }
    }
    const parsed = parseUnknown(SmokeJsonSchema, JSON.parse(readFileSync(smokeFile, 'utf8')))
    if (parsed.isErr()) {
      return { ok: false, detail: `Invalid smoke.json in ${runDir}` }
    }
    const smoke = parsed.unwrap()
    const lastStepDetail = smoke.steps[smoke.steps.length - 1]?.detail
    const stepOk = lastStepDetail !== undefined && isCleanShutdownStepDetail(lastStepDetail)
    if (smoke.status !== 'pass' || !smoke.cleanedUp || !stepOk) {
      return { ok: false, detail: `smoke.json did not pass cleanliness contract in ${runDir}` }
    }
    return { ok: true, detail: 'smoke.json verified' }
  }
  if (entry.recipe === 'interrupt-launch') {
    const logPath = join(runDir, 'interrupt-launch.log')
    if (!existsSync(logPath) || statSync(logPath).size === 0) {
      return { ok: false, detail: `Missing ${logPath}` }
    }
    return { ok: true, detail: 'interrupt-launch.log verified' }
  }

  const evidenceFile = join(runDir, 'evidence.json')
  const reportFile = join(runDir, 'report.md')
  if (!existsSync(evidenceFile) || !existsSync(reportFile) || statSync(reportFile).size === 0) {
    return { ok: false, detail: `Missing evidence.json or report.md in ${runDir}` }
  }
  const parsedRecord = parseUnknown(RecordSchema, JSON.parse(readFileSync(evidenceFile, 'utf8')))
  if (parsedRecord.isErr()) {
    return { ok: false, detail: `Invalid evidence.json in ${runDir}` }
  }

  if (entry.recipe === 'lifecycle') {
    const ok = existsSync(join(runDir, 'before-hardware.png')) && existsSync(join(runDir, 'after-hardware.png'))
    return ok ? { ok: true, detail: 'lifecycle screenshots verified' } : { ok: false, detail: 'Missing lifecycle pngs' }
  }
  if (entry.recipe === 'quarantine-cleanup') {
    const ok = existsSync(join(runDir, 'before-hardware.png'))
    return ok ? { ok: true, detail: 'quarantine screenshot verified' } : { ok: false, detail: 'Missing before png' }
  }

  if (mappedSet.has(entry.recipe)) {
    const record = parsedRecord.unwrap()
    const matching = record.attempts.filter(
      (attempt) => attempt.recipe === entry.recipe && attempt.outcome?.status === 'verified',
    )
    if (matching.length === 0) {
      return { ok: false, detail: `No verified attempt for ${entry.recipe} in ${evidenceFile}` }
    }
    const recipeDir = join(runDir, entry.recipe)
    const attempts = existsSync(recipeDir)
      ? readdirSync(recipeDir)
          .filter((name) => name.startsWith('attempt-'))
          .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
      : []
    const latest = attempts[attempts.length - 1]
    if (latest === undefined) {
      return { ok: false, detail: `Missing attempt directory under ${recipeDir}` }
    }
    const attemptDir = join(recipeDir, latest)
    const files = readdirSync(attemptDir)
    const hasTrace = files.includes('trace.md') && statSync(join(attemptDir, 'trace.md')).size > 0
    const hasScreenshot = files.some((name) => name.endsWith('.png') || name.endsWith('.jpg'))
    const hasDoctor =
      files.includes('doctor-after.txt') ||
      files.includes('doctor.txt') ||
      files.some((name) => /^doctor-\d+\.log$/.test(name))
    if (!hasTrace || !hasScreenshot || !hasDoctor) {
      return {
        ok: false,
        detail: `Incomplete attempt artifacts in ${attemptDir} (trace=${String(hasTrace)}, screenshot=${String(hasScreenshot)}, doctor=${String(hasDoctor)})`,
      }
    }
  }

  return { ok: true, detail: 'evidence verified' }
}

export interface AdmissionResult {
  aborted: boolean
  heldMs: number
}

export async function awaitLaneAdmission(
  stallProbe: StallProbe | undefined,
  isAborted: () => boolean,
  maxHoldMs = 60_000,
): Promise<AdmissionResult> {
  if (isAborted()) {
    return { aborted: true, heldMs: 0 }
  }
  if (stallProbe === undefined) {
    return { aborted: false, heldMs: 0 }
  }
  const heldMs = await stallProbe.waitForAdmission(maxHoldMs)
  return { aborted: isAborted(), heldMs }
}

export function initializeJourneyLog(
  logFile: string,
  runId: string,
  recipe: string,
  variant: string,
  lane: RoundLane,
  loadAvg1m: number,
  admissionHoldMs = 0,
): void {
  const lines = [
    `${utcNow()} START ${runId} recipe=${recipe} variant=${variant} lane=${lane} load1m=${loadAvg1m.toFixed(2)}`,
  ]
  if (admissionHoldMs > 0) {
    lines.push(`${utcNow()} ADMISSION HOLD: waited ${admissionHoldMs}ms for host stall probe before starting ${runId}`)
  }
  writeFileSync(logFile, `${lines.join('\n')}\n`)
}

async function executePlannedRun(
  planned: PlannedRun,
  options: RoundOptions,
  appBundle: string,
  expectedCodeTree: string,
  sharedBrowser: Browser | undefined,
  startedRunIds: Set<string>,
  allPorts: Set<number>,
  allPids: RecordedPidStarts,
  abortRef: AbortState,
  tracker: ChildTracker,
  mappedSet: ReadonlySet<string>,
  stallProbe?: StallProbe,
  admissionHoldMs = 0,
): Promise<RunLedgerEntry> {
  const { runId, recipe, variant, phase, lane } = planned
  const logFile = join(options.outDir, `w${planned.index}.log`)
  const log = (line: string): void => {
    appendFileSync(logFile, `${utcNow()} ${line}\n`)
  }
  const loadAvg1m = Number((loadavg()[0] ?? 0).toFixed(2))
  initializeJourneyLog(logFile, runId, recipe, variant, lane, loadAvg1m, admissionHoldMs)
  const paths = runPaths(runId)
  if (existsSync(paths.runDir) || existsSync(join(EVIDENCE_ROOT, runId))) {
    throw new Error(`Run ID ${runId} is not fresh (already exists)`)
  }
  startedRunIds.add(runId)

  const t0 = Date.now()
  let result: 'Verified' | 'Failed' = 'Verified'
  let reason = ''
  let doctorPassed = false
  let smokeClean: boolean | undefined
  let releaseTraceOk: boolean | undefined
  const retryState: RunRetryState = { retried: false }
  let cleanupClean = false
  let journeyHelperSpawns = 0
  const tracked = createTrackedRunResources()
  const runGroups = new Map<number, RecordedProcess>()
  const stopRunGroups = async (logInFlight = false): Promise<void> => {
    const groups = [...runGroups.values()]
    runGroups.clear()
    if (groups.length > 0) {
      if (logInFlight) {
        for (const group of groups) {
          const ps = runCommandResult('ps', ['-o', 'pid=,etime=,command=', '-g', String(group.pid)], {
            env: ChildEnv.with(),
            timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
          })
          const detail = ps.stdout.trim()
          if (detail !== '') {
            log(`In-flight children of ${group.name} (PGID ${group.pid}):\n${detail}`)
          }
        }
      }
      await stopRecordedGroups(groups, stopProcess, { confirmMs: 1_500 }).catch(() => {})
    }
  }
  const onSpawn = (child: ChildProcess): void => {
    tracker.track(child, `${runId}-${recipe}`)
    const pid = child.pid
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      return
    }
    const startedAt = processStartTime(pid)
    if (startedAt === null) {
      return
    }
    runGroups.set(pid, { name: `${runId}-${recipe}`, pid, startedAt })
    child.once('close', () => {
      runGroups.delete(pid)
    })
  }
  const runWatchdogMs = options.injectWatchdogMs ?? watchdogTimeoutFor(recipe)
  const journeyStartedAtMs = Date.now()
  const budgetTracker = { startedAtMs: journeyStartedAtMs, budgetMs: runWatchdogMs }
  const helperOpts = (explicitTimeoutMs?: number): HelperCallOptions => ({
    timeoutMs: explicitTimeoutMs !== undefined ? Math.min(explicitTimeoutMs, runWatchdogMs) : undefined,
    maxTimeoutMs: runWatchdogMs,
    log,
    onSpawn,
    logOutput: MANUAL_CLI_TRANSCRIPT_RECIPES.has(recipe),
    budgetTracker,
  })
  const snapshotRun = (): void => {
    captureRunResourcesInto(runId, tracked, log)
  }

  try {
    await withWatchdog(
      runWatchdogMs,
      `${runId} ${recipe}`,
      async ({ disarm }) => {
        if (options.injectFailRecipe === recipe) {
          throw new Error(`Injected failure for negative test on ${recipe}`)
        }
        if (recipe === 'packaged-smoke') {
          const smokeArgs = ['smoke', '--run', runId]
          if (existsSync(appBundle)) {
            smokeArgs.push('--app', appBundle)
          }
          const smokeJsonPath = join(EVIDENCE_ROOT, runId, 'smoke.json')
          let smoke: z.infer<typeof SmokeJsonSchema> | null = null
          try {
            const smokeOut = await runHelperChecked(smokeArgs, helperOpts(420_000))
            log(smokeOut.trim())
          } finally {
            smoke = applySmokeJsonFileToRetryState(smokeJsonPath, retryState)
          }
          const lastStepDetail = smoke?.steps[smoke.steps.length - 1]?.detail
          const okSmoke =
            smoke?.status === 'pass' &&
            smoke.cleanedUp &&
            lastStepDetail !== undefined &&
            isCleanShutdownStepDetail(lastStepDetail)
          smokeClean = okSmoke
          doctorPassed = okSmoke
          if (!okSmoke) {
            throw new Error(`smoke.json failed verification at ${smokeJsonPath}`)
          }
        } else if (recipe === 'interrupt-launch') {
          await runInterruptLaunchExercise(runId, log, onSpawn)
          doctorPassed = true
        } else if (recipe === 'desktop-web-shutdown') {
          await runHelperChecked(['launch', '--desktop', '--run', runId], helperOpts(180_000))
          snapshotRun()
          await runHelperChecked(['seed', '--run', runId], helperOpts())
          await runHelperChecked(['doctor', '--run', runId], helperOpts())
          await runHelperChecked(['evidence', 'start', '--run', runId], helperOpts())
          await runHelperChecked(['doctor', '--run', runId], helperOpts())
          doctorPassed = true
        } else if (
          recipe === 'lifecycle' ||
          recipe === 'manual-flex' ||
          recipe === 'manual-nanosp' ||
          recipe === 'acknowledged-uncertain' ||
          recipe === 'killed-bridge' ||
          recipe === 'duplicate-launch' ||
          recipe === 'stale-process' ||
          recipe === 'unconfirmed-stop' ||
          recipe === 'quarantine-cleanup' ||
          LEDGER_MAPPED_RECIPES.has(recipe)
        ) {
          const model = recipe === 'manual-nanosp' ? 'nanosp' : (LEDGER_MODELS.find((m) => m === variant) ?? 'flex')
          const launchFlags = ['launch', '--emulator', 'ledger', '--ledger-model', model, '--run', runId]
          if (recipe === 'manual-flex' || recipe === 'manual-nanosp') {
            launchFlags.push('--auto-approve')
          }
          const launchOut = await runHelperChecked(launchFlags, helperOpts())
          if (!MANUAL_CLI_TRANSCRIPT_RECIPES.has(recipe)) {
            log(launchOut.trim())
          }
          snapshotRun()
          await runHelperChecked(['seed', '--run', runId], helperOpts())
          await runHelperChecked(['doctor', '--run', runId], helperOpts())
          await runHelperChecked(['evidence', 'start', '--run', runId], helperOpts())
          const urlMatch = /open:\s*(http:\/\/\S+)/i.exec(launchOut)
          const driveUrl = urlMatch?.[1]?.replace(/\/$/, '') ?? ''
          const exCtx = {
            runId,
            driveUrl,
            log,
            sharedBrowser,
            onSpawn,
            onBrowser: tracker.onBrowser,
            onBrowserClosed: tracker.onBrowserClosed,
            onTrackRunState: snapshotRun,
            onRecipeCompleted: disarm,
            journeyBudget: { startedAtMs: journeyStartedAtMs, timeoutMs: runWatchdogMs },
          }
          if (recipe === 'add-ledger') {
            await runAddLedgerRecipe(exCtx)
          } else if (recipe === 'hardware-test-page') {
            await runHardwareTestPageRecipe(exCtx)
          } else if (recipe === 'lifecycle') {
            await runQuarantineExercise(exCtx, true)
          } else if (recipe === 'quarantine-cleanup') {
            await runQuarantineExercise(exCtx, false)
          } else if (recipe === 'manual-flex') {
            await runManualExercise(exCtx, 'flex')
          } else if (recipe === 'manual-nanosp') {
            await runManualExercise(exCtx, 'nanosp')
          } else if (recipe === 'acknowledged-uncertain') {
            await runAcknowledgedUncertainExercise(exCtx)
          } else if (recipe === 'killed-bridge') {
            await runKilledBridgeExercise(exCtx)
          } else if (recipe === 'duplicate-launch') {
            await runDuplicateLaunchExercise(exCtx)
          } else if (recipe === 'stale-process') {
            await runStaleProcessExercise(exCtx)
          } else if (recipe === 'unconfirmed-stop') {
            await runUnconfirmedStopExercise(exCtx)
          }
          if (!EXTRA_RECIPES_WITHOUT_HEALTHY_DOCTOR.has(recipe)) {
            await runHelperChecked(['doctor', '--run', runId], helperOpts())
            doctorPassed = true
          }
        } else if (PACKAGED_EMULATOR_RECIPES.has(recipe)) {
          const spec = launchSpecForMappedRecipe(recipe, appBundle)
          const launchArgs = ['launch', ...spec.flags, '--run', runId]
          const launchOut = await runHelperChecked(launchArgs, helperOpts())
          log(launchOut.trim())
          snapshotRun()
          await runHelperChecked(['seed', '--run', runId], helperOpts())
          await runHelperChecked(['doctor', '--run', runId], helperOpts())
          await runHelperChecked(['evidence', 'start', '--run', runId], helperOpts())
          const exCtx = {
            runId,
            driveUrl: '',
            log,
            onSpawn,
            onBrowser: tracker.onBrowser,
            onBrowserClosed: tracker.onBrowserClosed,
            onTrackRunState: snapshotRun,
            onRecipeCompleted: disarm,
            journeyBudget: { startedAtMs: journeyStartedAtMs, timeoutMs: runWatchdogMs },
          }
          if (recipe === 'packaged-sign-trezor') {
            await runPackagedSignTrezorRecipe(exCtx)
          } else if (recipe === 'packaged-sign-ledger') {
            await runPackagedSignLedgerRecipe(exCtx)
          } else {
            throw new Error(`Unhandled packaged emulator recipe: ${recipe}`)
          }
          await runHelperChecked(['doctor', '--run', runId], helperOpts())
          doctorPassed = true
        } else if (TREZOR_MAPPED_RECIPES.has(recipe)) {
          const launchFlags = buildTrezorLaunchArgs(recipe, runId, appBundle)
          const launchOut = await runHelperChecked(launchFlags, helperOpts())
          log(launchOut.trim())
          snapshotRun()
          await runHelperChecked(['seed', '--run', runId], helperOpts())
          await runHelperChecked(['doctor', '--run', runId], helperOpts())
          await runHelperChecked(['evidence', 'start', '--run', runId], helperOpts())
          const urlMatch = /open:\s*(http:\/\/\S+)/i.exec(launchOut)
          const driveUrl = urlMatch?.[1]?.replace(/\/$/, '') ?? ''
          const exCtx = {
            runId,
            driveUrl,
            log,
            sharedBrowser,
            onSpawn,
            onBrowser: tracker.onBrowser,
            onBrowserClosed: tracker.onBrowserClosed,
            onTrackRunState: snapshotRun,
            onRecipeCompleted: disarm,
            journeyBudget: { startedAtMs: journeyStartedAtMs, timeoutMs: runWatchdogMs },
          }
          if (recipe === 'hardware-test-page-trezor') {
            await runHardwareTestPageTrezorRecipe(exCtx)
          } else if (recipe === 'add-trezor') {
            await runAddTrezorRecipe(exCtx)
          } else if (recipe === 'multisig-verify-trezor') {
            await runMultisigVerifyTrezorRecipe(exCtx)
          } else {
            throw new Error(`Unhandled Trezor mapped recipe: ${recipe}`)
          }
          await runHelperChecked(['doctor', '--run', runId], helperOpts())
          doctorPassed = true
        } else {
          const spec = launchSpecForMappedRecipe(recipe, appBundle)
          const launchArgs = ['launch', ...spec.flags, '--run', runId]
          const launchOut = await runHelperChecked(
            launchArgs,
            helperOpts(recipe === 'settings-tor-dormant' ? 360_000 : undefined),
          )
          log(launchOut.trim())
          snapshotRun()
          if (spec.seed) {
            await runHelperChecked(['seed', '--run', runId], helperOpts())
          }
          let doctorBeforeOutput: string | undefined
          if (recipe !== 'desktop-shell') {
            doctorBeforeOutput = await runHelperChecked(['doctor', '--run', runId], helperOpts())
          } else {
            await runHelperAsync(['doctor', '--run', runId], helperOpts())
          }
          await runHelperChecked(['evidence', 'start', '--run', runId], helperOpts())

          const chain = [...spec.prerequisites, recipe]
          for (const [stepIndex, stepRecipe] of chain.entries()) {
            const driver = getStandardDriver(stepRecipe)
            if (driver === undefined) {
              throw new Error(`Missing standard driver for recipe ${stepRecipe}`)
            }
            const outcome = await runRecipeWithContext({
              runId,
              recipeId: stepRecipe,
              fn: driver,
              sharedBrowser: spec.electron ? undefined : sharedBrowser,
              skipDoctorBefore: stepRecipe === 'desktop-shell',
              doctorBeforeOutput: stepIndex === 0 ? doctorBeforeOutput : undefined,
              log,
              onSpawn,
              onBrowser: tracker.onBrowser,
              onBrowserClosed: tracker.onBrowserClosed,
              onRecipeCompleted: stepRecipe === recipe ? disarm : undefined,
              budgetTracker,
              maxHelperTimeoutMs: runWatchdogMs,
            })
            if (stepRecipe === recipe) {
              doctorPassed = outcome.doctorAfterPassed
              if (outcome.retried) {
                retryState.retried = true
                retryState.retryNote = outcome.retryNote
              }
            }
          }
          if (recipe === 'notices-release') {
            const tracePath = join(EVIDENCE_ROOT, runId, 'notices-release', 'attempt-1', 'trace.md')
            const traceText = existsSync(tracePath) ? readFileSync(tracePath, 'utf8') : ''
            releaseTraceOk = [
              'link Download visible=true',
              'button Dismiss visible=true',
              'Clicked Dismiss: notice visible=false',
              'After reload: notice visible=true',
              'Doctor ok=true',
            ].every((term) => traceText.includes(term))
            if (!releaseTraceOk) {
              throw new Error(`notices-release trace missing required assertions at ${tracePath}`)
            }
          }
        }
      },
      async () => {
        log(`WATCHDOG EXPIRED after ${runWatchdogMs}ms; stopping active helper groups`)
        await stopRunGroups(true)
      },
    )
  } catch (error) {
    result = 'Failed'
    reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    log(`FAILURE: ${reason}`)
  } finally {
    try {
      await stopRunGroups()
      snapshotRun()
      const statsFile = join(paths.logsDir, 'helper-stats.jsonl')
      if (existsSync(statsFile)) {
        try {
          const rawStats = readFileSync(statsFile, 'utf8')
          for (const line of rawStats.split('\n')) {
            const trimmed = line.trim()
            if (trimmed === '') {
              continue
            }
            const parsedStat = parseUnknown(HelperStatRecordSchema, JSON.parse(trimmed))
            if (parsedStat.isOk()) {
              journeyHelperSpawns += parsedStat.unwrap().spawns
              appendFileSync(
                join(options.outDir, 'helper-stats.jsonl'),
                `${JSON.stringify({ run: runId, recipe, ...parsedStat.unwrap() })}\n`,
              )
            }
          }
        } catch {
          void statsFile
        }
      }
      for (const [pid, starts] of tracked.pidStarts.entries()) {
        for (const startedAt of starts) {
          recordPidStart(allPids, pid, startedAt)
        }
      }
      for (const port of tracked.ports) {
        allPorts.add(port)
      }
      if (abortRef.aborted) {
        log('Aborted; deferring final cleanup to signal shutdown path')
      } else {
        let cleanOk = false
        const usePublicCliCleanup =
          phase === 'shutdown' ||
          recipe === 'unconfirmed-stop' ||
          recipe === 'stale-process' ||
          recipe === 'quarantine-cleanup'
        if (usePublicCliCleanup) {
          const cleanRes = await runHelperAsync(['cleanup', '--run', runId], {
            timeoutMs: 120_000,
            log,
            onSpawn,
          })
          log(
            `cleanup CLI exit=${String(cleanRes.code)}\n${cleanRes.stdout.trim()}${cleanRes.stderr.trim() === '' ? '' : `\n${cleanRes.stderr.trim()}`}`,
          )
          cleanOk = !cleanRes.timedOut && cleanRes.code === 0
        } else {
          const summary = await cleanupRunResources(paths, { log })
          cleanOk = summary.ok
          if (!summary.ok) {
            log(`cleanupRunResources errors: ${summary.errors.join('; ')}`)
          }
        }
        const audit = auditPerRunCleanup(
          runId,
          [...tracked.recordedProcesses.values()],
          [...tracked.leaderPids],
          [...tracked.ports],
        )
        log(audit.detail)
        cleanupClean = cleanOk && audit.clean
        if (!cleanupClean) {
          result = 'Failed'
          reason = `${reason}${reason === '' ? '' : '; '}cleanup failed: ${audit.detail}`
        }
      }
    } catch (cleanupError) {
      cleanupClean = false
      result = 'Failed'
      const msg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      reason = `${reason}${reason === '' ? '' : '; '}cleanup threw: ${msg}`
      log(`CLEANUP EXCEPTION: ${msg}`)
    }
  }

  const buildTreeMatch =
    tracked.seenBuildTrees.size === 0 || [...tracked.seenBuildTrees].every((tree) => tree === expectedCodeTree)
  if (!buildTreeMatch) {
    result = 'Failed'
    reason = `${reason}${reason === '' ? '' : '; '}run build.tree diverged: [${[...tracked.seenBuildTrees].join(',')}] != ${expectedCodeTree}`
  }

  const endMs = Date.now()
  const durationMs = endMs - t0
  const headroomMs = Math.max(0, runWatchdogMs - durationMs)
  const headroomPct = runWatchdogMs > 0 ? Number((((runWatchdogMs - durationMs) / runWatchdogMs) * 100).toFixed(1)) : 0
  const hostStall = stallProbe?.overlaps(t0, endMs) === true
  const provisionalEntry: RunLedgerEntry = {
    run: runId,
    recipe,
    variant,
    phase,
    lane,
    result,
    reason,
    durationMs,
    budgetMs: runWatchdogMs,
    headroomMs,
    headroomPct,
    doctorPassed,
    evidenceExists: false,
    cleanupClean,
    logFileExists: existsSync(logFile) && statSync(logFile).size > 0,
    buildTreeMatch,
    spawns: journeyHelperSpawns,
    loadAvg1m,
    logFile,
    time: utcNow(),
  }
  if (hostStall) {
    provisionalEntry.hostStall = true
  }
  const evidenceCheck = verifyRunEvidence(provisionalEntry, mappedSet)
  provisionalEntry.evidenceExists = evidenceCheck.ok
  if (!evidenceCheck.ok && result === 'Verified') {
    provisionalEntry.result = 'Failed'
    provisionalEntry.reason = `Evidence verification failed: ${evidenceCheck.detail}`
  }
  if (MANUAL_CLI_TRANSCRIPT_RECIPES.has(recipe)) {
    const transcriptCheck = existsSync(logFile)
      ? verifyManualCliTranscript(recipe, readFileSync(logFile, 'utf8'))
      : { ok: false, missing: ['missing log file'] }
    provisionalEntry.manualCliTranscriptOk = transcriptCheck.ok
    if (!transcriptCheck.ok && provisionalEntry.result === 'Verified') {
      provisionalEntry.result = 'Failed'
      provisionalEntry.reason = `Manual CLI transcript verification failed: missing ${transcriptCheck.missing.join(', ')}`
    }
  }
  if (smokeClean !== undefined) {
    provisionalEntry.smokeClean = smokeClean
  }
  if (releaseTraceOk !== undefined) {
    provisionalEntry.releaseTraceOk = releaseTraceOk
  }
  if (retryState.retried) {
    provisionalEntry.retried = true
    if (retryState.retryNote !== undefined) {
      provisionalEntry.retryNote = retryState.retryNote
    }
  }
  appendFileSync(join(options.outDir, 'results.jsonl'), `${JSON.stringify(provisionalEntry)}\n`)
  console.log(
    `[${lane.padEnd(8)}] ${runId} ${recipe} (${variant}) -> ${provisionalEntry.result} (${(provisionalEntry.durationMs / 1000).toFixed(1)}s)${provisionalEntry.reason === '' ? '' : ` — ${provisionalEntry.reason.slice(0, 120)}`}`,
  )
  return provisionalEntry
}

async function runLanePool(
  lane: RoundLane,
  items: readonly PlannedRun[],
  concurrency: number,
  options: RoundOptions,
  appBundle: string,
  expectedCodeTree: string,
  startedRunIds: Set<string>,
  allPorts: Set<number>,
  allPids: RecordedPidStarts,
  abortRef: { aborted: boolean },
  tracker: ChildTracker,
  mappedSet: ReadonlySet<string>,
  stallProbe?: StallProbe,
  dockerSemaphore?: SlotSemaphore,
  journeySemaphore?: SlotSemaphore,
): Promise<RunLedgerEntry[]> {
  const queue = [...items].sort((a, b) => b.priority - a.priority || a.index - b.index)
  const results: RunLedgerEntry[] = []
  let cursor = 0
  const workerCount = Math.max(1, Math.min(concurrency, queue.length))

  const logBrowserClose = (line: string): void => {
    appendFileSync(join(options.outDir, 'browser-close.log'), `${utcNow()} [${lane}] ${line}\n`)
  }
  const isWorkerAborted = (): boolean => abortRef.aborted
  const runWorker = async (): Promise<void> => {
    if (isWorkerAborted()) {
      return
    }
    const managedBrowser = lane === 'electron' ? undefined : await launchManagedChromium()
    const sharedBrowser = managedBrowser?.browser
    if (managedBrowser !== undefined) {
      if (isWorkerAborted()) {
        await closeBrowserBounded(managedBrowser, { log: logBrowserClose })
        return
      }
      tracker.onBrowser(managedBrowser.browser, managedBrowser)
    }
    try {
      for (;;) {
        if (isWorkerAborted()) {
          return
        }
        const index = cursor
        cursor += 1
        const item = queue[index]
        if (item === undefined) {
          return
        }
        const admission = await awaitLaneAdmission(stallProbe, isWorkerAborted, 60_000)
        if (admission.aborted) {
          return
        }
        let releaseDockerSlot: (() => void) | null = null
        let releaseJourneySlot: (() => void) | null = null
        if (dockerSemaphore !== undefined && usesDockerEmulator(item)) {
          releaseDockerSlot = await dockerSemaphore.acquire(isWorkerAborted)
          if (releaseDockerSlot === null) {
            return
          }
        }
        if (journeySemaphore !== undefined) {
          releaseJourneySlot = await journeySemaphore.acquire(isWorkerAborted)
          if (releaseJourneySlot === null) {
            releaseDockerSlot?.()
            return
          }
        }
        try {
          const entry = await executePlannedRun(
            item,
            options,
            appBundle,
            expectedCodeTree,
            sharedBrowser,
            startedRunIds,
            allPorts,
            allPids,
            abortRef,
            tracker,
            mappedSet,
            stallProbe,
            admission.heldMs,
          )
          results.push(entry)
        } catch (error) {
          const logFile = join(options.outDir, `w${item.index}.log`)
          const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
          appendFileSync(logFile, `${utcNow()} WORKER CRASH: ${message}\n`)
          const failedEntry: RunLedgerEntry = {
            run: item.runId,
            recipe: item.recipe,
            variant: item.variant,
            phase: item.phase,
            lane: item.lane,
            result: 'Failed',
            reason: `Worker crash: ${message}`,
            durationMs: 0,
            doctorPassed: false,
            evidenceExists: false,
            cleanupClean: false,
            logFileExists: existsSync(logFile) && statSync(logFile).size > 0,
            buildTreeMatch: false,
            logFile,
            time: utcNow(),
          }
          appendFileSync(join(options.outDir, 'results.jsonl'), `${JSON.stringify(failedEntry)}\n`)
          results.push(failedEntry)
        } finally {
          releaseJourneySlot?.()
          releaseDockerSlot?.()
        }
      }
    } finally {
      if (managedBrowser !== undefined) {
        await closeBrowserBounded(managedBrowser, { log: logBrowserClose })
        tracker.onBrowserClosed(managedBrowser.browser)
      }
    }
  }

  if (queue.length === 0) {
    return results
  }
  await Promise.all(Array.from({ length: workerCount }, async () => runWorker()))
  return results
}

const REPO_TOOL_PATTERN =
  /tools\/verify\/(?:launch|doctor|fakes|smoke|emulator|seed|cleanup)\.ts|verify-output\/\.helpers\/[^/\s]+\/(?:launch|seed|doctor|query|fault|evidence|cleanup|smoke|emulator)\.mjs|(?:ledger|trezor)-bridge-daemon\.ts|vitest.*tools\/verify|speculos/

export interface AuditProcessInfo {
  ppid: number
  pgid: number
  lstart: string
  cmd: string
}

const PS_AUDIT_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/

export function isRecordedProcessIdentity(
  pid: number,
  pgid: number,
  lstart: string,
  recordedPids: ReadonlyRecordedPidStarts,
  byPid: ReadonlyMap<number, Pick<AuditProcessInfo, 'lstart'>>,
): boolean {
  const pidStarts = recordedPids.get(pid)
  if (pidStarts?.has(lstart) === true) {
    return true
  }
  const leaderStarts = recordedPids.get(pgid)
  if (leaderStarts === undefined || leaderStarts.size === 0) {
    return false
  }
  const leaderInfo = byPid.get(pgid)
  return leaderInfo === undefined || leaderStarts.has(leaderInfo.lstart)
}

export function isLeftoverRoundProcess(
  cmd: string,
  pid: number,
  pgid: number,
  lstart: string,
  prefix: string,
  recordedPids: ReadonlyRecordedPidStarts,
  byPid: ReadonlyMap<number, Pick<AuditProcessInfo, 'lstart'>>,
  repoRoot: string = REPO_ROOT,
): boolean {
  const prefixPattern = new RegExp(`\\b${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-w\\d+\\b`)
  const belongsToThisRepo = cmd.includes(repoRoot) || prefixPattern.test(cmd)
  const isYes = /(?:^|\/)yes(?:\s|$)/.test(cmd.trim())
  const isRecorded = isRecordedProcessIdentity(pid, pgid, lstart, recordedPids, byPid)
  return prefixPattern.test(cmd) || isYes || isRecorded || (belongsToThisRepo && REPO_TOOL_PATTERN.test(cmd))
}

export function isOwnedRoundListener(
  pid: number,
  prefix: string,
  recordedPids: ReadonlyRecordedPidStarts,
  byPid: ReadonlyMap<number, AuditProcessInfo>,
  repoRoot: string = REPO_ROOT,
): boolean {
  const info = byPid.get(pid)
  if (info === undefined) {
    return false
  }
  const prefixPattern = new RegExp(`\\b${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-w\\d+\\b`)
  return (
    isRecordedProcessIdentity(pid, info.pgid, info.lstart, recordedPids, byPid) ||
    prefixPattern.test(info.cmd) ||
    info.cmd.includes(repoRoot)
  )
}

export function auditGlobalLeftovers(
  prefix: string,
  startedRunIds: ReadonlySet<string>,
  allPorts: ReadonlySet<number>,
  allPids: ReadonlyRecordedPidStarts,
): LeftoversAuditResult {
  const auditErrors: string[] = []
  const scratchRemaining: string[] = []
  for (const runId of startedRunIds) {
    const dir = runPaths(runId).runDir
    if (existsSync(dir)) {
      scratchRemaining.push(dir)
    }
  }

  const psRes = runCommandResult('ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,command='], {
    env: ChildEnv.with({ TZ: 'UTC', LC_ALL: 'C' }),
    timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
  })
  const byPid = new Map<number, AuditProcessInfo>()
  if (psRes.error !== null || psRes.status !== 0) {
    auditErrors.push(`ps failed (status=${String(psRes.status)}): ${psRes.error ?? psRes.stderr.trim()}`)
  } else {
    for (const line of psRes.stdout.split('\n')) {
      const match = PS_AUDIT_LINE.exec(line)
      if (
        match?.[1] !== undefined &&
        match[2] !== undefined &&
        match[3] !== undefined &&
        match[4] !== undefined &&
        match[5] !== undefined
      ) {
        byPid.set(Number(match[1]), {
          ppid: Number(match[2]),
          pgid: Number(match[3]),
          lstart: match[4].trim(),
          cmd: match[5],
        })
      }
    }
  }
  const skipPids = new Set<number>([process.pid])
  let cur = process.pid
  while (byPid.has(cur) && cur > 1) {
    const parent = byPid.get(cur)?.ppid ?? 0
    if (parent <= 1 || skipPids.has(parent)) {
      break
    }
    skipPids.add(parent)
    cur = parent
  }

  const roundProcesses: string[] = []
  for (const [pid, info] of byPid.entries()) {
    if (skipPids.has(pid)) {
      continue
    }
    if (isLeftoverRoundProcess(info.cmd, pid, info.pgid, info.lstart, prefix, allPids, byPid, REPO_ROOT)) {
      roundProcesses.push(`PID ${pid} (PGID ${info.pgid}): ${info.cmd.slice(0, 140)}`)
    }
  }

  const containerAudit = listBccVerifyContainers('bcc-verify')
  if (containerAudit.error !== null) {
    auditErrors.push(containerAudit.error)
  }

  const listenersResult = strictListeningPidsByPort(AUDIT_COMMAND_TIMEOUT_MS)
  const roundListeners: string[] = []
  if (listenersResult.isErr()) {
    auditErrors.push(listenersResult.unwrapErr())
  } else {
    const listenersByPort = listenersResult.unwrap()
    for (const port of allPorts) {
      const holders = listenersByPort.get(port) ?? []
      for (const pid of holders) {
        if (isOwnedRoundListener(pid, prefix, allPids, byPid, REPO_ROOT)) {
          const info = byPid.get(pid)
          roundListeners.push(`port ${port} PID ${pid} (${info?.cmd.slice(0, 80) ?? 'unknown'})`)
        }
      }
    }
  }

  return {
    scratchRemaining,
    roundProcesses,
    containers: containerAudit.containers,
    roundListeners,
    auditErrors,
    checkedPorts: allPorts.size,
    checkedPids: allPids.size,
  }
}

function acquireRoundLock(lockDir: string): () => void {
  const result = tryAcquireLock(lockDir, { identify: processIdentity })
  if (!result.acquired) {
    throw new RoundUsageError(`Lock already held at ${lockDir} (PID ${result.holder.pid} on ${result.holder.hostname})`)
  }
  return result.release
}

export interface RoundLockPaths {
  prefixLockDir: string
  outLockDir: string
}

export function roundLockPaths(prefix: string, outDir: string): RoundLockPaths {
  const outHash = createHash('sha256').update(resolve(outDir)).digest('hex').slice(0, 16)
  return {
    prefixLockDir: join(roundLocksDir(), `${prefix}.lock`),
    outLockDir: join(roundLocksDir(), `out-${outHash}.lock`),
  }
}

interface DiskLedgerResult {
  entries: RunLedgerEntry[]
  errors: string[]
}

function readLedgerFromDisk(resultsPath: string, mappedSet: ReadonlySet<string>): DiskLedgerResult {
  const entries: RunLedgerEntry[] = []
  const errors: string[] = []
  if (!existsSync(resultsPath)) {
    return { entries, errors: [`Missing results ledger at ${resultsPath}`] }
  }
  const lines = readFileSync(resultsPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  for (const [index, line] of lines.entries()) {
    try {
      const parsed = parseUnknown(RunLedgerEntrySchema, JSON.parse(line))
      if (parsed.isErr()) {
        errors.push(`Invalid results.jsonl line ${index + 1}`)
        continue
      }
      const entry = parsed.unwrap()
      entry.logFileExists = existsSync(entry.logFile) && statSync(entry.logFile).size > 0
      const evidenceCheck = verifyRunEvidence(entry, mappedSet)
      entry.evidenceExists = evidenceCheck.ok
      if (MANUAL_CLI_TRANSCRIPT_RECIPES.has(entry.recipe)) {
        const transcriptCheck = entry.logFileExists
          ? verifyManualCliTranscript(entry.recipe, readFileSync(entry.logFile, 'utf8'))
          : { ok: false, missing: ['missing log file'] }
        entry.manualCliTranscriptOk = transcriptCheck.ok
      }
      entries.push(entry)
    } catch (error) {
      errors.push(
        `Malformed JSON on results.jsonl line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  entries.sort((a, b) => {
    const numA = Number(a.run.split('-w').pop() ?? '0')
    const numB = Number(b.run.split('-w').pop() ?? '0')
    return numA - numB
  })
  return { entries, errors }
}

function buildFlagsSummary(options: RoundOptions): string {
  const parts: string[] = [`--prefix ${options.prefix}`]
  if (options.onlyRecipes !== undefined && options.onlyRecipes.length > 0) {
    parts.push(`--only ${options.onlyRecipes.join(',')}`)
  }
  if (options.skipGates === true) {
    parts.push('--skip-gates')
  }
  if (options.allowPartial === true) {
    parts.push('--allow-partial')
  }
  if (options.enforceNoProdDiff === true) {
    parts.push('--require-no-prod-diff')
  }
  if (options.injectFailRecipe !== undefined) {
    parts.push(`--inject-fail-recipe ${options.injectFailRecipe}`)
  }
  if (options.injectStampChange === true) {
    parts.push('--inject-stamp-change')
  }
  if (options.injectLeakedProcess === true) {
    parts.push('--inject-leaked-process')
  }
  if (options.injectWatchdogMs !== undefined) {
    parts.push(`--inject-watchdog-ms ${options.injectWatchdogMs}`)
  }
  return parts.join(' ')
}

interface PersistedLedgerCounts {
  ledgerCount: number
  verifiedCount: number
  failedCount: number
}

function readPersistedLedgerCounts(outDir: string, mappedSet: ReadonlySet<string>): PersistedLedgerCounts {
  const resultsPath = join(outDir, 'results.jsonl')
  if (!existsSync(resultsPath)) {
    return { ledgerCount: 0, verifiedCount: 0, failedCount: 0 }
  }
  const disk = readLedgerFromDisk(resultsPath, mappedSet)
  return {
    ledgerCount: disk.entries.length,
    verifiedCount: disk.entries.filter((entry) => entry.result === 'Verified').length,
    failedCount: disk.entries.filter((entry) => entry.result === 'Failed').length,
  }
}

function safeRoundStamp(): RoundTreeStamp {
  try {
    return roundTreeStamp()
  } catch {
    return { commit: 'unavailable', tree: 'unavailable', dirty: true, status: '' }
  }
}

function safeCodeBuildStamp(): RunState['build'] {
  try {
    return buildStamp()
  } catch {
    return { commit: 'unavailable', tree: 'unavailable', dirty: true }
  }
}

export async function runElectronLaneWithTrailingSmokes<T>(options: {
  otherItems: readonly PlannedRun[]
  smokeItems: readonly PlannedRun[]
  electronConcurrency: number
  isAborted: () => boolean
  runPool: (items: readonly PlannedRun[], concurrency: number) => Promise<T[]>
  onSmokesEnd?: (durationMs: number, startedAt: string, finishedAt: string) => void
}): Promise<{ otherResults: T[]; smokeResults: T[] }> {
  const otherResults = await options.runPool(options.otherItems, options.electronConcurrency)
  if (options.smokeItems.length === 0 || options.isAborted()) {
    return { otherResults, smokeResults: [] }
  }
  const orderedSmokes = [...options.smokeItems].sort((a, b) => a.index - b.index)
  const smokeStart = utcNow()
  const smokeT0 = Date.now()
  const smokeResults = await options.runPool(orderedSmokes, 1)
  options.onSmokesEnd?.(Date.now() - smokeT0, smokeStart, utcNow())
  return { otherResults, smokeResults }
}

export async function runVerificationRound(options: RoundOptions): Promise<{
  summary: RoundSummary
  parity: RoundParityReport
}> {
  const mappedRecipes = loadMappedRecipeIds()
  const mappedSet = new Set(mappedRecipes)
  const allPlanned = buildRoundPlan(options.prefix, mappedRecipes)
  const knownRecipes = new Set(allPlanned.map((item) => item.recipe))

  const hasInjection =
    options.injectFailRecipe !== undefined ||
    options.injectStampChange === true ||
    options.injectLeakedProcess === true ||
    options.injectWatchdogMs !== undefined
  if (hasInjection && !verifyAllowInject()) {
    throw new RoundUsageError('Injection flags (--inject-*) require BCC_VERIFY_ALLOW_INJECT=1')
  }
  if (options.injectFailRecipe !== undefined && !knownRecipes.has(options.injectFailRecipe)) {
    throw new RoundUsageError(`Unknown --inject-fail-recipe target: ${options.injectFailRecipe}`)
  }
  if (options.onlyRecipes !== undefined) {
    if (options.onlyRecipes.length === 0) {
      throw new RoundUsageError('--only must name at least one recipe')
    }
    const unknown = options.onlyRecipes.filter((name) => !knownRecipes.has(name))
    if (unknown.length > 0) {
      throw new RoundUsageError(`Unknown --only recipe(s): ${unknown.join(', ')}`)
    }
  }

  if (existsSync(options.outDir) && readdirSync(options.outDir).length > 0) {
    throw new RoundUsageError(`Output directory ${options.outDir} is not empty; pass a fresh --out directory`)
  }

  const selectedPlanned =
    options.onlyRecipes === undefined
      ? allPlanned
      : allPlanned.filter((item) => options.onlyRecipes?.includes(item.recipe) === true)

  for (const planned of selectedPlanned) {
    if (existsSync(runPaths(planned.runId).runDir) || existsSync(join(EVIDENCE_ROOT, planned.runId))) {
      throw new RoundUsageError(`Refusing to reuse existing run ID ${planned.runId}`)
    }
  }

  const partialReasons: string[] = []
  if (options.onlyRecipes !== undefined) {
    partialReasons.push(`--only ${options.onlyRecipes.join(',')}`)
  }
  if (options.skipGates === true) {
    partialReasons.push('--skip-gates')
  }
  if (hasInjection) {
    partialReasons.push('diagnostic --inject-* active')
  }
  const trezorConcurrency = options.trezorConcurrency ?? DEFAULT_TREZOR_CONCURRENCY
  if (
    options.webConcurrency > 4 ||
    options.ledgerConcurrency > 2 ||
    trezorConcurrency > DEFAULT_TREZOR_CONCURRENCY ||
    options.electronConcurrency > 2
  ) {
    partialReasons.push(
      `concurrency above defaults (web=${options.webConcurrency}, ledger=${options.ledgerConcurrency}, trezor=${trezorConcurrency}, electron=${options.electronConcurrency})`,
    )
  }
  if (options.allowPartial === true && partialReasons.length === 0) {
    partialReasons.push('--allow-partial')
  }
  const fullRound = partialReasons.length === 0

  if (fullRound && isMacScreenLocked()) {
    throw new RoundUsageError(
      'macOS GUI session is locked (CGSSessionScreenIsLocked=true); unlock the display before running a full verification round so desktop-shell window hide/restore checks can execute.',
    )
  }

  const summaryOptions: RoundSummaryOptions = {
    webConcurrency: options.webConcurrency,
    ledgerConcurrency: options.ledgerConcurrency,
    trezorConcurrency,
    electronConcurrency: options.electronConcurrency,
    onlyRecipes: options.onlyRecipes,
    skipGates: options.skipGates === true,
    enforceNoProdDiff: options.enforceNoProdDiff === true,
    allowPartial: options.allowPartial === true,
    compareBaselinePath: options.compareBaselinePath,
    hasInjectFlags: hasInjection,
  }

  const roundStartMs = Date.now()
  const roundStartedAt = utcNow()
  const { prefixLockDir, outLockDir } = roundLockPaths(options.prefix, options.outDir)
  const releaseOutLock = acquireRoundLock(outLockDir)
  let releasePrefixLock: (() => void) | null = null
  try {
    releasePrefixLock = acquireRoundLock(prefixLockDir)
  } catch (error) {
    releaseOutLock()
    throw error
  }

  const releaseLocks = (): void => {
    releasePrefixLock?.()
    releasePrefixLock = null
    releaseOutLock()
  }

  const phaseTimings: PhaseTiming[] = []
  const startedRunIds = new Set<string>()
  const allPorts = new Set<number>()
  const allPids: RecordedPidStarts = new Map()
  const activeGroups = new Map<number, RecordedProcess>()
  const activeBrowsers = new Map<Browser, CloseableBrowser>()
  const abortRef: AbortState = { aborted: false }
  const isAborted = (): boolean => abortRef.aborted
  let leakedRecorded: RecordedProcess | null = null
  let caffeinateRecorded: RecordedProcess | null = null
  let signalHandled = false
  const signalState: SignalShutdownState = { promise: null }
  const activeSignalShutdown = (): Promise<never> | null => signalState.promise
  const liveStage: LiveStageState = createLiveStageState()
  let activeDockerSemaphore: SlotSemaphore | null = null
  let activeJourneySemaphore: SlotSemaphore | null = null

  const tracker: ChildTracker = {
    track: (child, name) => {
      const pid = child.pid
      if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return
      }
      const startedAt = processStartTime(pid)
      if (startedAt === null) {
        return
      }
      activeGroups.set(pid, { name, pid, startedAt })
      child.once('close', () => {
        activeGroups.delete(pid)
      })
    },
    onBrowser: (browser, handle) => {
      activeBrowsers.set(
        browser,
        handle ?? {
          close: async () => browser.close(),
          pid: null,
        },
      )
    },
    onBrowserClosed: (browser) => {
      activeBrowsers.delete(browser)
    },
  }

  const stopCaffeinate = async (): Promise<void> => {
    if (caffeinateRecorded !== null) {
      const target = caffeinateRecorded
      caffeinateRecorded = null
      await stopRecordedGroups([target], stopProcess, { confirmMs: 500 }).catch(() => {})
    }
  }

  const terminateActiveResources = async (): Promise<void> => {
    await stopLiveStageCleanly(liveStage)
    if (leakedRecorded !== null) {
      activeGroups.set(leakedRecorded.pid, leakedRecorded)
      leakedRecorded = null
    }
    for (let pass = 0; pass < 2; pass += 1) {
      const groups = [...activeGroups.values()]
      activeGroups.clear()
      if (groups.length > 0) {
        await stopRecordedGroups(groups, stopProcess, { confirmMs: 1_500 }).catch(() => {})
      }
      await Promise.all(
        [...activeBrowsers.values()].map(async (browserHandle) =>
          closeBrowserBounded(browserHandle, {
            log: (line) => {
              appendFileSync(join(options.outDir, 'browser-close.log'), `${utcNow()} [abort] ${line}\n`)
            },
          }),
        ),
      )
      activeBrowsers.clear()
      if (activeGroups.size === 0 && activeBrowsers.size === 0) {
        break
      }
    }
    await Promise.all(
      [...startedRunIds].map(async (runId) => {
        await cleanupRunResources(runPaths(runId)).catch(() => {})
      }),
    )
    await stopCaffeinate()
  }

  const gates: GateOutcome[] = []
  const unitPasses: UnitPassOutcome[] = []
  let live: LiveSuiteOutcome | null = null
  let packageBuild: PackageBuildOutcome | null = null
  let startRoundStamp: RoundTreeStamp = {
    commit: 'unavailable',
    tree: 'unavailable',
    dirty: true,
    status: '',
  }
  let startCodeBuild: RunState['build'] = {
    commit: 'unavailable',
    tree: 'unavailable',
    dirty: true,
  }
  let prodDiffStart: ScopedProdDiffResult = { files: [], error: null }

  const liveOutcomeFromStage = (): LiveSuiteOutcome | null => {
    if (live !== null) {
      return live
    }
    if (!liveStage.started) {
      return null
    }
    const td = liveStage.teardownResult
    return {
      exitCode: null,
      durationMs: Math.max(0, Date.now() - liveStage.startedAtMs),
      passed: 0,
      failed: 0,
      skipped: 0,
      afterLiveContainers: td?.afterLiveContainers ?? [],
      afterLiveAuditError: td?.afterLiveAuditError ?? liveStage.baselineAuditError,
      preservedTmpRoot: td?.preservedTmpRoot ?? liveStage.tmpRoot,
      cleanupSucceeded: td?.cleanupSucceeded ?? false,
      cleanupErrors: td?.cleanupErrors ?? [],
      logFile: liveStage.logFile,
      jsonFile: liveStage.jsonFile,
    }
  }

  const onSignal = (signal: NodeJS.Signals): void => {
    if (signalHandled) {
      return
    }
    signalHandled = true
    abortRef.aborted = true
    activeDockerSemaphore?.cancelWaiters()
    activeJourneySemaphore?.cancelWaiters()
    console.error(`Round interrupted (${signal}); stopping active children and cleaning up started runs...`)
    signalState.promise = (async (): Promise<never> => {
      try {
        await terminateActiveResources()
        mkdirSync(options.outDir, { recursive: true })
        const leftovers = auditGlobalLeftovers(options.prefix, startedRunIds, allPorts, allPids)
        if (liveStage.teardownResult !== null) {
          for (const err of liveStage.teardownResult.auditErrors) {
            if (!leftovers.auditErrors.includes(err)) {
              leftovers.auditErrors.push(err)
            }
          }
        }
        const finishedAt = utcNow()
        const endRoundStamp = safeRoundStamp()
        const endCodeBuild = safeCodeBuildStamp()
        const counts = readPersistedLedgerCounts(options.outDir, mappedSet)
        const summary: RoundSummary = {
          prefix: options.prefix,
          outDir: options.outDir,
          ok: false,
          fullRound,
          verdict: 'INTERRUPTED',
          partialReasons,
          options: summaryOptions,
          wallTimeMs: Date.now() - roundStartMs,
          startedAt: roundStartedAt,
          finishedAt,
          phaseTimings,
          gates,
          unitPasses,
          live: liveOutcomeFromStage(),
          packageBuild,
          ledgerCount: counts.ledgerCount,
          verifiedCount: counts.verifiedCount,
          failedCount: counts.failedCount,
          leftovers,
          stamps: {
            startCommit: startRoundStamp.commit,
            startTree: startRoundStamp.tree,
            endCommit: endRoundStamp.commit,
            endTree: endRoundStamp.tree,
            startCodeTree: startCodeBuild.tree,
            endCodeTree: endCodeBuild.tree,
            startStatus: startRoundStamp.status,
            endStatus: endRoundStamp.status,
            prodDiffFiles: prodDiffStart.files,
            prodDiffError: prodDiffStart.error,
            runBuildTreeMismatches: [],
          },
          parityFailures: [`Interrupted by ${signal}`],
          pendingCoverage: [],
        }
        writeFileSync(join(options.outDir, 'round-summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
        writeFileSync(
          join(options.outDir, 'leftovers.log'),
          `${finishedAt}\nInterrupted by ${signal}\nScratch remaining: [${leftovers.scratchRemaining.join(', ')}]\nRound processes remaining: [${leftovers.roundProcesses.join(', ')}]\nbcc-verify containers remaining: [${leftovers.containers.join(', ')}]\nRound listeners remaining: [${leftovers.roundListeners.join(', ')}]\nObserver errors: [${leftovers.auditErrors.join('; ')}]\n`,
        )
      } catch {
        void signal
      } finally {
        releaseLocks()
        process.exit(signal === 'SIGINT' ? 130 : 143)
      }
    })()
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  let decoyServer: TcpServer | null = null
  let decoyBound = false
  let decoyConnections: number | undefined
  let decoyNote: string | undefined

  const closeDecoy = async (): Promise<void> => {
    if (decoyServer === null) {
      return
    }
    const server = decoyServer
    decoyServer = null
    await new Promise<void>((done) => {
      server.close(() => {
        done()
      })
    })
  }

  try {
    if (existsSync(options.outDir) && readdirSync(options.outDir).length > 0) {
      throw new RoundUsageError(`Output directory ${options.outDir} is not empty; pass a fresh --out directory`)
    }
    for (const planned of selectedPlanned) {
      if (existsSync(runPaths(planned.runId).runDir) || existsSync(join(EVIDENCE_ROOT, planned.runId))) {
        throw new RoundUsageError(`Refusing to reuse existing run ID ${planned.runId}`)
      }
    }
    mkdirSync(options.outDir, { recursive: true })

    try {
      const candidate = createTcpServer((socket) => {
        decoyConnections = (decoyConnections ?? 0) + 1
        socket.destroy()
      })
      await new Promise<void>((resolveBind, rejectBind) => {
        candidate.once('error', rejectBind)
        candidate.listen(21_335, '127.0.0.1', () => {
          candidate.off('error', rejectBind)
          resolveBind()
        })
      })
      decoyServer = candidate
      decoyBound = true
      decoyConnections = 0
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String(err.code) : 'unknown'
      decoyBound = false
      decoyConnections = undefined
      decoyNote = `port 21335 unavailable (${code}): quit Trezor Suite Desktop and rerun`
    }

    if (process.platform === 'darwin') {
      try {
        const caff = spawnDetached('caffeinate', ['-d', '-i', '-w', String(process.pid)], {
          env: ChildEnv.with(),
          stdio: 'ignore',
        })
        if (caff.pid !== undefined && caff.exitCode === null && caff.signalCode === null) {
          const startedAt = processStartTime(caff.pid)
          if (startedAt !== null) {
            caffeinateRecorded = { name: 'caffeinate', pid: caff.pid, startedAt }
          }
        }
      } catch {
        caffeinateRecorded = null
      }
    }

    startRoundStamp = roundTreeStamp()
    startCodeBuild = buildStamp()
    prodDiffStart = readScopedProdDiff()
    writeFileSync(
      join(options.outDir, 'start.log'),
      `${roundStartedAt}\ncommit=${startRoundStamp.commit}\nroundTree=${startRoundStamp.tree}\ncodeTree=${startCodeBuild.tree}\ndirty=${String(startRoundStamp.dirty)}\nprodDiff=${prodDiffStart.error ?? (prodDiffStart.files.join(',') || '(none)')}\n`,
    )
    writeFileSync(join(options.outDir, 'start.status'), startRoundStamp.status)

    const prepareHelperBundles = async (): Promise<void> => {
      try {
        const res = await ensureHelperBundles(startRoundStamp.tree, {
          onSpawn: (child) => {
            tracker.track(child, 'helper-bundle')
          },
        })
        setActiveHelperBundle({ dir: res.bundleDir, stamp: startRoundStamp.tree })
        const pruned = pruneStaleHelperBundles(startRoundStamp.tree)
        appendFileSync(
          join(options.outDir, 'start.log'),
          `helperBundle=${res.bundleDir} hit=${String(res.hit)} durationMs=${res.durationMs} pruned=${pruned}\n`,
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        appendFileSync(join(options.outDir, 'start.log'), `helperBundleError=${detail}\n`)
      }
    }

    if (options.skipGates !== true && !isAborted()) {
      let s1aStart = utcNow()
      let s1aT0 = Date.now()
      const phase1a = await runPhase1aGates({
        ensureDeps: async () => {
          const depsStart = utcNow()
          const depsT0 = Date.now()
          await ensurePackagingDependencies({
            outDir: options.outDir,
            tracker,
            isAborted,
          })
          phaseTimings.push({
            phase: '1a-0. Ensure packaging dependencies',
            durationMs: Date.now() - depsT0,
            startedAt: depsStart,
            finishedAt: utcNow(),
          })
          s1aStart = utcNow()
          s1aT0 = Date.now()
        },
        isAborted,
        runFormat: async () => runGate('format', 'corepack', ['pnpm', 'format:check'], options.outDir, tracker),
        runOxlint: async () =>
          runGate(
            'oxlint',
            'corepack',
            ['pnpm', 'exec', 'oxlint', '--deny-warnings', 'tools/verify'],
            options.outDir,
            tracker,
          ),
        runLint: async () =>
          runGate('lint', 'corepack', ['pnpm', 'lint'], options.outDir, tracker, { TURBO_FORCE: 'true' }),
        runCheck: async () => runGate('check', 'corepack', ['pnpm', 'check'], options.outDir, tracker),
        runRoutes: async () =>
          runGate(
            'routes',
            'corepack',
            ['pnpm', 'exec', 'vitest', 'run', '--root', 'apps/control-center', 'src/routes.test.tsx'],
            options.outDir,
            tracker,
          ),
        warmWebCache: async () => warmWebBuildCache(options.outDir, startCodeBuild, tracker),
        prepareHelpers: async () => prepareHelperBundles(),
      })
      if (phase1a !== null) {
        const [format, oxlint, lint, check, routes] = phase1a
        gates.push(format, oxlint, lint, check, routes)
        phaseTimings.push({
          phase: '1a. Parallel gates + web cache warm',
          durationMs: Date.now() - s1aT0,
          startedAt: s1aStart,
          finishedAt: utcNow(),
        })
      }

      if (!isAborted()) {
        const s1bStart = utcNow()
        const s1bT0 = Date.now()
        const testGate = await runGate('test', 'corepack', ['pnpm', 'test'], options.outDir, tracker, {
          TURBO_FORCE: 'true',
          TURBO_CONCURRENCY: '1',
        })
        gates.push(testGate)
        phaseTimings.push({
          phase: '1b. Full repository test gate',
          durationMs: Date.now() - s1bT0,
          startedAt: s1bStart,
          finishedAt: utcNow(),
        })
      }

      if (!isAborted()) {
        const s2Start = utcNow()
        const s2T0 = Date.now()
        for (const pass of [1, 2, 3] as const) {
          if (isAborted()) {
            break
          }
          const res = await runUnitPass(pass, options.outDir, tracker)
          unitPasses.push(res)
        }
        phaseTimings.push({
          phase: '2. tools/verify unit suite (3x incl. 8x yes load)',
          durationMs: Date.now() - s2T0,
          startedAt: s2Start,
          finishedAt: utcNow(),
        })
      }

      if (!isAborted()) {
        const s3Start = utcNow()
        const s3T0 = Date.now()
        const [liveOutcome, pkgOutcome] = await Promise.all([
          runLiveSpeculos(options.outDir, liveStage),
          runDesktopPackageBuild(options.outDir, tracker),
        ])
        live = liveOutcome
        packageBuild = pkgOutcome
        phaseTimings.push({
          phase: '3. Sharded live Speculos Docker + desktop package build',
          durationMs: Date.now() - s3T0,
          startedAt: s3Start,
          finishedAt: utcNow(),
        })
      }
    } else if (!isAborted()) {
      await Promise.all([warmWebBuildCache(options.outDir, startCodeBuild, tracker), prepareHelperBundles()])
    }

    const stallProbe = createStallProbe()
    const roundSpawnsBefore = processSpawnCount()
    if (!isAborted()) {
      const s4Start = utcNow()
      const s4T0 = Date.now()
      const appBundle = packageBuild?.appBundle ?? DEFAULT_APP_BUNDLE
      const webItems = selectedPlanned.filter((item) => item.lane === 'web')
      const ledgerItems = selectedPlanned.filter((item) => item.lane === 'ledger')
      const trezorItems = selectedPlanned.filter((item) => item.lane === 'trezor')
      const electronItems = selectedPlanned.filter((item) => item.lane === 'electron')
      const smokeItems = electronItems.filter((item) => item.recipe === 'packaged-smoke')
      const otherElectronItems = electronItems.filter((item) => item.recipe !== 'packaged-smoke')
      let smokePhaseTiming: PhaseTiming | undefined

      const hostCpusForSlots = options.laneCapsInfo?.inputs.cpus ?? Math.max(1, osCpus().length)
      const dockerCpusForSlots = options.laneCapsInfo?.inputs.dockerCpus ?? hostCpusForSlots
      const dockerSlots = dockerEmulatorSlotsFor(dockerCpusForSlots)
      const journeySlots = globalJourneySlotsFor(hostCpusForSlots)
      const dockerSemaphore = createSlotSemaphore(dockerSlots)
      const journeySemaphore = createSlotSemaphore(journeySlots)
      activeDockerSemaphore = dockerSemaphore
      activeJourneySemaphore = journeySemaphore

      stallProbe.start()
      try {
        await Promise.all([
          runLanePool(
            'web',
            webItems,
            options.webConcurrency,
            options,
            appBundle,
            startCodeBuild.tree,
            startedRunIds,
            allPorts,
            allPids,
            abortRef,
            tracker,
            mappedSet,
            stallProbe,
            dockerSemaphore,
            journeySemaphore,
          ),
          runLanePool(
            'ledger',
            ledgerItems,
            options.ledgerConcurrency,
            options,
            appBundle,
            startCodeBuild.tree,
            startedRunIds,
            allPorts,
            allPids,
            abortRef,
            tracker,
            mappedSet,
            stallProbe,
            dockerSemaphore,
            journeySemaphore,
          ),
          runLanePool(
            'trezor',
            trezorItems,
            trezorConcurrency,
            options,
            appBundle,
            startCodeBuild.tree,
            startedRunIds,
            allPorts,
            allPids,
            abortRef,
            tracker,
            mappedSet,
            stallProbe,
            dockerSemaphore,
            journeySemaphore,
          ),
          runElectronLaneWithTrailingSmokes({
            otherItems: otherElectronItems,
            smokeItems,
            electronConcurrency: options.electronConcurrency,
            isAborted,
            runPool: async (items, concurrency) =>
              runLanePool(
                'electron',
                items,
                concurrency,
                options,
                appBundle,
                startCodeBuild.tree,
                startedRunIds,
                allPorts,
                allPids,
                abortRef,
                tracker,
                mappedSet,
                stallProbe,
                dockerSemaphore,
                journeySemaphore,
              ),
            onSmokesEnd: (durationMs, startedAt, finishedAt) => {
              smokePhaseTiming = {
                phase: `4b. Packaged Electron smoke (${smokeItems.length}x sequential in electron lane)`,
                durationMs,
                startedAt,
                finishedAt,
              }
            },
          }),
        ])
        phaseTimings.push({
          phase: `4. Parallel journeys + trailing packaged smokes (${webItems.length + ledgerItems.length + trezorItems.length + electronItems.length} runs: web=${options.webConcurrency}, ledger=${options.ledgerConcurrency}, trezor=${trezorConcurrency}, electron=${options.electronConcurrency}, dockerSlots=${dockerSlots}, journeySlots=${journeySlots})`,
          durationMs: Date.now() - s4T0,
          startedAt: s4Start,
          finishedAt: utcNow(),
        })
        if (smokePhaseTiming !== undefined) {
          phaseTimings.push(smokePhaseTiming)
        }
      } finally {
        journeySemaphore.cancelWaiters()
        activeJourneySemaphore = null
        dockerSemaphore.cancelWaiters()
        activeDockerSemaphore = null
        stallProbe.stop()
      }
    }

    const beforeLeakShutdown = activeSignalShutdown()
    if (beforeLeakShutdown !== null) {
      return await beforeLeakShutdown
    }

    if (!isAborted() && options.injectLeakedProcess === true) {
      const child = spawnDetached('sleep', ['30'], { env: ChildEnv.with(), stdio: 'ignore' })
      if (child.pid !== undefined) {
        const startedAt = processStartTime(child.pid)
        if (startedAt !== null) {
          recordPidStart(allPids, child.pid, startedAt)
          leakedRecorded = { name: 'injected-leak', pid: child.pid, startedAt }
        }
      }
    }

    const beforeStage5Shutdown = activeSignalShutdown()
    if (beforeStage5Shutdown !== null) {
      return await beforeStage5Shutdown
    }

    const s5Start = utcNow()
    const s5T0 = Date.now()
    const diskLedger = readLedgerFromDisk(join(options.outDir, 'results.jsonl'), mappedSet)
    const leftovers = auditGlobalLeftovers(options.prefix, startedRunIds, allPorts, allPids)
    if (diskLedger.errors.length > 0) {
      leftovers.auditErrors.push(...diskLedger.errors)
    }

    const endRoundStamp = roundTreeStamp()
    const endCodeBuild = buildStamp()
    const prodDiffEnd = readScopedProdDiff()
    const runBuildTreeMismatches = diskLedger.entries
      .filter((entry) => entry.buildTreeMatch === false)
      .map((entry) => entry.run)
    const stamps: RoundStampPair = {
      startCommit: startRoundStamp.commit,
      startTree: startRoundStamp.tree,
      endCommit: endRoundStamp.commit,
      endTree: options.injectStampChange === true ? '0000000000000000' : endRoundStamp.tree,
      startCodeTree: startCodeBuild.tree,
      endCodeTree: endCodeBuild.tree,
      startStatus: startRoundStamp.status,
      endStatus: endRoundStamp.status,
      prodDiffFiles: prodDiffEnd.files.length > 0 ? prodDiffEnd.files : prodDiffStart.files,
      prodDiffError: prodDiffEnd.error ?? prodDiffStart.error,
      runBuildTreeMismatches,
    }

    const baselineCounts =
      options.compareBaselinePath !== undefined && existsSync(options.compareBaselinePath)
        ? readBaselineCounts(options.compareBaselinePath)
        : undefined

    const execution: RoundExecutionMeta = {
      fullRound,
      partialReasons,
      flagsSummary: buildFlagsSummary(options),
      concurrency: {
        web: options.webConcurrency,
        ledger: options.ledgerConcurrency,
        trezor: trezorConcurrency,
        electron: options.electronConcurrency,
      },
    }
    leftovers.decoyPort21335Bound = decoyBound
    if (decoyConnections !== undefined) {
      leftovers.decoyPort21335Connections = decoyConnections
    }
    if (decoyNote !== undefined) {
      leftovers.decoyPort21335Note = decoyNote
    }

    const isSelectedScope = options.onlyRecipes !== undefined
    const unselectedRunCount = allPlanned.length - selectedPlanned.length
    const parityInput: Parameters<typeof evaluateRoundParity>[0] = {
      mappedRecipes: isSelectedScope
        ? selectedPlanned.filter((item) => item.phase === 'regression').map((item) => item.recipe)
        : mappedRecipes,
      plannedRuns: isSelectedScope ? selectedPlanned : allPlanned,
      gates,
      unitPasses,
      live,
      packageBuild,
      ledger: diskLedger.entries,
      leftovers,
      stamps,
      execution,
      enforceNoProdDiff: options.enforceNoProdDiff === true,
      skipGateChecks: options.skipGates === true,
      outOfScopeRunCount: unselectedRunCount,
    }
    if (baselineCounts !== undefined) {
      parityInput.baselineCounts = baselineCounts
    }
    const parity = evaluateRoundParity(parityInput)

    phaseTimings.push({
      phase: '5. Global leftovers, tree-stamp & parity audit',
      durationMs: Date.now() - s5T0,
      startedAt: s5Start,
      finishedAt: utcNow(),
    })

    const beforeWriteShutdown = activeSignalShutdown()
    if (beforeWriteShutdown !== null) {
      return await beforeWriteShutdown
    }

    const wallTimeMs = Date.now() - roundStartMs
    const finishedAt = utcNow()
    const totalHelperSpawns = diskLedger.entries.reduce((acc, entry) => acc + (entry.spawns ?? 0), 0)
    const totalRoundSpawns = Math.max(0, processSpawnCount() - roundSpawnsBefore) + totalHelperSpawns
    const spawnsPerSecond = wallTimeMs > 0 ? Number((totalRoundSpawns / (wallTimeMs / 1_000)).toFixed(2)) : 0
    const loadAvgAtJourneyStarts = diskLedger.entries
      .map((entry) => entry.loadAvg1m)
      .filter((value): value is number => value !== undefined)
    const lowHeadroomJourneys: LowHeadroomJourney[] = diskLedger.entries
      .filter((entry) => entry.budgetMs !== undefined && entry.headroomPct !== undefined && entry.headroomPct < 25)
      .map((entry) => ({
        run: entry.run,
        recipe: entry.recipe,
        variant: entry.variant,
        budgetMs: entry.budgetMs ?? 0,
        elapsedMs: entry.durationMs,
        headroomMs: entry.headroomMs ?? 0,
        headroomPct: entry.headroomPct ?? 0,
      }))
    const resolvedLaneCaps: HostLaneCapsInfo =
      options.laneCapsInfo ??
      resolveLaneConcurrency(detectHostLaneCaps(), {
        web: options.webConcurrency,
        ledger: options.ledgerConcurrency,
        trezor: trezorConcurrency,
        electron: options.electronConcurrency,
      })
    const summary: RoundSummary = {
      prefix: options.prefix,
      outDir: options.outDir,
      ok: parity.verdict === 'PASS',
      fullRound,
      verdict: parity.verdict,
      partialReasons,
      options: summaryOptions,
      wallTimeMs,
      startedAt: roundStartedAt,
      finishedAt,
      phaseTimings,
      gates,
      unitPasses,
      live,
      packageBuild,
      ledgerCount: diskLedger.entries.length,
      verifiedCount: diskLedger.entries.filter((entry) => entry.result === 'Verified').length,
      failedCount: diskLedger.entries.filter((entry) => entry.result === 'Failed').length,
      leftovers,
      stamps,
      parityFailures: parity.failures,
      pendingCoverage: parity.pendingCoverage,
      hostStalls: [...stallProbe.intervals()],
      totalHelperSpawns,
      spawnsPerSecond,
      loadAvgAtJourneyStarts,
      lowHeadroomJourneys,
      laneCaps: resolvedLaneCaps,
    }

    writeFileSync(
      join(options.outDir, 'leftovers.log'),
      [
        finishedAt,
        `Start round stamp ${stamps.startCommit.slice(0, 8)}/${stamps.startTree} (code ${stamps.startCodeTree}); end round stamp ${stamps.endCommit.slice(0, 8)}/${stamps.endTree} (code ${stamps.endCodeTree})`,
        `Start/end git status byte-identical: ${String(stamps.startStatus === stamps.endStatus)}`,
        `Per-run build.tree mismatches: [${stamps.runBuildTreeMismatches.join(', ')}]`,
        `Scoped prod diff files: [${stamps.prodDiffFiles.join(', ')}] (error=${stamps.prodDiffError ?? 'none'})`,
        `Scratch remaining: [${leftovers.scratchRemaining.join(', ')}]`,
        `Round processes remaining: [${leftovers.roundProcesses.join(', ')}]`,
        `bcc-verify containers remaining: [${leftovers.containers.join(', ')}]`,
        `Round listeners remaining: [${leftovers.roundListeners.join(', ')}]`,
        `Observer errors: [${leftovers.auditErrors.join('; ')}]`,
        `Checked ports: ${leftovers.checkedPorts}; checked PIDs: ${leftovers.checkedPids}`,
      ].join('\n') + '\n',
    )
    writeFileSync(join(options.outDir, 'parity.md'), parity.markdown)
    writeFileSync(join(options.outDir, 'round-summary.json'), `${JSON.stringify(summary, null, 2)}\n`)

    return { summary, parity }
  } catch (error) {
    const pendingShutdown = activeSignalShutdown()
    if (pendingShutdown !== null) {
      return await pendingShutdown
    }
    abortRef.aborted = true
    if (error instanceof RoundUsageError) {
      throw error
    }
    await terminateActiveResources()
    mkdirSync(options.outDir, { recursive: true })
    const leftovers = auditGlobalLeftovers(options.prefix, startedRunIds, allPorts, allPids)
    if (liveStage.teardownResult !== null) {
      for (const err of liveStage.teardownResult.auditErrors) {
        if (!leftovers.auditErrors.includes(err)) {
          leftovers.auditErrors.push(err)
        }
      }
    }
    const finishedAt = utcNow()
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    const endRoundStamp = safeRoundStamp()
    const endCodeBuild = safeCodeBuildStamp()
    const counts = readPersistedLedgerCounts(options.outDir, mappedSet)
    const crashSummary: RoundSummary = {
      prefix: options.prefix,
      outDir: options.outDir,
      ok: false,
      fullRound,
      verdict: 'CRASHED',
      partialReasons,
      options: summaryOptions,
      wallTimeMs: Date.now() - roundStartMs,
      startedAt: roundStartedAt,
      finishedAt,
      phaseTimings,
      gates,
      unitPasses,
      live: liveOutcomeFromStage(),
      packageBuild,
      ledgerCount: counts.ledgerCount,
      verifiedCount: counts.verifiedCount,
      failedCount: counts.failedCount,
      leftovers,
      stamps: {
        startCommit: startRoundStamp.commit,
        startTree: startRoundStamp.tree,
        endCommit: endRoundStamp.commit,
        endTree: endRoundStamp.tree,
        startCodeTree: startCodeBuild.tree,
        endCodeTree: endCodeBuild.tree,
        startStatus: startRoundStamp.status,
        endStatus: endRoundStamp.status,
        prodDiffFiles: prodDiffStart.files,
        prodDiffError: prodDiffStart.error,
        runBuildTreeMismatches: [],
      },
      parityFailures: [`Round crashed: ${message}`],
      pendingCoverage: [],
    }
    writeFileSync(join(options.outDir, 'round-summary.json'), `${JSON.stringify(crashSummary, null, 2)}\n`)
    throw error
  } finally {
    await closeDecoy().catch(() => {})
    setActiveHelperBundle(undefined)
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    if (leakedRecorded !== null) {
      const target = leakedRecorded
      leakedRecorded = null
      await stopRecordedGroups([target], stopProcess, { confirmMs: 500 }).catch(() => {})
    }
    await stopCaffeinate()
    if (activeSignalShutdown() === null) {
      releaseLocks()
    }
  }
}

export function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 100) / 10
  const mins = Math.floor(totalSec / 60)
  const secs = (totalSec - mins * 60).toFixed(1)
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
}

export function listExistingRoundEvidence(outDir: string): string[] {
  return existsSync(outDir) ? readdirSync(outDir).sort((a, b) => a.localeCompare(b)) : []
}
