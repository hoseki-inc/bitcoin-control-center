import { readArgs } from './args'
import {
  DEFAULT_STRIKE_STATE,
  HELPER,
  type StrikeState,
  StrikeStateSchema,
  fail,
  readJsonFile,
  readJsonOrThrow,
  runPaths,
  selectRunId,
  trackHelperStats,
  writeJson,
} from './run'

// Sets what the run's fake Strike API answers. The fake reads the file on every request, so a change shows on the
// app's next Strike call (connect, Refresh Balance or the scheduled refresh).

const recordHelperStats = trackHelperStats('strike')
const USAGE = `${HELPER} strike [--run <id>] set --main <btc> [--stack "<name>=<btc>"]... | revoke | restore [--key <key>]`

const { values, positionals } = readArgs(
  {
    run: { type: 'string' },
    main: { type: 'string' },
    stack: { type: 'string', multiple: true },
    key: { type: 'string' },
  },
  {
    usage: USAGE,
    flags: {
      run: 'Run to act on; needed when this checkout has more than one.',
      main: 'With set: the bitcoin balance outside Stacks, in BTC.',
      stack: 'With set: one Stack as "<name>=<btc>"; repeat for each Stack, in the order Strike lists them.',
      key: 'With restore: accept only this API key, so an app still using an older key gets 401.',
    },
  },
  1,
)

const BTC = /^\d+(\.\d{1,8})?$/

function parseStack(entry: string): StrikeState['stacks'][number] {
  const split = entry.lastIndexOf('=')
  const name = entry.slice(0, split).trim()
  const amount = entry.slice(split + 1).trim()
  if (split <= 0 || name === '' || !BTC.test(amount)) {
    fail(`A Stack is "<name>=<btc>", like "House fund=0.042": ${entry}`)
  }
  return { name, amount }
}

const [action] = positionals
const paths = runPaths(selectRunId(values.run))
recordHelperStats(paths.runId)
const current = readJsonOrThrow(readJsonFile(StrikeStateSchema, paths.strikeFile)) ?? DEFAULT_STRIKE_STATE

let next: StrikeState
if (action === 'set') {
  const main = values.main ?? fail(`set needs --main. Usage: ${USAGE}`)
  if (!BTC.test(main)) {
    fail(`--main is a BTC amount like 0.0125: ${main}`)
  }
  if (values.key !== undefined) {
    fail(`--key goes with restore. Usage: ${USAGE}`)
  }
  next = { ...current, main, stacks: (values.stack ?? []).map(parseStack) }
} else if ((action === 'revoke' || action === 'restore') && values.main === undefined && values.stack === undefined) {
  const onlyKey = action === 'restore' ? values.key : undefined
  if (values.key !== undefined && (action === 'revoke' || !/^\S+$/.test(values.key))) {
    fail(`--key is one API key with no spaces and goes with restore. Usage: ${USAGE}`)
  }
  next = { revoked: action === 'revoke', main: current.main, stacks: current.stacks }
  if (onlyKey !== undefined) {
    next.onlyKey = onlyKey
  }
} else {
  fail(`Usage: ${USAGE}`)
}
writeJson(paths.strikeFile, next)
const stacks = next.stacks.map((stack) => `${stack.name} ${stack.amount}`).join(', ')
console.log(
  next.revoked
    ? 'Strike now refuses the API key (401).'
    : action === 'restore' && next.onlyKey !== undefined
      ? 'Strike now accepts only the given API key.'
      : `Strike now reports ${next.main} BTC${stacks === '' ? ' and no Stacks' : `, Stacks: ${stacks}`}.`,
)
