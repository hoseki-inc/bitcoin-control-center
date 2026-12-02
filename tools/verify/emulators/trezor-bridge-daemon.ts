import { randomBytes } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { readArgs } from '../args'
import {
  TREZOR_MODELS,
  TrezorAgentRecordSchema,
  checkId,
  fail,
  processGroup,
  readJsonFile,
  runPaths,
  trezorAgentRecordFile,
  trezorBridgeRecordFile,
} from '../run'
import { BRIDGE_MODES } from './ledger-bridge'
import { bundleTrezorShim, startTrezorBridge } from './trezor-bridge'

const { values } = readArgs({
  run: { type: 'string' },
  model: { type: 'string' },
  agent: { type: 'string' },
  target: { type: 'string' },
  mode: { type: 'string' },
})
const model =
  TREZOR_MODELS.find((candidate) => candidate === values.model) ?? fail('--model safe5|safe3|modelt is required')
const mode = BRIDGE_MODES.find((candidate) => candidate === values.mode) ?? fail('--mode manual|auto is required')
const paths = runPaths(checkId('Run', values.run ?? fail('--run is required')))
const loopback = (url: string | undefined): string =>
  url !== undefined && /^http:\/\/127\.0\.0\.1:\d+$/.test(url)
    ? url
    : fail(`expected an http://127.0.0.1:<port> URL, got ${String(url)}`)

const agentRecordResult = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
if (agentRecordResult.status !== 'ok') {
  fail(`missing or invalid trezor-agent.json in ${paths.runDir}`)
}
const agentRecord = agentRecordResult.value

const token = randomBytes(32).toString('hex')
const bridge = await startTrezorBridge({
  target: loopback(values.target),
  agentUrl: loopback(values.agent),
  agentToken: agentRecord.token,
  model,
  mode,
  token,
  shim: await bundleTrezorShim(),
  log: (line) => {
    console.log(`${new Date().toISOString()} ${line}`)
  },
})

const file = trezorBridgeRecordFile(paths)
const temp = `${file}.${process.pid}.tmp`
writeFileSync(
  temp,
  `${JSON.stringify({ pid: processGroup(process.pid) ?? process.pid, drivePort: bridge.drivePort, controlPort: bridge.controlPort, token })}\n`,
  { mode: 0o600 },
)
renameSync(temp, file)
console.log(
  `Trezor bridge for ${model} (${mode}): drive http://127.0.0.1:${bridge.drivePort}, control port ${bridge.controlPort}`,
)

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.once(signal, () => {
    void bridge.close().finally(() => {
      rmSync(file, { force: true })
      process.exit(0)
    })
  })
}
