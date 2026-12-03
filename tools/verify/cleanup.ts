import { readArgs } from './args'
import { type CleanupSummary, cleanupRunResources, fail, runPaths, selectRunId, trackHelperStats } from './run'

const recordHelperStats = trackHelperStats('cleanup')
const paths = runPaths(selectRunId(readArgs({ run: { type: 'string' } }).values.run))
recordHelperStats(paths.runId)
let summary: CleanupSummary
try {
  summary = await cleanupRunResources(paths)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
if (!summary.ok) {
  for (const error of summary.errors) {
    console.error(error)
  }
  process.exit(1)
}
