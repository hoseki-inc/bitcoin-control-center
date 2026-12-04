import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readArgs } from '../args'
import { type BridgeRecord, TREZOR_MODELS, checkId, fail, processGroup } from '../run'
import { BRIDGE_MODES } from './ledger-bridge'
import { bundleTrezorShim, startTrezorBridge } from './trezor-bridge'

const { values } = readArgs(
  {
    run: { type: 'string' },
    model: { type: 'string' },
    agent: { type: 'string' },
    target: { type: 'string' },
    mode: { type: 'string' },
    'socks-proxy': { type: 'boolean' },
    'allowed-origin': { type: 'string' },
    'agent-token-file': { type: 'string' },
    'record-file': { type: 'string' },
  },
  {
    usage:
      'trezor-bridge-daemon.ts --run <id> --model <model> --agent <url> --target <url> --mode manual|auto. Started by emulator start --bridge.',
    flags: {
      run: 'The run this bridge belongs to.',
      model: 'Device model.',
      agent: 'Emulator agent URL (loopback).',
      target: 'Sentinel URL to proxy (loopback).',
      mode: 'manual or auto approval.',
      'socks-proxy': "Route outbound requests through the run's SOCKS proxy.",
      'allowed-origin': 'Origin allowed to open the Connect socket.',
      'agent-token-file': "File holding the agent's token.",
      'record-file': 'Where to write the bridge record.',
    },
  },
)
const model =
  TREZOR_MODELS.find((candidate) => candidate === values.model) ??
  fail(`--model ${TREZOR_MODELS.join('|')} is required`)
const mode = BRIDGE_MODES.find((candidate) => candidate === values.mode) ?? fail('--mode manual|auto is required')
checkId('Run', values.run ?? fail('--run is required'))
const loopback = (url: string | undefined): string =>
  url !== undefined && /^http:\/\/127\.0\.0\.1:\d+$/.test(url)
    ? url
    : fail(`expected an http://127.0.0.1:<port> URL, got ${String(url)}`)

const agentTokenFile = values['agent-token-file'] ?? fail('--agent-token-file is required')
const recordFile = values['record-file'] ?? fail('--record-file is required')
const agentToken = readFileSync(agentTokenFile, 'utf8').trim()
if (agentToken === '') {
  fail(`empty agent token file ${agentTokenFile}`)
}

const token = randomBytes(32).toString('hex')
const myPid = processGroup(process.pid) ?? process.pid
const temp = `${recordFile}.${process.pid}.tmp`

const bridge = await startTrezorBridge({
  target: loopback(values.target),
  agentUrl: loopback(values.agent),
  agentToken,
  model,
  mode,
  token,
  socksProxy: values['socks-proxy'] === true,
  allowedOrigin: values['allowed-origin'],
  shim: await bundleTrezorShim(),
  log: (line) => {
    console.log(`${new Date().toISOString()} ${line}`)
  },
})

let shuttingDown = false
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.once(signal, () => {
    if (shuttingDown) {
      return
    }
    shuttingDown = true
    void bridge.close().finally(() => {
      rmSync(recordFile, { force: true })
      process.exit(0)
    })
  })
}

const recordPayload: BridgeRecord = {
  pid: myPid,
  drivePort: bridge.drivePort,
  controlPort: bridge.controlPort,
  token,
}
if (bridge.socksPort !== undefined) {
  recordPayload.socksPort = bridge.socksPort
}
if (bridge.proxyNonce !== undefined) {
  recordPayload.proxyNonce = bridge.proxyNonce
}
writeFileSync(temp, `${JSON.stringify(recordPayload)}\n`, { mode: 0o600 })
renameSync(temp, recordFile)
const socksPart = bridge.socksPort === undefined ? '' : `, socks5 127.0.0.1:${bridge.socksPort}`
console.log(
  `Trezor bridge for ${model} (${mode}): drive http://127.0.0.1:${bridge.drivePort}, control port ${bridge.controlPort}${socksPart}`,
)
