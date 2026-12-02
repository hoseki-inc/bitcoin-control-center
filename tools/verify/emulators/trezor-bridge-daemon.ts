import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readArgs } from '../args'
import {
  BridgeRecordSchema,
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
  'agent-token-file': { type: 'string' },
  'record-file': { type: 'string' },
})
const model =
  TREZOR_MODELS.find((candidate) => candidate === values.model) ?? fail('--model safe5|safe3|modelt is required')
const mode = BRIDGE_MODES.find((candidate) => candidate === values.mode) ?? fail('--mode manual|auto is required')
const paths = runPaths(checkId('Run', values.run ?? fail('--run is required')))
const loopback = (url: string | undefined): string =>
  url !== undefined && /^http:\/\/127\.0\.0\.1:\d+$/.test(url)
    ? url
    : fail(`expected an http://127.0.0.1:<port> URL, got ${String(url)}`)

const agentToken = ((): string => {
  if (values['agent-token-file'] !== undefined) {
    const raw = readFileSync(values['agent-token-file'], 'utf8').trim()
    if (raw === '') {
      fail(`empty agent token file ${values['agent-token-file']}`)
    }
    return raw
  }
  const agentRecordResult = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
  if (agentRecordResult.status !== 'ok') {
    fail(`missing or invalid trezor-agent.json in ${paths.runDir}`)
  }
  return agentRecordResult.value.token
})()

const token = randomBytes(32).toString('hex')
const myPid = processGroup(process.pid) ?? process.pid
const canonicalFile = trezorBridgeRecordFile(paths)
const recordFile = values['record-file'] ?? canonicalFile
const temp = `${recordFile}.${process.pid}.tmp`

const bridge = await startTrezorBridge({
  target: loopback(values.target),
  agentUrl: loopback(values.agent),
  agentToken,
  model,
  mode,
  token,
  shim: await bundleTrezorShim(),
  log: (line) => {
    console.log(`${new Date().toISOString()} ${line}`)
  },
})

const cleanupRecordIfOwned = (): void => {
  if (recordFile !== canonicalFile) {
    rmSync(recordFile, { force: true })
  }
  const canonical = readJsonFile(BridgeRecordSchema, canonicalFile)
  if (canonical.status === 'ok' && canonical.value.pid === myPid) {
    rmSync(canonicalFile, { force: true })
  }
}

let shuttingDown = false
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.once(signal, () => {
    if (shuttingDown) {
      return
    }
    shuttingDown = true
    void bridge.close().finally(() => {
      cleanupRecordIfOwned()
      process.exit(0)
    })
  })
}

writeFileSync(
  temp,
  `${JSON.stringify({ pid: myPid, drivePort: bridge.drivePort, controlPort: bridge.controlPort, token })}\n`,
  { mode: 0o600 },
)
renameSync(temp, recordFile)
console.log(
  `Trezor bridge for ${model} (${mode}): drive http://127.0.0.1:${bridge.drivePort}, control port ${bridge.controlPort}`,
)
