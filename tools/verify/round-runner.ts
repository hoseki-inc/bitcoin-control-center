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
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { type Browser, chromium } from 'playwright-core'
import ts from 'typescript'
import { z } from 'zod'
import { RecordSchema } from './evidence-record'
import { type ProcessIdentity, tryAcquireLock } from './lock'
import {
  ChildEnv,
  type ChildProcess,
  runCommandResult,
  runToFileAsync,
  spawnDetached,
  verifyAllowInject,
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
  runQuarantineExercise,
  runStaleProcessExercise,
  runUnconfirmedStopExercise,
} from './round-drivers/recipes-ledger'
import { LEDGER_MAPPED_RECIPES, getStandardDriver, launchSpecForMappedRecipe } from './round-drivers/registry'
import {
  type DockerAuditStatus,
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
  type CleanupSummary,
  type ContainerJournalObservation,
  EVIDENCE_ROOT,
  REPO_ROOT,
  type RecordedProcess,
  type RoundTreeStamp,
  type RunPaths,
  type RunState,
  type StopGroupsResult,
  buildStamp,
  buildStampAsync,
  cleanupRunResources,
  consumePersistedContainerJournals,
  isMacScreenLocked,
  isOurProcess,
  mergeContainerJournalObservations,
  observeRunContainerJournals,
  processGroups,
  processIdentity,
  processStartTime,
  readProcessesFile,
  readRunState,
  roundLocksDir,
  roundTreeStamp,
  runDocker,
  runPaths,
  stopProcess,
  stopRecordedGroups,
  strictListeningPidsByPort,
  wait,
} from './run'
import { prepareSentinelBuild, prepareWebBuild, sentinelEsbuildArgs } from './web-build-cache'

const VITE_BIN = join(REPO_ROOT, 'node_modules/.bin/vite')
const ESBUILD_BIN = join(REPO_ROOT, 'node_modules/.bin/esbuild')
const DEFAULT_APP_BUNDLE = join(REPO_ROOT, 'desktop/release/mac-arm64/Bitcoin Control Center.app')
const STRIKE_TEST_PATH = 'apps/api-sentinel/src/features/exchanges/strike.test.ts'
const PROD_SCOPE_PATHS = ['apps/', 'packages/', 'desktop/src', 'start9/', 'umbrel/'] as const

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
})

const RunLedgerEntrySchema = z.object({
  run: z.string(),
  recipe: z.string(),
  variant: z.string(),
  phase: z.enum(['touched', 'manual', 'failure', 'smoke', 'regression', 'shutdown']),
  lane: z.enum(['web', 'ledger', 'electron']),
  result: z.enum(['Verified', 'Failed']),
  reason: z.string(),
  durationMs: z.number(),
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
  logFile: z.string(),
  time: z.string(),
})

export class RoundUsageError extends Error {
  public constructor(message: string) {
    super(message)
    this.name = 'RoundUsageError'
  }
}

export interface RoundOptions {
  prefix: string
  outDir: string
  webConcurrency: number
  ledgerConcurrency: number
  electronConcurrency: number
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
  electronConcurrency: number
  onlyRecipes?: readonly string[]
  skipGates: boolean
  enforceNoProdDiff: boolean
  allowPartial: boolean
  compareBaselinePath?: string
  hasInjectFlags: boolean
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
  dockerAudit: DockerAuditStatus
  leftovers: LeftoversAuditResult
  stamps: RoundStampPair
  parityFailures: string[]
}

function utcNow(): string {
  return new Date().toISOString()
}

interface ScopedProdDiffResult {
  files: string[]
  error: string | null
}

export function readScopedProdDiff(root = REPO_ROOT): ScopedProdDiffResult {
  const tracked = runCommandResult('git', ['diff', '--name-only', 'origin/main', '--', ...PROD_SCOPE_PATHS], {
    cwd: root,
    env: ChildEnv.with(),
  })
  if (tracked.error !== null || tracked.status !== 0) {
    return {
      files: [],
      error: `git diff origin/main failed (status=${String(tracked.status)}): ${tracked.error ?? tracked.stderr.trim()}`,
    }
  }
  const untracked = runCommandResult('git', ['ls-files', '--others', '--exclude-standard', '--', ...PROD_SCOPE_PATHS], {
    cwd: root,
    env: ChildEnv.with(),
  })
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

export interface ContainerListResult {
  containers: string[]
  error: string | null
  errorCode?: string | null
  exitCode: number | null
}

export interface DockerAuditPolicy {
  allowDockerAbsent: boolean
  sawWorkingDocker: boolean
  journalObservation: ContainerJournalObservation
}

export function computeAllowDockerAbsent(params: {
  fullRound: boolean
  willRunLive: boolean
  selectedPlanned: readonly PlannedRun[]
  platform?: NodeJS.Platform
}): boolean {
  const platform = params.platform ?? process.platform
  return (
    !params.fullRound &&
    platform === 'darwin' &&
    !params.willRunLive &&
    params.selectedPlanned.every((item) => item.lane !== 'ledger')
  )
}

export function createDockerAuditPolicy(params: {
  fullRound: boolean
  willRunLive: boolean
  selectedPlanned: readonly PlannedRun[]
  platform?: NodeJS.Platform
}): DockerAuditPolicy {
  return {
    allowDockerAbsent: computeAllowDockerAbsent(params),
    sawWorkingDocker: false,
    journalObservation: { hadContainerActivity: false, errors: [] },
  }
}

export function recordContainerJournalObservation(
  policy: DockerAuditPolicy | undefined,
  observation: ContainerJournalObservation,
): void {
  if (policy === undefined) {
    return
  }
  policy.journalObservation = mergeContainerJournalObservations(policy.journalObservation, observation)
}

interface ResolvedContainerAudit {
  containers: string[]
  errors: string[]
  dockerAudit: DockerAuditStatus
}

function resolveContainerAudit(
  containerAudit: ContainerListResult,
  policy: DockerAuditPolicy | undefined,
): ResolvedContainerAudit {
  if (containerAudit.error === null) {
    if (policy !== undefined) {
      policy.sawWorkingDocker = true
    }
    return { containers: containerAudit.containers, errors: [], dockerAudit: 'checked' }
  }
  const hadActivity = policy?.journalObservation.hadContainerActivity ?? false
  const journalErrors = policy?.journalObservation.errors ?? []
  const canSkipDocker =
    containerAudit.errorCode === 'ENOENT' &&
    policy !== undefined &&
    policy.allowDockerAbsent &&
    !policy.sawWorkingDocker &&
    !hadActivity &&
    journalErrors.length === 0
  if (canSkipDocker) {
    return { containers: [], errors: [], dockerAudit: 'not-applicable-no-docker' }
  }
  const errors = [containerAudit.error]
  for (const journalError of journalErrors) {
    if (!errors.includes(journalError)) {
      errors.push(journalError)
    }
  }
  return { containers: [], errors, dockerAudit: 'checked' }
}

function listBccVerifyContainers(
  filterPrefix = 'bcc-verify',
  dockerEnvOverride: Readonly<Record<string, string>> = {},
): ContainerListResult {
  const result = runCommandResult(
    'docker',
    ['ps', '-a', '--filter', `name=${filterPrefix}`, '--format', '{{.Names}}'],
    { cwd: REPO_ROOT, env: verifyHelperEnv(dockerEnvOverride) },
  )
  if (result.error !== null || result.status !== 0) {
    return {
      containers: [],
      error: `docker ps failed (status=${String(result.status)}): ${result.error ?? result.stderr.trim()}`,
      errorCode: result.errorCode ?? null,
      exitCode: result.status,
    }
  }
  const containers = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return { containers, error: null, errorCode: null, exitCode: result.status }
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

interface RunRetryState {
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
  onBrowser: (browser: Browser) => void
  onBrowserClosed: (browser: Browser) => void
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
    env: ChildEnv.with({ NO_COLOR: '1', CI: '1', CSC_IDENTITY_AUTO_DISCOVERY: 'false' }),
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

export function shouldWarmWebBuildCache(selectedPlanned: readonly PlannedRun[]): boolean {
  return selectedPlanned.some((item) => item.lane !== 'electron')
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
  const psRes = runCommandResult('ps', ['-axo', 'pid=,ppid=,pgid='], { env: ChildEnv.with() })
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
    env: verifyHelperEnv({ TMPDIR: parentTmp }),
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

async function runLiveSpeculos(outDir: string, liveStage: LiveStageState): Promise<LiveSuiteOutcome> {
  const logFile = join(outDir, 'live.log')
  const jsonFile = join(outDir, 'live.json')
  const liveTmpRoot = mkdtempSync(join(tmpdir(), 'bcc-verify-live-'))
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
  writeFileSync(
    logFile,
    `${utcNow()} BCC_VERIFY_EMULATOR_TESTS=1 corepack pnpm exec vitest run --root tools/verify emulators/ledger-integration.test.ts\n`,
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
              liveStage.recorded = { name: 'live-speculos', pid: child.pid, startedAt }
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

export interface TrackedRunResources {
  recordedProcesses: Map<string, RecordedProcess>
  leaderPids: Set<number>
  ports: Set<number>
  seenBuildTrees: Set<string>
  journalObservation: ContainerJournalObservation
}

export function createTrackedRunResources(): TrackedRunResources {
  return {
    recordedProcesses: new Map(),
    leaderPids: new Set(),
    ports: new Set(),
    seenBuildTrees: new Set(),
    journalObservation: { hadContainerActivity: false, errors: [] },
  }
}

export interface CaptureRunResourcesOptions {
  dockerAuditPolicy?: DockerAuditPolicy
}

export function captureRunResourcesInto(
  runId: string,
  acc: TrackedRunResources,
  log?: (line: string) => void,
  options?: CaptureRunResourcesOptions,
): void {
  const paths = runPaths(runId)
  const procsRes = readProcessesFile(paths)
  if (procsRes.status === 'ok') {
    for (const proc of procsRes.value) {
      acc.recordedProcesses.set(`${proc.pid}:${proc.startedAt}`, proc)
      acc.leaderPids.add(proc.pid)
    }
  }
  const observed = observeRunContainerJournals(paths)
  for (const err of observed.errors) {
    if (!acc.journalObservation.errors.includes(err)) {
      log?.(`captureRunResources container journal error: ${err}`)
    }
  }
  acc.journalObservation = mergeContainerJournalObservations(acc.journalObservation, observed)
  const stateRes = readRunState(paths)
  if (stateRes.status === 'ok') {
    const state = stateRes.value
    acc.seenBuildTrees.add(state.build.tree)
    acc.leaderPids.add(state.sentinel.pid)
    acc.leaderPids.add(state.fakes.pid)
    acc.ports.add(state.sentinel.port)
    acc.ports.add(state.fakes.electrumPort)
    acc.ports.add(state.fakes.mempoolPort)
    if (state.cdpPort !== undefined) {
      acc.ports.add(state.cdpPort)
    }
    for (const emulator of state.emulators ?? []) {
      acc.ports.add(emulator.apiPort)
      if (emulator.bridge !== undefined) {
        acc.leaderPids.add(emulator.bridge.pid)
        acc.ports.add(emulator.bridge.port)
        acc.ports.add(emulator.bridge.controlPort)
      }
    }
  }
  recordContainerJournalObservation(options?.dockerAuditPolicy, acc.journalObservation)
}

export interface AbortCleanupRunDeps {
  cleanup?: (paths: RunPaths) => Promise<CleanupSummary>
  dockerAuditPolicy?: DockerAuditPolicy
}

export async function cleanupRunForAbort(
  runId: string,
  allPids: Set<number>,
  allPorts: Set<number>,
  deps: AbortCleanupRunDeps = {},
): Promise<void> {
  const paths = runPaths(runId)
  const abortTracked = createTrackedRunResources()
  captureRunResourcesInto(runId, abortTracked, undefined, { dockerAuditPolicy: deps.dockerAuditPolicy })
  const cleanup = deps.cleanup ?? cleanupRunResources
  const summary = await cleanup(paths).catch(() => null)
  captureRunResourcesInto(runId, abortTracked, undefined, { dockerAuditPolicy: deps.dockerAuditPolicy })
  for (const pid of abortTracked.leaderPids) {
    allPids.add(pid)
  }
  for (const port of abortTracked.ports) {
    allPorts.add(port)
  }
  if (summary?.ok === true && deps.dockerAuditPolicy !== undefined) {
    recordContainerJournalObservation(deps.dockerAuditPolicy, await consumePersistedContainerJournals(paths))
  }
}

export interface PerRunCleanupAudit {
  clean: boolean
  detail: string
  errors: string[]
  dockerAudit: DockerAuditStatus
}

export interface PerRunAuditOptions {
  dockerAuditPolicy?: DockerAuditPolicy
  listContainers?: (filterPrefix: string, dockerEnvOverride?: Readonly<Record<string, string>>) => ContainerListResult
}

export function auditPerRunCleanup(
  runId: string,
  recordedProcesses: readonly RecordedProcess[],
  leaderPids: readonly number[],
  ports: readonly number[],
  dockerEnvOverride: Readonly<Record<string, string>> = {},
  auditOptions?: PerRunAuditOptions,
): PerRunCleanupAudit {
  const paths = runPaths(runId)
  const errors: string[] = []
  const scratchExists = existsSync(paths.runDir)
  recordContainerJournalObservation(auditOptions?.dockerAuditPolicy, observeRunContainerJournals(paths))
  const listContainers = auditOptions?.listContainers ?? listBccVerifyContainers
  const containerAudit = listContainers(`${runId}-`, dockerEnvOverride)
  const resolvedContainers = resolveContainerAudit(containerAudit, auditOptions?.dockerAuditPolicy)
  errors.push(...resolvedContainers.errors)
  const survivors = recordedProcesses.filter((proc) => isOurProcess(proc)).map((proc) => proc.pid)

  const leaderSet = new Set(leaderPids)
  const listenersResult = strictListeningPidsByPort()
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
    resolvedContainers.containers.length === 0 &&
    survivors.length === 0 &&
    ownListeningPorts.length === 0 &&
    errors.length === 0
  const detail = `cleanup scratch_exists=${String(scratchExists)} survivors=[${survivors.join(',')}] listeners=[${ownListeningPorts.join(',')}] containers=[${resolvedContainers.containers.join(',')}] docker_audit=${resolvedContainers.dockerAudit} errors=[${errors.join('; ')}]`
  return { clean, detail, errors, dockerAudit: resolvedContainers.dockerAudit }
}

function watchdogTimeoutFor(recipe: string): number {
  if (recipe === 'add-ledger' || recipe === 'manual-flex' || recipe === 'manual-nanosp') {
    return 300_000
  }
  if (recipe === 'pin-lock' || recipe === 'onboarding-server-tor' || recipe === 'packaged-smoke') {
    return 240_000
  }
  return 180_000
}

interface WatchdogState {
  timedOut: boolean
  cleanup: Promise<void> | null
}

export async function withWatchdog<T>(
  ms: number,
  label: string,
  work: () => Promise<T>,
  onTimeout?: () => Promise<void>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const state: WatchdogState = { timedOut: false, cleanup: null }
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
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
    const value = await Promise.race([work(), timeout])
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
    const stepOk = smoke.steps[smoke.steps.length - 1]?.detail.includes('0 survivors, 0 open ports') ?? false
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

async function executePlannedRun(
  planned: PlannedRun,
  options: RoundOptions,
  appBundle: string,
  expectedCodeTree: string,
  sharedBrowser: Browser | undefined,
  startedRunIds: Set<string>,
  allPorts: Set<number>,
  allPids: Set<number>,
  abortRef: AbortState,
  tracker: ChildTracker,
  mappedSet: ReadonlySet<string>,
  dockerAuditPolicy: DockerAuditPolicy,
): Promise<RunLedgerEntry> {
  const { runId, recipe, variant, phase, lane } = planned
  const logFile = join(options.outDir, `w${planned.index}.log`)
  const log = (line: string): void => {
    appendFileSync(logFile, `${utcNow()} ${line}\n`)
  }
  writeFileSync(logFile, `${utcNow()} START ${runId} recipe=${recipe} variant=${variant} lane=${lane}\n`)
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
  const tracked = createTrackedRunResources()
  const runGroups = new Map<number, RecordedProcess>()
  const stopRunGroups = async (): Promise<void> => {
    const groups = [...runGroups.values()]
    runGroups.clear()
    if (groups.length > 0) {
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
  const helperOpts = (timeoutMs = runWatchdogMs): HelperCallOptions => ({
    timeoutMs: Math.min(timeoutMs, runWatchdogMs),
    log,
    onSpawn,
    logOutput: MANUAL_CLI_TRANSCRIPT_RECIPES.has(recipe),
  })
  const snapshotRun = (): void => {
    captureRunResourcesInto(runId, tracked, log, { dockerAuditPolicy })
  }

  try {
    await withWatchdog(
      runWatchdogMs,
      `${runId} ${recipe}`,
      async () => {
        if (options.injectFailRecipe === recipe) {
          throw new Error(`Injected failure for negative test on ${recipe}`)
        }
        if (recipe === 'packaged-smoke') {
          const smokeArgs = ['smoke', '--run', runId]
          if (existsSync(appBundle)) {
            smokeArgs.push('--app', appBundle)
          }
          const smokeOut = await runHelperChecked(smokeArgs, helperOpts(240_000))
          log(smokeOut.trim())
          const smokeJsonPath = join(EVIDENCE_ROOT, runId, 'smoke.json')
          const parsed = parseUnknown(SmokeJsonSchema, JSON.parse(readFileSync(smokeJsonPath, 'utf8')))
          const okSmoke =
            parsed.isOk() &&
            parsed.unwrap().status === 'pass' &&
            parsed.unwrap().cleanedUp &&
            (parsed.unwrap().steps[parsed.unwrap().steps.length - 1]?.detail.includes('0 survivors, 0 open ports') ??
              false)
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
          const model = variant === 'nanosp' || recipe === 'manual-nanosp' ? 'nanosp' : 'flex'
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
        } else {
          const spec = launchSpecForMappedRecipe(recipe, appBundle)
          const launchArgs = ['launch', ...spec.flags, '--run', runId]
          const launchOut = await runHelperChecked(launchArgs, helperOpts())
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
        await stopRunGroups()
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
      for (const pid of tracked.leaderPids) {
        allPids.add(pid)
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
        snapshotRun()
        if (cleanOk) {
          recordContainerJournalObservation(dockerAuditPolicy, await consumePersistedContainerJournals(paths))
        }
        const audit = auditPerRunCleanup(
          runId,
          [...tracked.recordedProcesses.values()],
          [...tracked.leaderPids],
          [...tracked.ports],
          {},
          { dockerAuditPolicy },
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

  const provisionalEntry: RunLedgerEntry = {
    run: runId,
    recipe,
    variant,
    phase,
    lane,
    result,
    reason,
    durationMs: Date.now() - t0,
    doctorPassed,
    evidenceExists: false,
    cleanupClean,
    logFileExists: existsSync(logFile) && statSync(logFile).size > 0,
    buildTreeMatch,
    logFile,
    time: utcNow(),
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
  allPids: Set<number>,
  abortRef: { aborted: boolean },
  tracker: ChildTracker,
  mappedSet: ReadonlySet<string>,
  dockerAuditPolicy: DockerAuditPolicy,
): Promise<RunLedgerEntry[]> {
  const queue = [...items].sort((a, b) => b.priority - a.priority || a.index - b.index)
  const results: RunLedgerEntry[] = []
  let cursor = 0
  const workerCount = Math.max(1, Math.min(concurrency, queue.length))

  const isWorkerAborted = (): boolean => abortRef.aborted
  const runWorker = async (): Promise<void> => {
    if (isWorkerAborted()) {
      return
    }
    const sharedBrowser =
      lane === 'electron'
        ? undefined
        : await chromium.launch({
            executablePath: CHROME_EXECUTABLE,
            headless: true,
            handleSIGINT: false,
            handleSIGTERM: false,
            handleSIGHUP: false,
            args: ['--disable-background-networking', '--no-first-run'],
          })
    if (sharedBrowser !== undefined) {
      if (isWorkerAborted()) {
        await sharedBrowser.close().catch(() => {})
        return
      }
      tracker.onBrowser(sharedBrowser)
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
            dockerAuditPolicy,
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
        }
      }
    } finally {
      if (sharedBrowser !== undefined) {
        await sharedBrowser.close().catch(() => {})
        tracker.onBrowserClosed(sharedBrowser)
      }
    }
  }

  if (queue.length === 0) {
    return results
  }
  await Promise.all(Array.from({ length: workerCount }, async () => runWorker()))
  return results
}

export interface GlobalAuditOptions {
  dockerAuditPolicy?: DockerAuditPolicy
  listContainers?: (filterPrefix: string, dockerEnvOverride?: Readonly<Record<string, string>>) => ContainerListResult
}

export function auditGlobalLeftovers(
  prefix: string,
  startedRunIds: ReadonlySet<string>,
  allPorts: ReadonlySet<number>,
  allPids: ReadonlySet<number>,
  auditOptions?: GlobalAuditOptions,
): LeftoversAuditResult {
  const auditErrors: string[] = []
  const scratchRemaining: string[] = []
  for (const runId of startedRunIds) {
    const paths = runPaths(runId)
    recordContainerJournalObservation(auditOptions?.dockerAuditPolicy, observeRunContainerJournals(paths))
    if (existsSync(paths.runDir)) {
      scratchRemaining.push(paths.runDir)
    }
  }

  const psRes = runCommandResult('ps', ['-axo', 'pid=,ppid=,pgid=,command='], { env: ChildEnv.with() })
  const byPid = new Map<number, { ppid: number; pgid: number; cmd: string }>()
  if (psRes.error !== null || psRes.status !== 0) {
    auditErrors.push(`ps failed (status=${String(psRes.status)}): ${psRes.error ?? psRes.stderr.trim()}`)
  } else {
    for (const line of psRes.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line)
      if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined && match[4] !== undefined) {
        byPid.set(Number(match[1]), { ppid: Number(match[2]), pgid: Number(match[3]), cmd: match[4] })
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
  const prefixPattern = new RegExp(`\\b${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-w\\d+\\b`)
  const repoToolPattern =
    /tools\/verify\/(?:launch|doctor|fakes|smoke|emulator|seed|cleanup)\.ts|ledger-bridge-daemon\.ts|vitest.*tools\/verify|speculos/
  for (const [pid, info] of byPid.entries()) {
    if (skipPids.has(pid)) {
      continue
    }
    const belongsToThisRepo = info.cmd.includes(REPO_ROOT) || prefixPattern.test(info.cmd)
    const isYes = /(?:^|\/)yes(?:\s|$)/.test(info.cmd.trim())
    const isRecorded = allPids.has(pid) || allPids.has(info.pgid)
    if (prefixPattern.test(info.cmd) || isYes || isRecorded || (belongsToThisRepo && repoToolPattern.test(info.cmd))) {
      roundProcesses.push(`PID ${pid} (PGID ${info.pgid}): ${info.cmd.slice(0, 140)}`)
    }
  }

  const listContainers = auditOptions?.listContainers ?? listBccVerifyContainers
  const containerAudit = listContainers('bcc-verify')
  const resolvedContainers = resolveContainerAudit(containerAudit, auditOptions?.dockerAuditPolicy)
  auditErrors.push(...resolvedContainers.errors)

  const listenersResult = strictListeningPidsByPort()
  const roundListeners: string[] = []
  if (listenersResult.isErr()) {
    auditErrors.push(listenersResult.unwrapErr())
  } else {
    const listenersByPort = listenersResult.unwrap()
    for (const port of allPorts) {
      const holders = listenersByPort.get(port) ?? []
      for (const pid of holders) {
        const info = byPid.get(pid)
        const owned =
          allPids.has(pid) ||
          (info !== undefined &&
            (allPids.has(info.pgid) || prefixPattern.test(info.cmd) || info.cmd.includes(REPO_ROOT)))
        if (owned) {
          roundListeners.push(`port ${port} PID ${pid} (${info?.cmd.slice(0, 80) ?? 'unknown'})`)
        }
      }
    }
  }

  return {
    scratchRemaining,
    roundProcesses,
    containers: resolvedContainers.containers,
    roundListeners,
    auditErrors,
    checkedPorts: allPorts.size,
    checkedPids: allPids.size,
    dockerAudit: resolvedContainers.dockerAudit,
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
  if (options.webConcurrency > 6 || options.ledgerConcurrency > 3 || options.electronConcurrency > 2) {
    partialReasons.push(
      `concurrency above defaults (web=${options.webConcurrency}, ledger=${options.ledgerConcurrency}, electron=${options.electronConcurrency})`,
    )
  }
  if (options.allowPartial === true && partialReasons.length === 0) {
    partialReasons.push('--allow-partial')
  }
  const fullRound = partialReasons.length === 0
  const dockerAuditPolicy = createDockerAuditPolicy({
    fullRound,
    willRunLive: options.skipGates !== true,
    selectedPlanned,
  })

  if (fullRound && isMacScreenLocked()) {
    throw new RoundUsageError(
      'macOS GUI session is locked (CGSSessionScreenIsLocked=true); unlock the display before running a full verification round so desktop-shell window hide/restore checks can execute.',
    )
  }

  const summaryOptions: RoundSummaryOptions = {
    webConcurrency: options.webConcurrency,
    ledgerConcurrency: options.ledgerConcurrency,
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
  const allPids = new Set<number>()
  const activeGroups = new Map<number, RecordedProcess>()
  const activeBrowsers = new Set<Browser>()
  const abortRef: AbortState = { aborted: false }
  const isAborted = (): boolean => abortRef.aborted
  let leakedRecorded: RecordedProcess | null = null
  let caffeinateRecorded: RecordedProcess | null = null
  let signalHandled = false
  const signalState: SignalShutdownState = { promise: null }
  const activeSignalShutdown = (): Promise<never> | null => signalState.promise
  const liveStage: LiveStageState = createLiveStageState()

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
    onBrowser: (browser) => {
      activeBrowsers.add(browser)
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
      await Promise.all([...activeBrowsers].map(async (browser) => browser.close().catch(() => {})))
      activeBrowsers.clear()
      if (activeGroups.size === 0 && activeBrowsers.size === 0) {
        break
      }
    }
    await Promise.all(
      [...startedRunIds].map(async (runId) => cleanupRunForAbort(runId, allPids, allPorts, { dockerAuditPolicy })),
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
    console.error(`Round interrupted (${signal}); stopping active children and cleaning up started runs...`)
    signalState.promise = (async (): Promise<never> => {
      try {
        await terminateActiveResources()
        mkdirSync(options.outDir, { recursive: true })
        const leftovers = auditGlobalLeftovers(options.prefix, startedRunIds, allPorts, allPids, {
          dockerAuditPolicy,
        })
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
          dockerAudit: leftovers.dockerAudit,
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
        }
        writeFileSync(join(options.outDir, 'round-summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
        writeFileSync(
          join(options.outDir, 'leftovers.log'),
          `${finishedAt}\nInterrupted by ${signal}\nScratch remaining: [${leftovers.scratchRemaining.join(', ')}]\nRound processes remaining: [${leftovers.roundProcesses.join(', ')}]\nbcc-verify containers remaining: [${leftovers.containers.join(', ')}]\nDocker audit: ${leftovers.dockerAudit}\nRound listeners remaining: [${leftovers.roundListeners.join(', ')}]\nObserver errors: [${leftovers.auditErrors.join('; ')}]\n`,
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

    if (options.skipGates !== true && !isAborted()) {
      const s1aStart = utcNow()
      const s1aT0 = Date.now()
      const [format, oxlint, lint, check, routes] = await Promise.all([
        runGate('format', 'corepack', ['pnpm', 'format:check'], options.outDir, tracker),
        runGate(
          'oxlint',
          'corepack',
          ['pnpm', 'exec', 'oxlint', '--deny-warnings', 'tools/verify'],
          options.outDir,
          tracker,
        ),
        runGate('lint', 'corepack', ['pnpm', 'lint'], options.outDir, tracker, { TURBO_FORCE: 'true' }),
        runGate('check', 'corepack', ['pnpm', 'check'], options.outDir, tracker),
        runGate(
          'routes',
          'corepack',
          ['pnpm', 'exec', 'vitest', 'run', '--root', 'apps/control-center', 'src/routes.test.tsx'],
          options.outDir,
          tracker,
        ),
        warmWebBuildCache(options.outDir, startCodeBuild, tracker),
      ])
      gates.push(format, oxlint, lint, check, routes)
      phaseTimings.push({
        phase: '1a. Parallel gates + web cache warm',
        durationMs: Date.now() - s1aT0,
        startedAt: s1aStart,
        finishedAt: utcNow(),
      })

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
    } else if (!isAborted() && shouldWarmWebBuildCache(selectedPlanned)) {
      await warmWebBuildCache(options.outDir, startCodeBuild, tracker)
    }

    let stage4aClean: boolean | undefined
    let stage4aDetail: string | undefined
    if (!isAborted()) {
      const s4Start = utcNow()
      const s4T0 = Date.now()
      const appBundle = packageBuild?.appBundle ?? DEFAULT_APP_BUNDLE
      const webItems = selectedPlanned.filter((item) => item.lane === 'web')
      const ledgerItems = selectedPlanned.filter((item) => item.lane === 'ledger')
      const electronItems = selectedPlanned.filter((item) => item.lane === 'electron')
      const smokeItems = electronItems.filter((item) => item.recipe === 'packaged-smoke')
      const otherElectronItems = electronItems.filter((item) => item.recipe !== 'packaged-smoke')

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
          dockerAuditPolicy,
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
          dockerAuditPolicy,
        ),
        runLanePool(
          'electron',
          otherElectronItems,
          options.electronConcurrency,
          options,
          appBundle,
          startCodeBuild.tree,
          startedRunIds,
          allPorts,
          allPids,
          abortRef,
          tracker,
          mappedSet,
          dockerAuditPolicy,
        ),
      ])
      const s4aEnd = utcNow()
      phaseTimings.push({
        phase: `4a. Parallel journeys (${webItems.length + ledgerItems.length + otherElectronItems.length} runs: web=${options.webConcurrency}, ledger=${options.ledgerConcurrency}, electron=${options.electronConcurrency})`,
        durationMs: Date.now() - s4T0,
        startedAt: s4Start,
        finishedAt: s4aEnd,
      })

      if (smokeItems.length > 0 && !isAborted()) {
        const interim = auditGlobalLeftovers(options.prefix, startedRunIds, allPorts, allPids, {
          dockerAuditPolicy,
        })
        stage4aClean =
          interim.scratchRemaining.length === 0 &&
          interim.roundProcesses.length === 0 &&
          interim.containers.length === 0 &&
          interim.roundListeners.length === 0 &&
          interim.auditErrors.length === 0
        stage4aDetail = `${interim.scratchRemaining.length} scratch, ${interim.roundProcesses.length} procs, ${interim.containers.length} containers, ${interim.roundListeners.length} listeners, ${interim.auditErrors.length} errors`
        writeFileSync(
          join(options.outDir, 'stage4a-leftovers.log'),
          `${utcNow()}\nStage 4a interim: ${stage4aDetail}\nscratch=[${interim.scratchRemaining.join(', ')}]\nprocs=[${interim.roundProcesses.join(', ')}]\ncontainers=[${interim.containers.join(', ')}]\ndocker_audit=${interim.dockerAudit}\nlisteners=[${interim.roundListeners.join(', ')}]\nerrors=[${interim.auditErrors.join('; ')}]\n`,
        )

        const s4bStart = utcNow()
        const s4bT0 = Date.now()
        await runLanePool(
          'electron',
          smokeItems,
          1,
          options,
          appBundle,
          startCodeBuild.tree,
          startedRunIds,
          allPorts,
          allPids,
          abortRef,
          tracker,
          mappedSet,
          dockerAuditPolicy,
        )
        phaseTimings.push({
          phase: `4b. Packaged Electron smoke (${smokeItems.length}x isolated sequential)`,
          durationMs: Date.now() - s4bT0,
          startedAt: s4bStart,
          finishedAt: utcNow(),
        })
      }
    }

    const beforeLeakShutdown = activeSignalShutdown()
    if (beforeLeakShutdown !== null) {
      return await beforeLeakShutdown
    }

    if (!isAborted() && options.injectLeakedProcess === true) {
      const child = spawnDetached('sleep', ['30'], { env: ChildEnv.with(), stdio: 'ignore' })
      if (child.pid !== undefined) {
        allPids.add(child.pid)
        const startedAt = processStartTime(child.pid)
        if (startedAt !== null) {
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
    const leftovers = auditGlobalLeftovers(options.prefix, startedRunIds, allPorts, allPids, {
      dockerAuditPolicy,
    })
    if (stage4aClean !== undefined) {
      leftovers.stage4aClean = stage4aClean
      leftovers.stage4aDetail = stage4aDetail
    }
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
        electron: options.electronConcurrency,
      },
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
      dockerAudit: leftovers.dockerAudit,
      leftovers,
      stamps,
      parityFailures: parity.failures,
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
        `Docker audit: ${leftovers.dockerAudit}`,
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
    const leftovers = auditGlobalLeftovers(options.prefix, startedRunIds, allPorts, allPids, {
      dockerAuditPolicy,
    })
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
      dockerAudit: leftovers.dockerAudit,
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
    }
    writeFileSync(join(options.outDir, 'round-summary.json'), `${JSON.stringify(crashSummary, null, 2)}\n`)
    throw error
  } finally {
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
