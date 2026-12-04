import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readArgs } from './args'
import { fail, readRunState, requireJsonFile, resolveDataDir, runPaths, selectRunId, trackHelperStats } from './run'

const recordHelperStats = trackHelperStats('query')
const { values } = readArgs(
  { run: { type: 'string' }, sql: { type: 'string' } },
  {
    usage:
      'helpers/verify query --sql "SELECT ..." [--run <id>]. Prints rows from the run\'s database as JSON, read-only.',
    flags: { run: 'Run to act on; needed when this checkout has more than one.', sql: 'The read-only SQL to run.' },
  },
)
const paths = runPaths(selectRunId(values.run))
recordHelperStats(paths.runId)
const { sql } = values
if (sql === undefined || !/^\s*(select|with)\b/i.test(sql)) {
  fail('Pass one read-only statement: --sql "SELECT ..."')
}

const state = requireJsonFile(readRunState(paths))
const database = new DatabaseSync(join(resolveDataDir(paths, state), 'sentinel.db'), { readOnly: true })
try {
  console.log(JSON.stringify(database.prepare(sql).all(), null, 2))
} catch (error) {
  fail(`Query failed: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  database.close()
}
