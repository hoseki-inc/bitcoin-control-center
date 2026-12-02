import { resolve } from 'node:path'
import { readArgs } from './args'
import { RoundUsageError, formatDuration, runVerificationRound } from './round-runner'
import { EVIDENCE_ROOT, checkId, newRunId } from './run'

const { values } = readArgs({
  prefix: { type: 'string' },
  out: { type: 'string' },
  'web-concurrency': { type: 'string' },
  'ledger-concurrency': { type: 'string' },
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
})

function parsePositiveInt(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) {
    return fallback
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
const webConcurrency = parsePositiveInt(values['web-concurrency'], 6, '--web-concurrency')
const ledgerConcurrency = parsePositiveInt(values['ledger-concurrency'], 3, '--ledger-concurrency')
const electronConcurrency = parsePositiveInt(values['electron-concurrency'], 2, '--electron-concurrency')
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
    electronConcurrency,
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
