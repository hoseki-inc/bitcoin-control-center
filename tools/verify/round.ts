import { resolve } from 'node:path'
import { readArgs } from './args'
import {
  RoundUsageError,
  detectHostLaneCaps,
  formatDuration,
  resolveLaneConcurrency,
  runVerificationRound,
} from './round-runner'
import { EVIDENCE_ROOT, checkId, newRunId } from './run'

const { values } = readArgs(
  {
    prefix: { type: 'string' },
    out: { type: 'string' },
    'web-concurrency': { type: 'string' },
    'ledger-concurrency': { type: 'string' },
    'trezor-concurrency': { type: 'string' },
    'electron-concurrency': { type: 'string' },
    compare: { type: 'string' },
    only: { type: 'string' },
    'skip-gates': { type: 'boolean' },
    'require-no-prod-diff': { type: 'boolean' },
    'no-prod-diff': { type: 'boolean' },
    'allow-partial': { type: 'boolean' },
    'inject-fail-recipe': { type: 'string' },
    'inject-stamp-change': { type: 'boolean' },
    'inject-leaked-process': { type: 'boolean' },
    'inject-watchdog-ms': { type: 'string' },
  },
  {
    usage:
      'helpers/verify round --prefix <fresh-prefix> --out <empty dir>. Runs the full verification round; exit 0 only for a complete PASS, 1 for a failure, 2 for a usage error or a partial run.',
    flags: {
      prefix: "Fresh prefix for this round's run IDs.",
      out: 'Fresh or empty folder for parity.md, results.jsonl and round-summary.json.',
      'web-concurrency': 'Web journeys at once (default 4).',
      'ledger-concurrency': 'Ledger journeys at once (default 2).',
      'trezor-concurrency': 'Trezor journeys at once (default 2).',
      'electron-concurrency': 'Electron journeys at once (default 2).',
      compare: "A previous round's results.jsonl, to show its counts in parity.md.",
      only: 'Comma-separated recipes to run; makes the round partial (exit 2 when it passes).',
      'skip-gates': 'Skip the lint, type and test gates; makes the round partial.',
      'require-no-prod-diff': 'Fail if apps/, packages/, desktop/src, start9/ or umbrel/ have changes.',
      'no-prod-diff': 'Same as --require-no-prod-diff.',
      'allow-partial': 'Mark the round partial even when it selects everything (skips the locked-display refusal).',
      'inject-fail-recipe': 'Test hook: force this recipe to fail.',
      'inject-stamp-change': 'Test hook: change the tree stamp mid-round.',
      'inject-leaked-process': 'Test hook: leave a process behind.',
      'inject-watchdog-ms': 'Test hook: shorten the watchdog.',
    },
  },
)

function parseOptionalPositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) {
    return undefined
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 16) {
    console.error(`${flag} must be an integer between 1 and 16 (got ${raw})`)
    process.exit(2)
  }
  return value
}

function parseOptionalMs(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) {
    return undefined
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 100 || value > 600_000) {
    console.error(`${flag} must be an integer between 100 and 600000 (got ${raw})`)
    process.exit(2)
  }
  return value
}

const prefix = checkId('Prefix', values.prefix ?? `round-${newRunId()}`)
const outDir = resolve(values.out ?? resolve(EVIDENCE_ROOT, prefix))
const laneCapsInfo = resolveLaneConcurrency(detectHostLaneCaps(), {
  web: parseOptionalPositiveInt(values['web-concurrency'], '--web-concurrency'),
  ledger: parseOptionalPositiveInt(values['ledger-concurrency'], '--ledger-concurrency'),
  trezor: parseOptionalPositiveInt(values['trezor-concurrency'], '--trezor-concurrency'),
  electron: parseOptionalPositiveInt(values['electron-concurrency'], '--electron-concurrency'),
})
const {
  web: webConcurrency,
  ledger: ledgerConcurrency,
  trezor: trezorConcurrency,
  electron: electronConcurrency,
} = laneCapsInfo.resolved
const onlyRecipes =
  values.only === undefined
    ? undefined
    : values.only
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)

let result: Awaited<ReturnType<typeof runVerificationRound>>
try {
  result = await runVerificationRound({
    prefix,
    outDir,
    webConcurrency,
    ledgerConcurrency,
    trezorConcurrency,
    electronConcurrency,
    laneCapsInfo,
    compareBaselinePath: values.compare === undefined ? undefined : resolve(values.compare),
    onlyRecipes,
    skipGates: values['skip-gates'] === true,
    enforceNoProdDiff: values['require-no-prod-diff'] === true || values['no-prod-diff'] === true,
    allowPartial: values['allow-partial'] === true,
    injectFailRecipe: values['inject-fail-recipe'],
    injectStampChange: values['inject-stamp-change'] === true,
    injectLeakedProcess: values['inject-leaked-process'] === true,
    injectWatchdogMs: parseOptionalMs(values['inject-watchdog-ms'], '--inject-watchdog-ms'),
  })
} catch (error) {
  if (error instanceof RoundUsageError) {
    console.error(`Usage error: ${error.message}`)
    process.exit(2)
  }
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const { summary, parity } = result
const banner =
  summary.verdict === 'PASS'
    ? 'PASS'
    : summary.verdict === 'PARTIAL'
      ? 'PARTIAL (NOT A FULL ROUND)'
      : summary.fullRound
        ? summary.verdict
        : `${summary.verdict} (PARTIAL SCOPE — NOT A FULL ROUND)`
console.log(`\n=== VERIFICATION ROUND ${banner} (${formatDuration(summary.wallTimeMs)}) ===`)
console.log(`Output: ${summary.outDir}`)
console.log(`Runs:   ${summary.verifiedCount}/${summary.ledgerCount} Verified (${summary.failedCount} Failed)`)
console.log(
  `Stamp:  ${summary.stamps.startCommit.slice(0, 8)}/${summary.stamps.startTree} -> ${summary.stamps.endCommit.slice(0, 8)}/${summary.stamps.endTree}`,
)
if (summary.partialReasons.length > 0) {
  console.log(`Scope:  PARTIAL (${summary.partialReasons.join('; ')})`)
}
if (summary.laneCaps !== undefined) {
  const { inputs, defaults, resolved } = summary.laneCaps
  console.log(
    `Lanes:  web=${resolved.web} ledger=${resolved.ledger} electron=${resolved.electron} (host cpus=${inputs.cpus}, dockerCpus=${inputs.dockerCpus} [${inputs.dockerCpusSource}], defaults=${defaults.web}/${defaults.ledger}/${defaults.electron})`,
  )
}
if (summary.lowHeadroomJourneys !== undefined && summary.lowHeadroomJourneys.length > 0) {
  console.log('\nLow-headroom journeys (<25% headroom, report only):')
  for (const item of summary.lowHeadroomJourneys) {
    console.log(
      `  - ${item.run} ${item.recipe} (${item.variant}): ${(item.elapsedMs / 1_000).toFixed(1)}s / ${(item.budgetMs / 1_000).toFixed(0)}s (headroom ${item.headroomPct.toFixed(1)}%)`,
    )
  }
}
console.log('\nPhase timings:')
for (const timing of summary.phaseTimings) {
  console.log(`  - ${timing.phase}: ${formatDuration(timing.durationMs)}`)
}
if (summary.unitPasses.length > 0) {
  console.log('\nUnit passes:')
  for (const pass of summary.unitPasses) {
    const slow = pass.slowest
      .map((item) => `${item.title.slice(0, 60)} (${item.durationMs}/${item.timeoutMs}ms)`)
      .join(' · ')
    console.log(
      `  - unit${pass.pass}${pass.loaded ? ' (8x load)' : ''}: ${formatDuration(pass.durationMs)}, ${pass.passed} passed, ${pass.failed} failed, ${pass.skipped} skipped, overThird=${pass.overThirdTimeout.length}${slow === '' ? '' : ` | ${slow}`}`,
    )
  }
}
if (summary.live !== null) {
  console.log(
    `\nLive Speculos: ${formatDuration(summary.live.durationMs)}, ${summary.live.passed} passed, ${summary.live.failed} failed, ${summary.live.afterLiveContainers.length} leftover containers`,
  )
}
console.log(`\nParity report: ${resolve(summary.outDir, 'parity.md')}`)
if (summary.pendingCoverage.length > 0) {
  console.log('\nPending coverage (not counted as PASS):')
  for (const item of summary.pendingCoverage) {
    console.log(`  - PENDING: ${item}`)
  }
}
if (!parity.ok) {
  console.error('\nParity / round failures:')
  for (const failure of parity.failures) {
    console.error(`  - ${failure}`)
  }
  process.exit(1)
}
if (!summary.fullRound) {
  console.error('\nPartial run completed its selected scope but is NOT a full verification round (exiting 2).')
  process.exit(2)
}
process.exit(0)
