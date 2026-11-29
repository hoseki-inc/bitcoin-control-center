import { withFault } from './rules'
import {
  type FaultMode,
  type FaultTarget,
  type Faults,
  HELPER,
  NO_FAULTS,
  type RunPaths,
  invalidMessage,
  readAppliedFaults,
  readJsonOrThrow,
  wait,
  withRunLock,
} from './run'

const APPLY_TIMEOUT_MS = 5_000

export async function applyRunFault(paths: RunPaths, target: FaultTarget, mode: FaultMode): Promise<Faults> {
  const next = await withRunLock(paths, (tracking) => {
    const applied = readAppliedFaults(paths)
    if (applied.status === 'invalid') {
      throw new Error(`${invalidMessage(applied)}. Clean up this run and launch a new one.`)
    }
    const faults = withFault(applied.status === 'ok' ? applied.value : NO_FAULTS, target, mode)
    tracking.writeFaults(faults)
    return faults
  })

  const deadline = Date.now() + APPLY_TIMEOUT_MS
  while (readJsonOrThrow(readAppliedFaults(paths))?.seq !== next.seq) {
    if (Date.now() > deadline) {
      throw new Error(
        `The fakes did not apply the change. Is the run alive? Check ${HELPER} doctor and ${paths.requestLog}`,
      )
    }
    await wait(50)
  }
  return next
}
