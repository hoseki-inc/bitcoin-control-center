import { existsSync, readFileSync } from 'node:fs'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { DESKTOP_WEB_RECIPES, LEDGER_MAPPED_RECIPES, launchSpecForMappedRecipe } from './round-drivers/registry'
import { readRecipes } from './rules'

export type GateName = 'format' | 'oxlint' | 'lint' | 'check' | 'routes' | 'test'

export const REQUIRED_GATES: readonly GateName[] = ['format', 'oxlint', 'lint', 'check', 'routes', 'test']

export type RoundLane = 'web' | 'ledger' | 'electron'

export type RoundPhaseKind = 'touched' | 'manual' | 'failure' | 'smoke' | 'regression' | 'shutdown'

export type RoundVerdict = 'PASS' | 'PARTIAL' | 'FAIL' | 'INTERRUPTED' | 'CRASHED'

export interface PlannedRun {
  index: number
  runId: string
  recipe: string
  variant: string
  phase: RoundPhaseKind
  lane: RoundLane
  priority: number
}

export interface GateOutcome {
  name: GateName
  command: string
  exitCode: number | null
  durationMs: number
  logFile: string
  startedAt: string
  finishedAt: string
  knownFlakeNote?: string
}

export interface SlowTestRecord {
  title: string
  durationMs: number
  timeoutMs: number
}

export interface UnitPassOutcome {
  pass: 1 | 2 | 3
  loaded: boolean
  exitCode: number | null
  durationMs: number
  passed: number
  failed: number
  skipped: number
  loadWorkers: number
  remainingYesCount: number
  slowest: SlowTestRecord[]
  overThirdTimeout: SlowTestRecord[]
  logFile: string
  jsonFile: string
}

export interface LiveSuiteOutcome {
  exitCode: number | null
  durationMs: number
  passed: number
  failed: number
  skipped: number
  afterLiveContainers: string[]
  afterLiveAuditError: string | null
  preservedTmpRoot?: string | null
  cleanupSucceeded?: boolean
  cleanupErrors?: string[]
  logFile: string
  jsonFile: string
}

export interface PackageBuildOutcome {
  exitCode: number | null
  durationMs: number
  appBundle: string
  logFile: string
}

export interface RunLedgerEntry {
  run: string
  recipe: string
  variant: string
  phase: RoundPhaseKind
  lane: RoundLane
  result: 'Verified' | 'Failed'
  reason: string
  durationMs: number
  doctorPassed: boolean
  evidenceExists: boolean
  cleanupClean: boolean
  logFileExists: boolean
  buildTreeMatch?: boolean
  smokeClean?: boolean
  releaseTraceOk?: boolean
  manualCliTranscriptOk?: boolean
  retried?: boolean
  retryNote?: string
  logFile: string
  time: string
}

export type DockerAuditStatus = 'checked' | 'not-applicable-no-docker'

export interface LeftoversAuditResult {
  scratchRemaining: string[]
  roundProcesses: string[]
  containers: string[]
  roundListeners: string[]
  auditErrors: string[]
  checkedPorts: number
  checkedPids: number
  dockerAudit: DockerAuditStatus
  stage4aClean?: boolean
  stage4aDetail?: string
}

export interface RoundStampPair {
  startCommit: string
  startTree: string
  endCommit: string
  endTree: string
  startCodeTree: string
  endCodeTree: string
  startStatus: string
  endStatus: string
  prodDiffFiles: string[]
  prodDiffError: string | null
  runBuildTreeMismatches: string[]
}

export interface RoundExecutionMeta {
  fullRound: boolean
  partialReasons: string[]
  flagsSummary: string
  concurrency: {
    web: number
    ledger: number
    electron: number
  }
}

export interface RoundParityInput {
  mappedRecipes: readonly string[]
  plannedRuns: readonly PlannedRun[]
  gates: readonly GateOutcome[]
  unitPasses: readonly UnitPassOutcome[]
  live: LiveSuiteOutcome | null
  packageBuild: PackageBuildOutcome | null
  ledger: readonly RunLedgerEntry[]
  leftovers: LeftoversAuditResult
  stamps: RoundStampPair
  execution?: RoundExecutionMeta
  enforceNoProdDiff?: boolean
  skipGateChecks?: boolean
  outOfScopeRunCount?: number
  expectedMinUnitTests?: number
  expectedSkippedUnitTests?: number
  expectedLiveTests?: number
  baselineCounts?: ReadonlyMap<string, number>
}

export interface ParityRow {
  category: string
  item: string
  expected: string
  observed: string
  baseline: string
  status: 'PASS' | 'FAIL' | 'PARTIAL'
}

export interface RoundParityReport {
  ok: boolean
  fullRound: boolean
  verdict: RoundVerdict
  failures: string[]
  rows: ParityRow[]
  markdown: string
}

const BaselineRowSchema = z.object({
  run: z.string(),
  recipe: z.string(),
  result: z.string(),
})

export const EXTRA_RECIPES_WITHOUT_HEALTHY_DOCTOR = new Set([
  'killed-bridge',
  'stale-process',
  'unconfirmed-stop',
  'quarantine-cleanup',
])

const LEDGER_EXTRA_RECIPES = new Set([
  'lifecycle',
  'manual-flex',
  'manual-nanosp',
  'acknowledged-uncertain',
  'killed-bridge',
  'duplicate-launch',
  'stale-process',
  'unconfirmed-stop',
  'quarantine-cleanup',
  'interrupt-launch',
])

export function readBaselineCounts(resultsJsonlPath: string): Map<string, number> {
  const counts = new Map<string, number>()
  const lines = readFileSync(resultsJsonlPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  for (const line of lines) {
    const parsed = parseUnknown(BaselineRowSchema, JSON.parse(line))
    if (parsed.isOk() && parsed.unwrap().result === 'Verified') {
      const recipe = parsed.unwrap().recipe
      counts.set(recipe, (counts.get(recipe) ?? 0) + 1)
    }
  }
  return counts
}

export function loadMappedRecipeIds(): string[] {
  const recipes = readRecipes()
  if (recipes === null) {
    throw new Error('Could not read features/map.json')
  }
  const invalid = [...recipes.values()].filter((entry) => entry.problem !== null)
  if (invalid.length > 0) {
    throw new Error(invalid.map((entry) => `${entry.id}: ${entry.problem ?? 'invalid'}`).join('\n'))
  }
  return [...recipes.keys()].sort((a, b) => a.localeCompare(b))
}

const PRIORITY_WEIGHTS = {
  'pin-lock': 125,
  'add-ledger': 115,
  'home-sync-electrum': 102,
  'accounts-sync-electrum': 101,
  'accounts-archive-offline': 95,
  'settings-price-last-known': 87,
  'manual-nanosp': 82,
  'manual-flex': 81,
  'statement-details': 55,
  'home-price-chart-error': 52,
  'packaged-smoke': 48,
  'settings-security': 44,
  'portfolio-history': 43,
  'portfolio-monthly': 43,
  'hardware-test-page': 42,
  'notices-release': 41,
  'settings-electrum-tor': 41,
  'statement-pdf-download': 40,
  'statement-generate-options': 40,
  'statement-details-failed': 40,
  lifecycle: 39,
  'statements-slow': 39,
  'desktop-shell': 38,
  onboarding: 35,
  'statements-list': 34,
  'onboarding-server-tor': 34,
  'settings-electrum': 33,
  'multisig-create': 33,
  'statements-failed': 32,
  'statements-list-pending': 29,
  'acknowledged-uncertain': 28,
  'add-bitkey': 27,
  'add-etf-holding': 26,
  'add-manual-holding': 26,
  'quarantine-cleanup': 25,
  'duplicate-launch': 20,
  'killed-bridge': 20,
  'unconfirmed-stop': 15,
  'desktop-web-shutdown': 15,
  'stale-process': 14,
  'interrupt-launch': 5,
} satisfies Readonly<Record<string, number>>

const PRIORITY_MAP = new Map<string, number>(Object.entries(PRIORITY_WEIGHTS))

const SHARD_WEIGHTS = {
  'pin-lock': 129,
  'add-ledger': 115,
  'home-sync-electrum': 104,
  'accounts-sync-electrum': 103,
  'accounts-archive-offline': 99,
  'manual-flex': 94,
  'manual-nanosp': 92,
  'settings-price-last-known': 87,
  'statement-pdf-download': 58,
  'statement-details': 57,
  'statement-generate-options': 46,
  'settings-security': 46,
  'onboarding-server-tor': 45,
  lifecycle: 44,
  'home-price-chart-error': 42,
  'notices-release': 42,
  'portfolio-history': 41,
  'hardware-test-page': 41,
  'settings-electrum-tor': 40,
  'portfolio-monthly': 38,
  'settings-electrum': 38,
  'multisig-create': 37,
  'packaged-smoke': 36,
  'statements-slow': 36,
  'statement-details-failed': 34,
  'quarantine-cleanup': 32,
  onboarding: 31,
  'statements-list': 30,
  'statements-failed': 30,
  'acknowledged-uncertain': 29,
  'statements-list-pending': 28,
  'add-bitkey': 27,
  'add-etf-holding': 26,
  'add-manual-holding': 26,
  'killed-bridge': 22,
  'desktop-shell': 21,
  'duplicate-launch': 18,
  'unconfirmed-stop': 15,
  'desktop-web-shutdown': 15,
  'stale-process': 12,
  'interrupt-launch': 3,
} satisfies Readonly<Record<string, number>>

const SHARD_WEIGHT_MAP = new Map<string, number>(Object.entries(SHARD_WEIGHTS))

export const KEEP_TOGETHER_RECIPES: ReadonlySet<string> = new Set([
  'desktop-shell',
  'packaged-smoke',
  'notices-release',
])

export type ShardPartitionTarget = RoundLane | 'web-plain' | 'web-desktop'

export const SHARD_PARTITION_TARGETS: readonly ShardPartitionTarget[] = [
  'web',
  'web-plain',
  'web-desktop',
  'ledger',
  'electron',
]

const SHARD_PARTITION_TARGET_SET: ReadonlySet<string> = new Set(SHARD_PARTITION_TARGETS)

export function isDesktopWebRun(run: Pick<PlannedRun, 'recipe'>): boolean {
  return DESKTOP_WEB_RECIPES.has(run.recipe) || run.recipe === 'desktop-web-shutdown'
}

export function shardWeightForRecipe(recipe: string): number {
  return SHARD_WEIGHT_MAP.get(recipe) ?? 22
}

export function laneForRecipe(recipe: string): RoundLane {
  if (LEDGER_MAPPED_RECIPES.has(recipe) || LEDGER_EXTRA_RECIPES.has(recipe)) {
    return 'ledger'
  }
  if (recipe === 'packaged-smoke' || launchSpecForMappedRecipe(recipe).electron) {
    return 'electron'
  }
  return 'web'
}

export function priorityForRecipe(recipe: string): number {
  return PRIORITY_MAP.get(recipe) ?? 22
}

export function buildRoundPlan(prefix: string, mappedRecipes: readonly string[]): PlannedRun[] {
  const sortedMapped = [...mappedRecipes].sort((a, b) => a.localeCompare(b))
  const specs: Array<{ recipe: string; variant: string; phase: RoundPhaseKind }> = [
    { recipe: 'add-ledger', variant: 'flex', phase: 'touched' },
    { recipe: 'add-ledger', variant: 'nanosp', phase: 'touched' },
    { recipe: 'hardware-test-page', variant: 'touched', phase: 'touched' },
    { recipe: 'lifecycle', variant: 'restart', phase: 'touched' },
    { recipe: 'manual-flex', variant: 'flex', phase: 'manual' },
    { recipe: 'manual-nanosp', variant: 'nanosp', phase: 'manual' },
    { recipe: 'acknowledged-uncertain', variant: 'flex', phase: 'manual' },
    { recipe: 'killed-bridge', variant: 'flex', phase: 'manual' },
    { recipe: 'duplicate-launch', variant: 'flex', phase: 'failure' },
    { recipe: 'stale-process', variant: 'flex', phase: 'failure' },
    { recipe: 'unconfirmed-stop', variant: 'flex', phase: 'failure' },
    { recipe: 'quarantine-cleanup', variant: 'no-restart', phase: 'failure' },
    { recipe: 'interrupt-launch', variant: 'flex', phase: 'failure' },
    { recipe: 'packaged-smoke', variant: 'smoke-1', phase: 'smoke' },
    { recipe: 'packaged-smoke', variant: 'smoke-2', phase: 'smoke' },
    { recipe: 'packaged-smoke', variant: 'smoke-3', phase: 'smoke' },
    ...sortedMapped.map((recipe) => ({
      recipe,
      variant: 'regression',
      phase: 'regression' as const,
    })),
    { recipe: 'desktop-shell', variant: 'shutdown-2', phase: 'shutdown' },
    { recipe: 'notices-release', variant: 'shutdown-2', phase: 'shutdown' },
    { recipe: 'desktop-web-shutdown', variant: 'shutdown-1', phase: 'shutdown' },
    { recipe: 'desktop-shell', variant: 'shutdown-3', phase: 'shutdown' },
    { recipe: 'notices-release', variant: 'shutdown-3', phase: 'shutdown' },
    { recipe: 'desktop-web-shutdown', variant: 'shutdown-2', phase: 'shutdown' },
  ]
  return specs.map((spec, index) => ({
    index: index + 1,
    runId: `${prefix}-w${index + 1}`,
    recipe: spec.recipe,
    variant: spec.variant,
    phase: spec.phase,
    lane: laneForRecipe(spec.recipe),
    priority: priorityForRecipe(spec.recipe),
  }))
}

interface ShardAtomicUnit {
  weight: number
  minIndex: number
  items: PlannedRun[]
}

export function runsForShardTarget(plannedRuns: readonly PlannedRun[], target: string): PlannedRun[] {
  if (!SHARD_PARTITION_TARGET_SET.has(target)) {
    throw new Error(`Invalid shard target ${target}: expected ${SHARD_PARTITION_TARGETS.join(', ')}`)
  }
  if (target === 'web-plain') {
    return plannedRuns.filter((item) => item.lane === 'web' && !isDesktopWebRun(item))
  }
  if (target === 'web-desktop') {
    return plannedRuns.filter((item) => item.lane === 'web' && isDesktopWebRun(item))
  }
  return plannedRuns.filter((item) => item.lane === target)
}

function buildShardAtomicUnits(runs: readonly PlannedRun[]): ShardAtomicUnit[] {
  const grouped = new Map<string, PlannedRun[]>()
  const singles: PlannedRun[] = []
  for (const run of runs) {
    if (KEEP_TOGETHER_RECIPES.has(run.recipe)) {
      const members = grouped.get(run.recipe)
      if (members === undefined) {
        grouped.set(run.recipe, [run])
      } else {
        members.push(run)
      }
    } else {
      singles.push(run)
    }
  }
  const units: ShardAtomicUnit[] = []
  for (const members of grouped.values()) {
    const sorted = [...members].sort((a, b) => a.index - b.index)
    const first = sorted[0]
    if (first === undefined) {
      continue
    }
    const weight = sorted.reduce((sum, item) => sum + shardWeightForRecipe(item.recipe), 0)
    units.push({ weight, minIndex: first.index, items: sorted })
  }
  for (const run of singles) {
    units.push({
      weight: shardWeightForRecipe(run.recipe),
      minIndex: run.index,
      items: [run],
    })
  }
  return units.sort((a, b) => b.weight - a.weight || a.minIndex - b.minIndex)
}

export function countShardUnits(plannedRuns: readonly PlannedRun[], target: string): number {
  return buildShardAtomicUnits(runsForShardTarget(plannedRuns, target)).length
}

export function selectLaneShard(
  plannedRuns: readonly PlannedRun[],
  target: string,
  shardIndex: number,
  shardTotal: number,
): PlannedRun[] {
  if (!SHARD_PARTITION_TARGET_SET.has(target)) {
    throw new Error(`Invalid shard target ${target}: expected ${SHARD_PARTITION_TARGETS.join(', ')}`)
  }
  if (!Number.isSafeInteger(shardTotal) || shardTotal < 1) {
    throw new Error(`Invalid shardTotal ${String(shardTotal)}: must be a positive safe integer`)
  }
  if (!Number.isSafeInteger(shardIndex) || shardIndex < 1 || shardIndex > shardTotal) {
    throw new Error(`Invalid shardIndex ${String(shardIndex)} for shardTotal ${String(shardTotal)}`)
  }
  const units = buildShardAtomicUnits(runsForShardTarget(plannedRuns, target))
  if (shardTotal > units.length) {
    throw new Error(
      `Invalid shardTotal ${String(shardTotal)} for target ${target}: exceeds atomic unit count ${String(units.length)}`,
    )
  }
  const bins: Array<{ index: number; totalWeight: number; items: PlannedRun[] }> = Array.from(
    { length: shardTotal },
    (_, i) => ({ index: i + 1, totalWeight: 0, items: [] }),
  )
  for (const unit of units) {
    bins.sort((a, b) => a.totalWeight - b.totalWeight || a.index - b.index)
    const bin = bins[0]
    if (bin !== undefined) {
      bin.items.push(...unit.items)
      bin.totalWeight += unit.weight
    }
  }
  const selected = bins.find((bin) => bin.index === shardIndex)
  return selected === undefined ? [] : [...selected.items].sort((a, b) => a.index - b.index)
}

export const MANUAL_CLI_TRANSCRIPT_RECIPES: ReadonlySet<string> = new Set([
  'manual-flex',
  'manual-nanosp',
  'killed-bridge',
])

export interface ManualCliTranscriptCheck {
  ok: boolean
  missing: string[]
}

export function verifyManualCliTranscript(recipe: string, logContent: string): ManualCliTranscriptCheck {
  if (!MANUAL_CLI_TRANSCRIPT_RECIPES.has(recipe)) {
    return { ok: true, missing: [] }
  }
  const missing: string[] = []
  if (recipe === 'manual-flex' || recipe === 'manual-nanosp') {
    const model = recipe === 'manual-flex' ? 'flex' : 'nanosp'
    const checks: ReadonlyArray<{ label: string; pattern: RegExp }> = [
      { label: 'emulator reject command', pattern: /\$ helpers\/verify emulator reject --device ledger --run \S+/ },
      { label: 'reject screen transition', pattern: /-> (?:tap|press) / },
      { label: 'idle screen transition line', pattern: /(?:^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+|^)\s*idle$/m },
      {
        label: 'rejection result with idle screen',
        pattern: /Ledger: rejected the prompt\. It now shows its idle screen\./,
      },
      { label: 'emulator status command', pattern: /\$ helpers\/verify emulator status --device ledger --run \S+/ },
      {
        label: `manual waiting status for ${model}`,
        pattern: new RegExp(`ledger:\\s+model=${model}\\b.*screen=review\\b.*APDU waiting`),
      },
      { label: 'emulator press command', pattern: /\$ helpers\/verify emulator press --device ledger --run \S+/ },
      {
        label: 'approval result with idle screen',
        pattern: /Ledger: approved the prompt\. It now shows its idle screen\./,
      },
      { label: 'emulator exit=0', pattern: /helpers\/verify emulator exit=0\b/ },
      { label: 'fault locked output', pattern: /Ledger fault=locked, attached=yes/ },
      { label: 'doctor FAIL emulators', pattern: /FAIL\s+emulators.*fault locked/ },
      { label: 'doctor exit=1', pattern: /helpers\/verify doctor exit=1\b/ },
      { label: 'disconnect output', pattern: /Ledger disconnected: fault=ok, attached=no/ },
      { label: 'fault ok output', pattern: /Ledger fault=ok, attached=yes/ },
    ]
    for (const item of checks) {
      if (!item.pattern.test(logContent)) {
        missing.push(item.label)
      }
    }
    return { ok: missing.length === 0, missing }
  }

  const preKillStatusMatch = /ledger:\s+model=\S+.*screen=idle\b/.exec(logContent)
  const lostReplyMatch = /Ledger approve uncertain:\s*control API reply lost/.exec(logContent)
  const checks: ReadonlyArray<{ label: string; ok: boolean }> = [
    {
      label: 'emulator status command',
      ok: /\$ helpers\/verify emulator status --device ledger --run \S+/.test(logContent),
    },
    { label: 'pre-kill status screen=idle', ok: preKillStatusMatch !== null },
    {
      label: 'emulator press command',
      ok: /\$ helpers\/verify emulator press --device ledger --run \S+/.test(logContent),
    },
    { label: 'lost control API reply diagnostic', ok: lostReplyMatch !== null },
    {
      label: 'uncertain input delivery diagnostic',
      ok: logContent.includes('cannot tell whether an input was sent'),
    },
    {
      label: 'pre-kill screen=idle precedes lost control reply',
      ok: preKillStatusMatch !== null && lostReplyMatch !== null && preKillStatusMatch.index < lostReplyMatch.index,
    },
    { label: 'emulator exit=3', ok: /helpers\/verify emulator exit=3\b/.test(logContent) },
    {
      label: 'post-kill bridge not answering status',
      ok: /not answering|not held by the bridge|not running/.test(logContent),
    },
    { label: 'doctor FAIL emulators', ok: /FAIL\s+emulators/.test(logContent) },
    { label: 'doctor exit=1', ok: /helpers\/verify doctor exit=1\b/.test(logContent) },
  ]
  for (const item of checks) {
    if (!item.ok) {
      missing.push(item.label)
    }
  }
  return { ok: missing.length === 0, missing }
}

export function evaluateRoundParity(input: RoundParityInput): RoundParityReport {
  const failures: string[] = []
  const rows: ParityRow[] = []
  const fullRound = input.execution?.fullRound ?? input.skipGateChecks !== true
  const partialReasons = input.execution?.partialReasons ?? (fullRound ? [] : ['partial execution options active'])
  const minUnitTests = input.expectedMinUnitTests ?? 300
  const expectedSkippedUnitTests = input.expectedSkippedUnitTests ?? 8
  const expectedLiveTests = input.expectedLiveTests ?? 8

  const addRow = (
    category: string,
    item: string,
    expected: string,
    observed: string,
    baseline: string,
    ok: boolean,
    failureDetail?: string,
    statusOverride?: 'PASS' | 'FAIL' | 'PARTIAL',
  ): void => {
    const status = statusOverride ?? (ok ? 'PASS' : 'FAIL')
    rows.push({ category, item, expected, observed, baseline, status })
    if (!ok) {
      failures.push(failureDetail ?? `${category} ${item}: expected ${expected}, got ${observed}`)
    }
  }

  const outOfScopeNotes: string[] = []
  if ((input.outOfScopeRunCount ?? 0) > 0) {
    outOfScopeNotes.push(`${String(input.outOfScopeRunCount)} unselected run(s) out of scope (not missing)`)
  }
  if (input.skipGateChecks === true) {
    outOfScopeNotes.push('gates/unit/live/package out of scope (not missing)')
  }
  const partialSummary =
    outOfScopeNotes.length > 0
      ? `PARTIAL (${partialReasons.join('; ')}; ${outOfScopeNotes.join('; ')})`
      : `PARTIAL (${partialReasons.join('; ')})`
  addRow(
    'Scope',
    'round completeness',
    'full round (all gates + all planned runs)',
    fullRound ? 'full round' : partialSummary,
    'full round',
    true,
    undefined,
    fullRound ? 'PASS' : 'PARTIAL',
  )

  if (input.skipGateChecks !== true) {
    for (const gateName of REQUIRED_GATES) {
      const found = input.gates.find((entry) => entry.name === gateName)
      const ok = found?.exitCode === 0
      const flakeTag = found?.knownFlakeNote === undefined ? '' : ` (flake rechecked)`
      addRow(
        'Gate',
        gateName,
        'exit 0',
        found === undefined ? 'missing' : `exit ${String(found.exitCode)}${flakeTag}`,
        'exit 0',
        ok,
      )
    }

    const passCounts = new Set<number>()
    for (const pass of [1, 2, 3] as const) {
      const found = input.unitPasses.find((entry) => entry.pass === pass)
      if (found !== undefined && found.passed > 0) {
        passCounts.add(found.passed)
      }
      const loadOk = pass !== 2 || (found?.loaded === true && found.loadWorkers >= 8 && found.remainingYesCount === 0)
      const countsOk =
        found?.exitCode === 0 &&
        found.failed === 0 &&
        found.passed >= minUnitTests &&
        found.skipped === expectedSkippedUnitTests
      const ok = countsOk && loadOk
      const observed =
        found === undefined
          ? 'missing'
          : `exit ${String(found.exitCode)}, ${found.passed} passed, ${found.failed} failed, ${found.skipped} skipped, overThird=${found.overThirdTimeout.length}${pass === 2 ? `, load=${found.loadWorkers} yes, remaining=${found.remainingYesCount}` : ''}`
      addRow(
        'Unit suite',
        pass === 2 ? 'unit2 (8x load)' : `unit${pass}`,
        pass === 2
          ? `exit 0, >=${minUnitTests} passed, 0 failed, ${expectedSkippedUnitTests} skipped, 8x yes, 0 remaining`
          : `exit 0, >=${minUnitTests} passed, 0 failed, ${expectedSkippedUnitTests} skipped`,
        observed,
        pass === 2 ? '346 passed, 8 skipped, 8x yes, 0 remaining' : '346 passed, 8 skipped',
        ok,
      )
    }

    const consistentCounts = input.unitPasses.length === 3 && passCounts.size === 1
    addRow(
      'Unit suite',
      'cross-pass count consistency',
      '3 passes with identical passed count',
      `${input.unitPasses.length} passes, counts=[${input.unitPasses.map((p) => p.passed).join(', ')}]`,
      '3 identical passes',
      consistentCounts,
      `Unit pass test counts diverged across passes: [${input.unitPasses.map((p) => p.passed).join(', ')}]`,
    )

    const liveCleanupOk =
      input.live !== null &&
      input.live.cleanupSucceeded !== false &&
      (input.live.cleanupErrors === undefined || input.live.cleanupErrors.length === 0) &&
      (input.live.preservedTmpRoot === undefined || input.live.preservedTmpRoot === null)
    const liveOk =
      input.live?.exitCode === 0 &&
      input.live.passed === expectedLiveTests &&
      input.live.failed === 0 &&
      input.live.afterLiveAuditError === null &&
      input.live.afterLiveContainers.length === 0 &&
      liveCleanupOk
    const livePreservedTag =
      input.live?.preservedTmpRoot === undefined || input.live.preservedTmpRoot === null
        ? ''
        : `, preservedTmpRoot=${input.live.preservedTmpRoot}`
    const liveCleanupErrTag =
      input.live?.cleanupErrors !== undefined && input.live.cleanupErrors.length > 0
        ? `, cleanupErrors=${input.live.cleanupErrors.join('; ')}`
        : ''
    addRow(
      'Docker live',
      'ledger-integration.test.ts',
      `exit 0, ${expectedLiveTests} passed, 0 failed, 0 bcc-verify containers, clean live tmpdir`,
      input.live === null
        ? 'missing'
        : `exit ${String(input.live.exitCode)}, ${input.live.passed} passed, ${input.live.failed} failed, ${input.live.afterLiveContainers.length} leftover containers${input.live.afterLiveAuditError === null ? '' : `, auditError=${input.live.afterLiveAuditError}`}${livePreservedTag}${liveCleanupErrTag}`,
      `${expectedLiveTests} passed, 0 containers`,
      liveOk,
    )

    const pkgOk = input.packageBuild?.exitCode === 0
    addRow(
      'Package',
      'desktop/build.sh --mac-dir',
      'exit 0',
      input.packageBuild === null ? 'missing' : `exit ${String(input.packageBuild.exitCode)}`,
      'exit 0',
      pkgOk,
    )
  }

  const plannedByRunId = new Map<string, PlannedRun>(input.plannedRuns.map((run) => [run.runId, run]))
  const seenRunIds = new Set<string>()
  const duplicateRunIds: string[] = []
  const unexpectedRunIds: string[] = []
  const tupleMismatches: string[] = []
  for (const entry of input.ledger) {
    if (seenRunIds.has(entry.run)) {
      duplicateRunIds.push(entry.run)
    }
    seenRunIds.add(entry.run)
    const planned = plannedByRunId.get(entry.run)
    if (planned === undefined) {
      unexpectedRunIds.push(entry.run)
    } else if (planned.recipe !== entry.recipe || planned.phase !== entry.phase || planned.variant !== entry.variant) {
      tupleMismatches.push(
        `${entry.run}: expected (${planned.recipe}, ${planned.phase}, ${planned.variant}), got (${entry.recipe}, ${entry.phase}, ${entry.variant})`,
      )
    }
  }
  const missingRunIds = input.plannedRuns.filter((run) => !seenRunIds.has(run.runId)).map((run) => run.runId)

  const exactRunSetOk =
    duplicateRunIds.length === 0 &&
    missingRunIds.length === 0 &&
    unexpectedRunIds.length === 0 &&
    tupleMismatches.length === 0 &&
    seenRunIds.size === input.plannedRuns.length
  addRow(
    'Isolation',
    'planned run-ID set & tuple match',
    `${input.plannedRuns.length} exact unique run IDs (0 missing, 0 extra, 0 duplicates, 0 mismatches)`,
    `${seenRunIds.size} seen (${missingRunIds.length} missing, ${unexpectedRunIds.length} extra, ${duplicateRunIds.length} duplicates, ${tupleMismatches.length} mismatches)`,
    `${input.plannedRuns.length} exact`,
    exactRunSetOk,
    `Run set mismatch: missing=[${missingRunIds.join(', ')}] extra=[${unexpectedRunIds.join(', ')}] duplicates=[${duplicateRunIds.join(', ')}] tuples=[${tupleMismatches.join('; ')}]`,
  )

  const verifiedByRecipeCounts = new Map<string, number>()
  const ledgerByRunId = new Map<string, RunLedgerEntry>()
  for (const entry of input.ledger) {
    ledgerByRunId.set(entry.run, entry)
    if (entry.result === 'Verified') {
      verifiedByRecipeCounts.set(entry.recipe, (verifiedByRecipeCounts.get(entry.recipe) ?? 0) + 1)
    }
  }

  const plannedRegressionByRecipe = new Map<string, PlannedRun>()
  for (const planned of input.plannedRuns) {
    if (planned.phase === 'regression') {
      plannedRegressionByRecipe.set(planned.recipe, planned)
    }
  }

  const sortedMapped = [...input.mappedRecipes].sort((a, b) => a.localeCompare(b))
  for (const recipe of sortedMapped) {
    const planned = plannedRegressionByRecipe.get(recipe)
    const entry = planned === undefined ? undefined : ledgerByRunId.get(planned.runId)
    const tupleOk =
      planned !== undefined &&
      entry !== undefined &&
      entry.recipe === planned.recipe &&
      entry.phase === 'regression' &&
      entry.variant === planned.variant
    const releaseOk = recipe !== 'notices-release' || entry?.releaseTraceOk === true
    const ok =
      tupleOk &&
      entry.result === 'Verified' &&
      entry.doctorPassed &&
      entry.evidenceExists &&
      entry.cleanupClean &&
      entry.logFileExists &&
      entry.buildTreeMatch !== false &&
      releaseOk
    const baseCount = input.baselineCounts?.get(recipe)
    const totalCount = verifiedByRecipeCounts.get(recipe) ?? 0
    const retrySuffix = entry?.retried === true ? ', retried=true' : ''
    const releaseSuffix = recipe === 'notices-release' ? `, releaseTrace=${String(entry?.releaseTraceOk === true)}` : ''
    const observed =
      entry === undefined
        ? 'missing'
        : `${entry.result} (doctor=${String(entry.doctorPassed)}, evidence=${String(entry.evidenceExists)}, clean=${String(entry.cleanupClean)}, log=${String(entry.logFileExists)}${releaseSuffix}${retrySuffix}, runs=${totalCount})`
    addRow(
      'Mapped recipe',
      recipe,
      recipe === 'notices-release'
        ? 'Verified + doctor + evidence + clean + log + releaseTrace'
        : 'Verified + doctor + evidence + clean + log',
      observed,
      baseCount === undefined ? 'Verified' : `Verified (${baseCount}x)`,
      ok,
    )
  }

  const extraPlanned = input.plannedRuns.filter((run) => run.phase !== 'regression')
  for (const planned of extraPlanned) {
    const entry = ledgerByRunId.get(planned.runId)
    const tupleOk =
      entry !== undefined &&
      entry.recipe === planned.recipe &&
      entry.phase === planned.phase &&
      entry.variant === planned.variant
    const smokeOk = planned.recipe !== 'packaged-smoke' || entry?.smokeClean === true
    const releaseOk = planned.recipe !== 'notices-release' || entry?.releaseTraceOk === true
    const requiresManualCli = MANUAL_CLI_TRANSCRIPT_RECIPES.has(planned.recipe)
    let manualCliOk = !requiresManualCli
    let manualCliMissing: string[] = []
    if (requiresManualCli && entry !== undefined) {
      let logContent: string | null = null
      try {
        logContent = existsSync(entry.logFile) ? readFileSync(entry.logFile, 'utf8') : null
      } catch {
        logContent = null
      }
      if (logContent === null) {
        manualCliOk = false
        manualCliMissing = [`log file absent or unreadable: ${entry.logFile}`]
      } else {
        const transcriptCheck = verifyManualCliTranscript(planned.recipe, logContent)
        manualCliOk = entry.manualCliTranscriptOk === true && transcriptCheck.ok
        manualCliMissing =
          transcriptCheck.missing.length > 0
            ? transcriptCheck.missing
            : entry.manualCliTranscriptOk === true
              ? []
              : ['manualCliTranscriptOk flag not true']
      }
    }
    const expectDoctor = !EXTRA_RECIPES_WITHOUT_HEALTHY_DOCTOR.has(planned.recipe)
    const doctorOk = !expectDoctor || entry?.doctorPassed === true
    const ok =
      tupleOk &&
      entry.result === 'Verified' &&
      entry.cleanupClean &&
      entry.evidenceExists &&
      entry.logFileExists &&
      entry.buildTreeMatch !== false &&
      doctorOk &&
      smokeOk &&
      releaseOk &&
      manualCliOk
    const baseCount = input.baselineCounts?.get(planned.recipe)
    const retrySuffix = entry?.retried === true ? ', retried=true' : ''
    const manualCliSuffix = requiresManualCli
      ? `, manualCli=${String(manualCliOk)}${manualCliMissing.length > 0 ? ` (missing: ${manualCliMissing.join(', ')})` : ''}`
      : ''
    const observed =
      entry === undefined
        ? 'missing'
        : `${entry.result} (doctor=${String(entry.doctorPassed)}, evidence=${String(entry.evidenceExists)}, clean=${String(entry.cleanupClean)}, log=${String(entry.logFileExists)}${planned.recipe === 'packaged-smoke' ? `, smoke=${String(entry.smokeClean === true)}` : ''}${planned.recipe === 'notices-release' ? `, releaseTrace=${String(entry.releaseTraceOk === true)}` : ''}${manualCliSuffix}${retrySuffix})`
    const expectedParts = [
      'Verified',
      ...(expectDoctor ? ['doctor'] : []),
      'evidence',
      'clean',
      'log',
      ...(planned.recipe === 'packaged-smoke' ? ['smoke'] : []),
      ...(planned.recipe === 'notices-release' ? ['releaseTrace'] : []),
      ...(requiresManualCli ? ['manualCliTranscript'] : []),
    ]
    addRow(
      `Extra (${planned.phase})`,
      `${planned.recipe} [${planned.variant}]`,
      expectedParts.join(' + '),
      observed,
      baseCount === undefined ? 'Verified' : `Verified (${baseCount}x in round 2)`,
      ok,
    )
  }

  if (input.leftovers.stage4aClean !== undefined) {
    addRow(
      'Audit',
      'stage 4a interim leftovers (pre-smoke)',
      '0 scratch, 0 procs, 0 containers, 0 listeners, 0 observer errors',
      input.leftovers.stage4aDetail ?? (input.leftovers.stage4aClean ? 'clean' : 'dirty'),
      'clean',
      input.leftovers.stage4aClean,
      `Stage 4a interim leftovers audit failed: ${input.leftovers.stage4aDetail ?? 'dirty'}`,
    )
  }

  const leftoversOk =
    input.leftovers.scratchRemaining.length === 0 &&
    input.leftovers.roundProcesses.length === 0 &&
    input.leftovers.containers.length === 0 &&
    input.leftovers.roundListeners.length === 0 &&
    input.leftovers.auditErrors.length === 0
  addRow(
    'Audit',
    'global leftovers',
    '0 scratch, 0 procs, 0 containers, 0 listeners, 0 observer errors',
    `${input.leftovers.scratchRemaining.length} scratch, ${input.leftovers.roundProcesses.length} procs, ${input.leftovers.containers.length} containers, ${input.leftovers.roundListeners.length} listeners, ${input.leftovers.auditErrors.length} errors`,
    '0 scratch, 0 procs, 0 containers, 0 listeners, 0 errors',
    leftoversOk,
    `Leftovers audit failed: scratch=[${input.leftovers.scratchRemaining.join(', ')}] procs=[${input.leftovers.roundProcesses.join(', ')}] containers=[${input.leftovers.containers.join(', ')}] listeners=[${input.leftovers.roundListeners.join(', ')}] errors=[${input.leftovers.auditErrors.join('; ')}]`,
  )

  const stampOk =
    input.stamps.startCommit === input.stamps.endCommit &&
    input.stamps.startTree === input.stamps.endTree &&
    input.stamps.startCodeTree === input.stamps.endCodeTree &&
    input.stamps.startStatus === input.stamps.endStatus &&
    input.stamps.runBuildTreeMismatches.length === 0
  addRow(
    'Audit',
    'tree stamp',
    `${input.stamps.startCommit.slice(0, 8)}/${input.stamps.startTree} unchanged (0 per-run mismatches)`,
    `${input.stamps.endCommit.slice(0, 8)}/${input.stamps.endTree} (codeMatch=${String(input.stamps.startCodeTree === input.stamps.endCodeTree)}, statusMatch=${String(input.stamps.startStatus === input.stamps.endStatus)}, runMismatches=${input.stamps.runBuildTreeMismatches.length})`,
    'start === end',
    stampOk,
    `Tree stamp changed during round: start=${input.stamps.startCommit.slice(0, 8)}/${input.stamps.startTree} end=${input.stamps.endCommit.slice(0, 8)}/${input.stamps.endTree} runMismatches=[${input.stamps.runBuildTreeMismatches.join(', ')}]`,
  )

  if (input.enforceNoProdDiff === true) {
    const prodOk = input.stamps.prodDiffError === null && input.stamps.prodDiffFiles.length === 0
    addRow(
      'Audit',
      'scoped prod diff',
      '0 files (0 git errors)',
      input.stamps.prodDiffError === null
        ? `${input.stamps.prodDiffFiles.length} files`
        : `git error: ${input.stamps.prodDiffError}`,
      '0 files',
      prodOk,
      input.stamps.prodDiffError === null
        ? `Production files modified: ${input.stamps.prodDiffFiles.join(', ')}`
        : `Scoped prod diff check failed: ${input.stamps.prodDiffError}`,
    )
  }

  const verdict: RoundVerdict = failures.length > 0 ? 'FAIL' : fullRound ? 'PASS' : 'PARTIAL'

  const headerLines: string[] = []
  if (!fullRound) {
    headerLines.push(
      verdict === 'FAIL'
        ? '# FAILED PARTIAL VERIFICATION RUN — NOT A FULL ROUND'
        : '# PARTIAL VERIFICATION RUN — NOT A FULL ROUND',
    )
    headerLines.push('')
    headerLines.push(`> Partial reasons: ${partialReasons.join('; ')}`)
    if (outOfScopeNotes.length > 0) {
      headerLines.push(`> Out of scope: ${outOfScopeNotes.join('; ')}`)
    }
  } else {
    headerLines.push(`# Verification Round Parity Report (${verdict})`)
  }
  headerLines.push('')
  if (input.execution !== undefined) {
    headerLines.push(
      `- Mode: ${fullRound ? 'Full round' : 'Partial round'} | Concurrency: web=${input.execution.concurrency.web}, ledger=${input.execution.concurrency.ledger}, electron=${input.execution.concurrency.electron}`,
    )
    if (input.execution.flagsSummary !== '') {
      headerLines.push(`- Flags: \`${input.execution.flagsSummary}\``)
    }
    headerLines.push('')
  }

  const notes: string[] = []
  for (const gate of input.gates) {
    if (gate.knownFlakeNote !== undefined) {
      notes.push(`- Gate \`${gate.name}\`: ${gate.knownFlakeNote}`)
    }
  }
  for (const entry of input.ledger) {
    if (entry.retried === true) {
      notes.push(`- Run \`${entry.run}\` (\`${entry.recipe}\`): ${entry.retryNote ?? 'retried once'}`)
    }
  }
  for (const pass of input.unitPasses) {
    if (pass.overThirdTimeout.length > 0) {
      notes.push(
        `- Unit pass ${pass.pass} over 1/3 timeout (${pass.overThirdTimeout.length}): ${pass.overThirdTimeout.map((item) => `${item.title} (${item.durationMs}/${item.timeoutMs}ms)`).join('; ')}`,
      )
    }
  }
  if (notes.length > 0) {
    headerLines.push('## Notable Events (Retries, Flakes, Slow Tests)')
    headerLines.push('')
    headerLines.push(...notes)
    headerLines.push('')
  }

  const markdownLines = [
    ...headerLines,
    '| Category | Item | Baseline (Round 2) | Expected | Observed | Status |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      (row) =>
        `| ${row.category} | ${row.item} | ${row.baseline} | ${row.expected} | ${row.observed} | ${row.status} |`,
    ),
  ]

  return {
    ok: failures.length === 0,
    fullRound,
    verdict,
    failures,
    rows,
    markdown: `${markdownLines.join('\n')}\n`,
  }
}
