import { readArgs } from './args'
import { applyRunFault } from './fault-apply'
import { activeFaults } from './rules'
import {
  FAULT_MODES,
  FAULT_TARGETS,
  type FaultMode,
  type FaultTarget,
  type Faults,
  HELPER,
  fail,
  runPaths,
  selectRunId,
  trackHelperStats,
} from './run'

const recordHelperStats = trackHelperStats('fault')
const USAGE = `Usage: ${HELPER} fault [--run <id>] ${FAULT_TARGETS.join('|')} ${FAULT_MODES.join('|')}`

const { values, positionals } = readArgs(
  { run: { type: 'string' } },
  {
    usage: USAGE.replace('Usage: ', ''),
    flags: { run: 'Run to act on; needed when this checkout has more than one.' },
  },
  2,
)
const isTarget = (word: string | undefined): word is FaultTarget => FAULT_TARGETS.some((target) => target === word)
const isMode = (word: string | undefined): word is FaultMode => FAULT_MODES.some((mode) => mode === word)
const [target, mode] = positionals
if (!isTarget(target) || !isMode(mode)) {
  fail(USAGE)
}
const paths = runPaths(selectRunId(values.run))
recordHelperStats(paths.runId)
let next: Faults
try {
  next = await applyRunFault(paths, target, mode)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
const active = activeFaults(next)
console.log(active.length === 0 ? 'The fakes behave normally.' : `Faults now: ${active.join(', ')}.`)
