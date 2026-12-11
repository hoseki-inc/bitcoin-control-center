import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import WebSocket from 'ws'
import { z } from 'zod'
import { readArgs } from './args'
import { VERIFY_PIN, sentinelClient, signIn } from './client'
import { type KeptBridge, bridgeModeNow } from './emulators/ledger'
import { bridgeControl } from './emulators/ledger-bridge'
import { startLedger } from './emulators/ledger-launch'
import { probeTrezorProxyNonce, trezorBridgeControl } from './emulators/trezor-bridge'
import { startTrezor } from './emulators/trezor-launch'
import { describeBundle } from './evidence-record'
import { withLock } from './lock'
import { ChildEnv, runToLog, startGroup } from './process'
import { type LiveEmulator, launchDecision, webBuildEnv } from './rules'
import {
  BridgeRecordSchema,
  type BundleProvenance,
  DEFAULT_TREZOR_MODEL,
  DEFAULT_TREZOR_SEED,
  EMULATOR_SEED_NAMES,
  EVIDENCE_ROOT,
  type EmulatorState,
  FakesRecordSchema,
  HELPER,
  LEDGER_MODELS,
  REPO_ROOT,
  type RecordedProcess,
  type RunState,
  TREZOR_MODELS,
  boundPort,
  bridgeRecordFile,
  buildStampAsync,
  canonicalizePath,
  fail,
  invalidMessage,
  isOurProcess,
  newRunId,
  ownsProcessOnPort,
  portLeaseDir,
  portOwnedBy,
  processIdentity,
  processStartTime,
  readBundleProvenance,
  readJsonFile,
  readProcessesFile,
  readRunState,
  recordProcess,
  removeRunContainers,
  requireJsonFile,
  runPaths,
  servesWebApp,
  stopProcess,
  trackHelperStats,
  trezorBridgeRecordFile,
  verifyCapableBundleProblem,
  wait,
  withRunLock,
  writeRunState,
} from './run'
import { seedDormantTor } from './tor-fixture'
import { prepareSentinelBuild, prepareWebBuild, sentinelEsbuildArgs } from './web-build-cache'

const recordHelperStats = trackHelperStats('launch')

// Starts Control Center for verification: the web app built into the run folder, served by Sentinel from source
// on a free port, against the local fakes on an empty data folder. Never touches `pnpm dev` or its data.
// With --desktop, Sentinel and the web app run as the desktop app does (`pnpm dev:desktop`), so Settings shows the
// desktop-only sections; there is no Electron shell. With --pin, PINs are on as on Umbrel, and launch sets the run's
// test PIN (VERIFY_PIN in client.ts), which the helper commands sign in with. With --emulator ledger, a Speculos Ledger
// and its bridge start too, and the app is opened at the bridge's drive URL, where it can reach the device.

const TSX = join(REPO_ROOT, 'node_modules/.bin/tsx')
const VITE = join(REPO_ROOT, 'node_modules/.bin/vite')
const ESBUILD = join(REPO_ROOT, 'node_modules/.bin/esbuild')
const READY_TIMEOUT_MS = 90_000
const DEFAULT_MAC_APP = join(REPO_ROOT, 'desktop/release/mac-arm64/Bitcoin Control Center.app')
const CdpTargetListSchema = z.array(
  z.object({ type: z.string(), url: z.string(), webSocketDebuggerUrl: z.string().optional() }),
)

const { values } = readArgs(
  {
    run: { type: 'string' },
    'tor-dormant': { type: 'boolean' },
    fresh: { type: 'boolean' },
    desktop: { type: 'boolean' },
    pin: { type: 'boolean' },
    electron: { type: 'boolean' },
    app: { type: 'string' },
    'setup-pin-in-ui': { type: 'boolean' },
    'release-tag': { type: 'string' },
    emulator: { type: 'string' },
    'ledger-model': { type: 'string' },
    'trezor-model': { type: 'string' },
    'emulator-seed': { type: 'string' },
    'auto-approve': { type: 'boolean' },
  },
  {
    usage:
      'helpers/verify launch [--fresh] [--desktop | --pin | --electron ...] [--emulator ledger|trezor ...]. Starts a run and prints its ID and URL.',
    flags: {
      run: 'Run ID (default: a new one).',
      'tor-dormant': 'Validate and seed dormant Tor before Electron starts.',
      fresh: 'Start with an empty app: skip the seed, for onboarding and empty-state journeys.',
      desktop: 'Run Sentinel and the web app as the desktop app does, in your browser (for desktop-web features).',
      pin: "Turn on PINs with Umbrel rules; the run's test PIN is 246813.",
      electron: 'Build and launch the packaged macOS app, driven over CDP (for electron and packaged features).',
      app: 'With --electron: reuse this prebuilt .app.',
      'setup-pin-in-ui': 'With --electron: leave the PIN unset so the first-run PIN setup is driven in the app.',
      'release-tag': 'With --electron: serve this tag from the fake /latest.json (release checks are off otherwise).',
      emulator: 'Also start a ledger or trezor emulator and its bridge; drive the open: URL it prints.',
      'ledger-model': 'flex (default), nanosp, nanox or stax.',
      'trezor-model': 'safe5 (default), safe3, modelt, safe3-t2b1, safe7 or one.',
      'emulator-seed': 'primary, secondary or empty.',
      'auto-approve': 'The bridge approves every device prompt itself until the first press or reject.',
    },
  },
)
const runId = values.run ?? newRunId()
const fresh = values.fresh === true
const desktop = values.desktop === true
const pin = values.pin === true
const electron = values.electron === true
if (values['tor-dormant'] === true && !electron) {
  fail('--tor-dormant requires --electron')
}
const appPath = values.app
const setupPinInUi = values['setup-pin-in-ui'] === true
const releaseTag = values['release-tag']
const emulator = values.emulator
const ledgerModel = values['ledger-model'] ?? 'flex'
const trezorModelInput = values['trezor-model'] ?? DEFAULT_TREZOR_MODEL
const emulatorSeed = values['emulator-seed'] ?? (emulator === 'trezor' ? DEFAULT_TREZOR_SEED : 'primary')
const autoApprove = values['auto-approve'] === true

if (electron && desktop) {
  fail('--electron and --desktop do not combine.')
}
if (electron && pin) {
  fail('--electron and --pin do not combine: the packaged desktop app already enables desktop PINs.')
}
if (desktop && pin) {
  // The desktop app turns PINs on through its own launcher, which verify doesn't run.
  fail('--desktop and --pin do not combine: the desktop PIN needs the Electron shell.')
}
if ((appPath !== undefined || setupPinInUi || releaseTag !== undefined) && !electron) {
  fail('--app, --setup-pin-in-ui, and --release-tag require --electron.')
}
if (emulator !== undefined && emulator !== 'ledger' && emulator !== 'trezor') {
  fail(`--emulator ${emulator} is not available; expected --emulator ledger or --emulator trezor.`)
}
if (
  emulator === undefined &&
  (values['ledger-model'] !== undefined ||
    values['trezor-model'] !== undefined ||
    values['emulator-seed'] !== undefined ||
    autoApprove)
) {
  fail('--ledger-model, --trezor-model, --emulator-seed and --auto-approve require --emulator ledger|trezor.')
}
if (emulator === 'ledger' && values['trezor-model'] !== undefined) {
  fail('--trezor-model requires --emulator trezor.')
}
if (emulator === 'trezor' && values['ledger-model'] !== undefined) {
  fail('--ledger-model requires --emulator ledger.')
}
const model =
  LEDGER_MODELS.find((candidate) => candidate === ledgerModel) ??
  fail(`--ledger-model must be ${LEDGER_MODELS.join(' or ')}.`)
const trezorModel =
  TREZOR_MODELS.find((candidate) => candidate === trezorModelInput) ??
  fail(`--trezor-model must be ${TREZOR_MODELS.join(', ')}.`)
const seed =
  EMULATOR_SEED_NAMES.find((candidate) => candidate === emulatorSeed) ??
  fail(`--emulator-seed must be ${EMULATOR_SEED_NAMES.join(', ')}.`)
if (electron && process.platform !== 'darwin') {
  fail('--electron currently supports macOS (darwin) only.')
}
if (electron && appPath !== undefined) {
  const problem = verifyCapableBundleProblem(resolve(appPath))
  if (problem !== null) {
    fail(`Refusing --app bundle: ${problem}`)
  }
}

const paths = runPaths(runId)
recordHelperStats(paths.runId)

const existing = requireJsonFile(readRunState(paths))
const alive = existing && isOurProcess(existing.sentinel) && isOurProcess(existing.fakes) ? existing : null

async function liveLedger(state: RunState): Promise<LiveEmulator> {
  const ledger = state.emulators?.find((entry) => entry.device === 'ledger')
  if (ledger === undefined) {
    return null
  }
  const { bridge } = ledger
  const live = { model: ledger.model ?? 'unknown', seed: ledger.seed }
  if (bridge === undefined) {
    return { ...live, mode: null }
  }
  const now = await bridgeModeNow(paths, bridge)
  return 'mode' in now ? { ...live, mode: now.mode } : { ...live, mode: 'unknown', problem: now.problem }
}

async function liveTrezor(state: RunState): Promise<LiveEmulator> {
  const trezor = state.emulators?.find((entry) => entry.device === 'trezor')
  if (trezor === undefined) {
    return null
  }
  const { bridge } = trezor
  const live = { model: trezor.model ?? 'unknown', seed: trezor.seed }
  if (bridge === undefined) {
    return { ...live, mode: null }
  }
  const record = readJsonFile(BridgeRecordSchema, trezorBridgeRecordFile(paths))
  if (record.status !== 'ok' || record.value.pid !== bridge.pid || record.value.controlPort !== bridge.controlPort) {
    return { ...live, mode: 'unknown', problem: 'bridge record missing or mismatched' }
  }
  const ownership = ownsProcessOnPort(bridge, bridge.controlPort)
  if (!ownership.processOurs || !ownership.portOwned) {
    return { ...live, mode: 'unknown', problem: 'bridge process does not hold its control port' }
  }
  try {
    const status = await trezorBridgeControl(record.value, 3_000).status()
    return { ...live, mode: status.mode }
  } catch (error) {
    return { ...live, mode: 'unknown', problem: error instanceof Error ? error.message : String(error) }
  }
}

const decisionInput: Parameters<typeof launchDecision>[0] = {
  alive: alive === null ? null : { ...alive, ledger: await liveLedger(alive), trezor: await liveTrezor(alive) },
  folderExists: existsSync(paths.runDir),
  evidenceExists: existsSync(join(EVIDENCE_ROOT, runId)),
  fresh,
  desktop,
  pin,
  electron,
  setupPinInUi,
  releaseTag,
}
if (emulator === 'ledger') {
  decisionInput.ledger = { model, seed, autoApprove }
}
if (emulator === 'trezor') {
  decisionInput.trezor = { model: trezorModel, seed, autoApprove }
}
const decision = launchDecision(decisionInput)
if (decision.action === 'running' && alive) {
  const driveEntry = alive.emulators?.find((entry) => entry.bridge !== undefined)
  const drive = driveEntry?.bridge?.url
  const deviceName = driveEntry?.device === 'trezor' ? 'Trezor' : 'Ledger'
  console.log(
    `Run ${runId} is already running at ${alive.url}${alive.fresh ? ' (fresh: no seed)' : ''}${alive.electron ? ' (electron)' : ''}${alive.desktop ? ' (desktop)' : ''}${alive.pin ? ' (PIN)' : ''}${alive.setupPinInUi ? ' (PIN setup in UI)' : ''}${drive === undefined ? '' : `; open ${drive} to reach its ${deviceName}`}`,
  )
  process.exit(0)
}
if (decision.action === 'refuse') {
  fail(
    `Run ${runId} ${decision.reason}${alive === null && existsSync(paths.runDir) ? ` Run ${HELPER} cleanup --run ${runId}.` : ''}`,
  )
}
mkdirSync(paths.dataDir, { recursive: true })
mkdirSync(paths.logsDir, { recursive: true })

const started: RecordedProcess[] = []
let aborting: Promise<never> | null = null

/** Stops what the run started and exits 1. A second call, as from a repeated Ctrl-C, waits for the first. */
async function abort(message: string, keptBridge?: KeptBridge): Promise<never> {
  aborting ??= stopEverything(message, keptBridge)
  return aborting
}

async function stopEverything(message: string, keptBridge?: KeptBridge): Promise<never> {
  // Every process recorded for the run, the Ledger bridge included, and those launch started itself.
  const recorded = readProcessesFile(paths)
  if (recorded.status === 'invalid') {
    console.error(`${invalidMessage(recorded)}.`)
  }
  const all = [...(recorded.status === 'ok' ? recorded.value : []), ...started]
  const unique = all.filter(
    (entry, index) =>
      all.findIndex((other) => other.pid === entry.pid && other.startedAt === entry.startedAt) === index,
  )
  let unresolvedLedgerBridge = keptBridge !== undefined
  let unresolvedTrezorBridge = false
  const keptBridgePids: number[] = []
  if (keptBridge !== undefined) {
    keptBridgePids.push(keptBridge.pid)
    console.error(
      `ledger-bridge (PID/PGID ${keptBridge.pid}): could not be confirmed stopped (${keptBridge.detail}); keeping the Ledger container`,
    )
  }
  for (const recordedProcess of unique) {
    const outcome = await stopProcess(recordedProcess)
    if (outcome.state === 'unknown' || outcome.state === 'still-running') {
      console.error(`${recordedProcess.name} (PID ${recordedProcess.pid}): ${outcome.detail}`)
      if (recordedProcess.name === 'ledger-bridge' || recordedProcess.name === 'trezor-bridge') {
        if (recordedProcess.name === 'ledger-bridge') {
          unresolvedLedgerBridge = true
        } else {
          unresolvedTrezorBridge = true
        }
        if (!keptBridgePids.includes(recordedProcess.pid)) {
          keptBridgePids.push(recordedProcess.pid)
        }
      }
    }
  }
  // Containers recorded for the run (none yet in a plain launch) are removed too, each on its own daemon.
  if (existsSync(paths.runDir)) {
    try {
      const { errors } = await withRunLock(paths, (tracking) =>
        removeRunContainers(paths, tracking, {
          select: (name) =>
            (!unresolvedLedgerBridge || name !== 'emulator:ledger') &&
            (!unresolvedTrezorBridge || name !== 'emulator:trezor'),
        }),
      )
      for (const error of errors) {
        console.error(error)
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
    }
  }
  const firstKeptPid = keptBridgePids[0]
  const nextStep =
    firstKeptPid !== undefined
      ? `Confirm process group ${keptBridgePids.join(', ')} has exited (for example \`ps -g ${firstKeptPid}\`), then run ${HELPER} cleanup --run ${runId}`
      : `Then run ${HELPER} cleanup --run ${runId}`
  return fail(`${message}\nLogs: ${paths.logsDir}\n${nextStep}`)
}

// Kept for the whole launch, so a second Ctrl-C can't kill launch halfway through stopping what it started. tsx
// SIGKILLs launch unless launch acknowledges a signal within about 60 ms; its acknowledgement goes out once the event
// loop turns, so the abort, whose first steps block, waits for that turn.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    setTimeout(() => {
      void abort(`Launch was interrupted (${signal})`)
    }, 10)
  })
}

async function startProcess(
  name: string,
  command: string,
  args: string[],
  cwd: string,
  env: ChildEnv,
): Promise<RecordedProcess> {
  const log = openSync(join(paths.logsDir, `${name}.log`), 'a')
  const { pid } = startGroup(command, args, { cwd, env, log })
  const startedAt = pid === undefined ? null : processStartTime(pid)
  if (pid === undefined || startedAt === null) {
    return abort(`${name} did not start`)
  }
  const recorded = { name, pid, startedAt }
  started.push(recorded)
  await recordProcess(paths, recorded)
  return recorded
}

const PortLeaseMapSchema = z.record(z.string(), z.number())
const PORT_LEASE_TTL_MS = 15_000

async function pickEphemeralPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done)
  })
  const port = boundPort(server.address())
  await new Promise<void>((done) => {
    server.close(() => {
      done()
    })
  })
  return port
}

async function freePort(): Promise<number> {
  const dir = portLeaseDir()
  mkdirSync(dir, { recursive: true })
  const leaseFile = join(dir, 'leases.json')
  const lockDir = join(dir, 'leases.lock')
  let chosen = 0
  await withLock(lockDir, { identify: processIdentity }, async () => {
    const now = Date.now()
    const active: Record<string, number> = {}
    if (existsSync(leaseFile)) {
      try {
        const parsed = parseUnknown(PortLeaseMapSchema, JSON.parse(readFileSync(leaseFile, 'utf8')))
        if (parsed.isOk()) {
          for (const [key, expiresAt] of Object.entries(parsed.unwrap())) {
            if (expiresAt > now) {
              active[key] = expiresAt
            }
          }
        }
      } catch {
        void leaseFile
      }
    }
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const candidate = await pickEphemeralPort()
      if (active[String(candidate)] === undefined) {
        active[String(candidate)] = now + PORT_LEASE_TTL_MS
        chosen = candidate
        break
      }
    }
    if (chosen === 0) {
      chosen = await pickEphemeralPort()
      active[String(chosen)] = now + PORT_LEASE_TTL_MS
    }
    writeFileSync(leaseFile, `${JSON.stringify(active, null, 2)}\n`)
  })
  return chosen
}

async function until<T>(what: string, check: () => Promise<T | null>, guard?: () => Promise<void>): Promise<T> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  let delayMs = 50
  for (;;) {
    if (guard !== undefined) {
      await guard()
    }
    const value = await check().catch(() => null)
    if (value !== null) {
      return value
    }
    if (Date.now() > deadline) {
      return abort(`Timed out waiting for ${what}`)
    }
    await wait(delayMs)
    delayMs = Math.min(500, delayMs * 2)
  }
}

function readPortFile(file: string): number | null {
  if (!existsSync(file)) {
    return null
  }
  const parsed = Number(readFileSync(file, 'utf8').trim())
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : null
}

async function hasPageTarget(cdpPort: number, origin: string): Promise<boolean> {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
  if (!response.ok) {
    return false
  }
  const parsed = parseUnknown(CdpTargetListSchema, await response.json())
  return parsed.isOk() && parsed.unwrap().some((target) => target.type === 'page' && target.url.startsWith(origin))
}

const CdpEvalReplySchema = z.object({
  id: z.number(),
  result: z.object({ result: z.object({ value: z.unknown().optional() }).optional() }).optional(),
})
type CdpEvalReply = z.infer<typeof CdpEvalReplySchema>

async function reloadPackagedLedgerWindow(cdpPort: number, origin: string): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
  if (!response.ok) {
    throw new Error(`CDP target list returned HTTP ${response.status}`)
  }
  const parsed = parseUnknown(CdpTargetListSchema, await response.json())
  if (parsed.isErr()) {
    throw new Error(`Invalid CDP target list: ${parsed.unwrapErr().message}`)
  }
  const target = parsed.unwrap().find((entry) => entry.type === 'page' && entry.url.startsWith(origin))
  const wsUrl = target?.webSocketDebuggerUrl
  if (wsUrl === undefined) {
    throw new Error(`Electron CDP page target for ${origin} has no webSocketDebuggerUrl`)
  }
  const ws = new WebSocket(wsUrl)
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once('open', () => {
      resolveOpen()
    })
    ws.once('error', rejectOpen)
  })
  let nextId = 0
  const sendCdp = async (method: string, params: Record<string, string | boolean> = {}): Promise<CdpEvalReply> =>
    new Promise((resolveReply, rejectReply) => {
      const id = ++nextId
      const timer = setTimeout(() => {
        ws.off('message', onMessage)
        rejectReply(new Error(`CDP ${method} timed out`))
      }, 5_000)
      const onMessage = (raw: WebSocket.RawData): void => {
        const text = Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString('utf8')
            : Buffer.from(raw).toString('utf8')
        let msg: unknown
        try {
          msg = JSON.parse(text)
        } catch {
          return
        }
        const reply = parseUnknown(CdpEvalReplySchema, msg)
        if (reply.isOk() && reply.unwrap().id === id) {
          clearTimeout(timer)
          ws.off('message', onMessage)
          resolveReply(reply.unwrap())
        }
      }
      ws.on('message', onMessage)
      ws.send(JSON.stringify({ id, method, params }), (error) => {
        if (error instanceof Error) {
          clearTimeout(timer)
          ws.off('message', onMessage)
          rejectReply(error)
        }
      })
    })
  try {
    const loadDeadline = Date.now() + 15_000
    while (Date.now() < loadDeadline) {
      const ready = await sendCdp('Runtime.evaluate', {
        expression: 'document.readyState',
        returnByValue: true,
      })
      if (ready.result?.result?.value === 'complete') {
        break
      }
      await wait(100)
    }
    await wait(150)
    await sendCdp('Page.reload', { ignoreCache: true })
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const reply = await sendCdp('Runtime.evaluate', {
        expression: "Symbol.for('bcc-verify.webhid-shim') in navigator",
        returnByValue: true,
      }).catch(() => null)
      if (reply?.result?.result?.value === true) {
        return
      }
      await wait(150)
    }
    throw new Error('Reloaded packaged Electron window never installed the Ledger WebHID shim')
  } finally {
    ws.close()
  }
}

// A terminal's Ctrl-C kills git too, and buildStamp throws. Yield first, so the signal is acknowledged (see above) and
// its handler names it.
let build: RunState['build']
try {
  build = await buildStampAsync()
} catch (error) {
  await wait(100)
  build = await abort(
    `Launch was interrupted or git failed while stamping the build: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}`,
  )
}

if (electron) {
  let sourceApp: string
  if (appPath !== undefined) {
    sourceApp = resolve(appPath)
    const problem = verifyCapableBundleProblem(sourceApp)
    if (problem !== null) {
      await abort(`Refusing --app bundle: ${problem}`)
    }
    console.log(`Run ${runId}: using existing app bundle ${sourceApp}`)
  } else {
    console.log(`Run ${runId}: packaging the macOS Electron app`)
    const desktopBuildLog = openSync(join(paths.logsDir, 'desktop-build.log'), 'a')
    try {
      runToLog('/bin/bash', [join(REPO_ROOT, 'desktop/build.sh'), '--mac-dir'], {
        cwd: REPO_ROOT,
        env: ChildEnv.with(),
        log: desktopBuildLog,
        timeoutMs: 600_000,
      })
    } catch {
      await abort(`The macOS Electron app did not build. See ${join(paths.logsDir, 'desktop-build.log')}`)
    }
    sourceApp = DEFAULT_MAC_APP
    const problem = verifyCapableBundleProblem(sourceApp)
    if (problem !== null) {
      await abort(`Built app bundle is not verify-capable: ${problem}`)
    }
  }

  mkdirSync(paths.appDir, { recursive: true })
  const copiedApp = join(paths.appDir, 'Bitcoin Control Center.app')
  const copyLog = openSync(join(paths.logsDir, 'desktop-copy.log'), 'a')
  try {
    runToLog('ditto', [sourceApp, copiedApp], {
      cwd: REPO_ROOT,
      env: ChildEnv.with(),
      log: copyLog,
      timeoutMs: 120_000,
    })
  } catch {
    await abort(`Could not copy ${sourceApp} into ${copiedApp}. See ${join(paths.logsDir, 'desktop-copy.log')}`)
  }
  // Read from the copy, the bundle that actually runs.
  const bundle: BundleProvenance = {
    origin: appPath === undefined ? 'built' : 'app',
    source: sourceApp,
    ...(readBundleProvenance(copiedApp) ?? { release: null, commit: null, dirty: null }),
  }

  const userDataDir = canonicalizePath(join(paths.runDir, 'user-data'))
  const dataDir = join(userDataDir, 'data')
  const downloadsDir = canonicalizePath(join(paths.runDir, 'downloads'))
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(downloadsDir, { recursive: true })

  try {
    console.log('Starting the fake Electrum and mempool servers')
    const fakesArgs = ['--tsconfig', 'tools/verify/tsconfig.json', 'tools/verify/fakes.ts', '--run', runId]
    if (releaseTag !== undefined) {
      fakesArgs.push('--release-tag', releaseTag)
    }
    const fakesProcess = await startProcess('fakes', TSX, fakesArgs, REPO_ROOT, ChildEnv.with())
    const fakes = await until('the fakes to listen', async () => {
      const record = readJsonFile(FakesRecordSchema, paths.fakesFile)
      return record.status === 'ok' ? record.value : null
    })

    const cdpPort = await freePort()
    const verifyConfigFile = join(paths.runDir, 'verify-config.json')
    interface LaunchVerifyConfig {
      userDataDir: string
      electrum: { host: '127.0.0.1'; port: number; protocol: 'tcp' }
      mempoolApiUrl: string
      strikeApiUrl: string
      disableReleaseCheck: boolean
      releaseCheckUrl?: string
      downloadsDir: string
    }
    const verifyConfig: LaunchVerifyConfig = {
      userDataDir,
      electrum: { host: '127.0.0.1', port: fakes.electrumPort, protocol: 'tcp' },
      mempoolApiUrl: `http://127.0.0.1:${fakes.mempoolPort}`,
      strikeApiUrl: `http://127.0.0.1:${fakes.strikePort}`,
      disableReleaseCheck: releaseTag === undefined,
      downloadsDir,
    }
    if (releaseTag !== undefined) {
      verifyConfig.releaseCheckUrl = `http://127.0.0.1:${fakes.mempoolPort}/latest.json`
    }
    writeFileSync(verifyConfigFile, `${JSON.stringify(verifyConfig, null, 2)}\n`, { mode: 0o600 })

    let trezorEntry: EmulatorState | null = null
    let ledgerEntry: EmulatorState | null = null
    const electronExtraArgs: string[] = []
    if (emulator === 'trezor') {
      const trezorStart = await startTrezor(paths, {
        model: trezorModel,
        seed,
        bridge: { mode: autoApprove ? 'auto' : 'manual', target: 'http://127.0.0.1:1', socksProxy: true },
        registerInRunState: false,
      })
      if (trezorStart.isErr()) {
        await abort(`The Trezor emulator did not start: ${trezorStart.unwrapErr()}`)
        throw new Error(trezorStart.unwrapErr())
      }
      const startedTrezor = trezorStart.unwrap()
      trezorEntry = startedTrezor
      const socksPort = startedTrezor.bridge?.socksPort
      if (socksPort === undefined) {
        await abort('The Trezor bridge did not expose a SOCKS5 proxy port for --electron')
        throw new Error('The Trezor bridge did not expose a SOCKS5 proxy port for --electron')
      }
      electronExtraArgs.push(
        `--proxy-server=socks5://127.0.0.1:${socksPort}`,
        '--proxy-bypass-list=<-loopback>',
        '--host-resolver-rules=MAP trezor.io ~NOTFOUND, MAP *.trezor.io ~NOTFOUND',
      )
    } else if (emulator === 'ledger') {
      const ledgerStart = await startLedger(paths, {
        model,
        seed,
        bridge: { mode: autoApprove ? 'auto' : 'manual', target: 'http://127.0.0.1:1', socksProxy: true },
        registerInRunState: false,
      })
      if (ledgerStart.isErr()) {
        const failure = ledgerStart.unwrapErr()
        await abort(`The Ledger emulator did not start: ${failure.message}`, failure.bridgeKept)
        throw new Error(failure.message)
      }
      const startedLedger = ledgerStart.unwrap()
      ledgerEntry = startedLedger
      const socksPort = startedLedger.bridge?.socksPort
      if (socksPort === undefined) {
        await abort('The Ledger bridge did not expose a SOCKS5 proxy port for --electron')
        throw new Error('The Ledger bridge did not expose a SOCKS5 proxy port for --electron')
      }
      electronExtraArgs.push(`--proxy-server=socks5://127.0.0.1:${socksPort}`, '--proxy-bypass-list=<-loopback>')
    }

    if (values['tor-dormant'] === true) {
      const proof = await seedDormantTor(copiedApp, paths.runDir, userDataDir)
      writeFileSync(join(paths.logsDir, 'tor-seed.json'), JSON.stringify(proof), { flag: 'wx' })
    }
    console.log('Starting the packaged Electron app')
    const electronBin = join(copiedApp, 'Contents/MacOS/Bitcoin Control Center')
    const electronProcess = await startProcess(
      'electron',
      electronBin,
      [
        `--user-data-dir=${userDataDir}`,
        '--remote-debugging-address=127.0.0.1',
        `--remote-debugging-port=${cdpPort}`,
        // A window another window covers, or any window while the display sleeps, stops drawing frames. Animations then
        // never finish, and a driver waiting for a control to settle waits forever. Verify windows keep drawing.
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        ...electronExtraArgs,
      ],
      REPO_ROOT,
      ChildEnv.with({ BCC_VERIFY_CONFIG: verifyConfigFile }),
    )

    const electronAlive = async (): Promise<void> => {
      if (!isOurProcess(electronProcess)) {
        await abort(`Electron exited during startup. See ${join(paths.logsDir, 'electron.log')}`)
      }
    }

    const portFile = join(userDataDir, 'port')
    const port = await until(
      'Electron Sentinel port',
      async () => {
        const candidate = readPortFile(portFile)
        return candidate !== null && portOwnedBy(candidate, electronProcess.pid) ? candidate : null
      },
      electronAlive,
    )
    const url = `http://127.0.0.1:${port}`
    const client = sentinelClient(url)
    await until('Sentinel /health', async () => ((await fetch(`${url}/health`)).ok ? true : null), electronAlive)
    await until('the packaged web app', async () => ((await servesWebApp(url)) ? true : null), electronAlive)
    await until(
      'Electron CDP page target',
      async () => (portOwnedBy(cdpPort, electronProcess.pid) && (await hasPageTarget(cdpPort, url)) ? true : null),
      electronAlive,
    )

    if (setupPinInUi) {
      const authStatus = await client.auth.status.query()
      if (authStatus.platform !== 'desktop' || authStatus.state !== 'no-pin') {
        const stateText = authStatus.platform === null ? 'off' : authStatus.state
        await abort(
          `Expected desktop PIN setup state (no-pin), got platform=${authStatus.platform ?? 'null'} state=${stateText}`,
        )
      }
    } else {
      await signIn(client, true)
      await until(
        'Electrum to connect',
        async () => ((await client.portalProve.settings.electrumStatus.query()).connected ? true : null),
        electronAlive,
      )
      await client.portalProve.price.setSettings.mutate({ source: 'mempool', fallbacks: false })
    }

    if (trezorEntry !== null) {
      const record = readJsonFile(BridgeRecordSchema, trezorBridgeRecordFile(paths))
      if (record.status !== 'ok' || record.value.socksPort === undefined || record.value.proxyNonce === undefined) {
        await abort('Trezor bridge proxy record is missing socksPort or proxyNonce')
        throw new Error('Trezor bridge proxy record is missing socksPort or proxyNonce')
      }
      await trezorBridgeControl(record.value, 5_000).setAllowedOrigin(url)
      const nonceCheck = await probeTrezorProxyNonce(record.value.socksPort, record.value.proxyNonce, 5_000)
      if (!nonceCheck.ok) {
        await abort(`Trezor SOCKS5 proxy nonce probe failed: ${nonceCheck.detail}`)
      }
    }
    if (ledgerEntry !== null) {
      const record = readJsonFile(BridgeRecordSchema, bridgeRecordFile(paths))
      if (record.status !== 'ok' || record.value.socksPort === undefined) {
        await abort('Ledger bridge proxy record is missing socksPort')
        throw new Error('Ledger bridge proxy record is missing socksPort')
      }
      await bridgeControl(record.value, 5_000).setTarget(url)
      try {
        await reloadPackagedLedgerWindow(cdpPort, url)
      } catch (error) {
        await abort(`Packaged Ledger window reload failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const state: RunState = {
      runId,
      launchedAt: new Date().toISOString(),
      fresh,
      desktop: false,
      electron: true,
      setupPinInUi,
      pin: false,
      build,
      url,
      cdpPort,
      userDataDir,
      dataDir,
      downloadsDir,
      appBundle: copiedApp,
      bundle,
      sentinel: { ...electronProcess, port },
      fakes: { ...fakesProcess, ...fakes },
    }
    const electronEmulators: EmulatorState[] = []
    if (trezorEntry !== null) {
      electronEmulators.push(trezorEntry)
    }
    if (ledgerEntry !== null) {
      electronEmulators.push(ledgerEntry)
    }
    if (electronEmulators.length > 0) {
      state.emulators = electronEmulators
    }
    if (releaseTag !== undefined) {
      state.releaseTag = releaseTag
    }
    await writeRunState(paths, state)
    const trezorSummary =
      trezorEntry === null
        ? ''
        : `\n  trezor:    ${trezorModel}, seed ${seed}, ${autoApprove ? 'auto-approve' : 'manual'} (socks5 127.0.0.1:${String(trezorEntry.bridge?.socksPort)})`
    const ledgerSummary =
      ledgerEntry === null
        ? ''
        : `\n  ledger:    ${model}, seed ${seed}, ${autoApprove ? 'auto-approve' : 'manual'} (socks5 127.0.0.1:${String(ledgerEntry.bridge?.socksPort)})`
    console.log(`
Run ${runId} is ready (packaged macOS Electron)
  bundle:    ${describeBundle(bundle, build.commit)}
  url:       ${url}
  cdp:       http://127.0.0.1:${cdpPort}
  userData:  ${userDataDir}
  downloads: ${downloadsDir}
  logs:      ${paths.logsDir}
  pin:       ${setupPinInUi ? 'unset (drive PIN setup in UI)' : `${VERIFY_PIN} (desktop)`}${trezorSummary}${ledgerSummary}
Next: ${setupPinInUi ? `set PIN ${VERIFY_PIN} in the app\n      ` : ''}${fresh ? '' : `${HELPER} seed --run ${runId}\n      `}${HELPER} doctor --run ${runId}`)
  } catch (error) {
    await abort(`Launch failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  process.exit(0)
}

console.log(`Run ${runId}: preparing the web app`)
const buildLog = openSync(join(paths.logsDir, 'ui-build.log'), 'a')
try {
  const cached = await prepareWebBuild({
    build,
    desktop,
    outDir: join(paths.appDir, 'public'),
    buildInto: (stagingDir) => {
      runToLog(VITE, ['build', '--mode', 'production.sentinel', '--outDir', stagingDir, '--emptyOutDir'], {
        cwd: join(REPO_ROOT, 'apps/control-center'),
        env: webBuildEnv(desktop),
        log: buildLog,
        timeoutMs: 300_000,
      })
    },
    verifyStamp: async () => buildStampAsync(),
  })
  if (cached.hit) {
    writeFileSync(join(paths.logsDir, 'ui-build.log'), `Reused cached web build ${cached.key}\n`, { flag: 'a' })
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error)
  writeFileSync(join(paths.logsDir, 'ui-build.log'), `Web build failed: ${detail}\n`, { flag: 'a' })
  await abort(`The web app did not build. See ${join(paths.logsDir, 'ui-build.log')}`)
} finally {
  closeSync(buildLog)
}

let sentinelEntryPoint: string | null = null
if (existsSync(ESBUILD)) {
  const sentinelBuildLog = openSync(join(paths.logsDir, 'sentinel-build.log'), 'a')
  try {
    const cachedSentinel = await prepareSentinelBuild({
      build,
      outDir: join(paths.appDir, 'sentinel'),
      buildInto: (stagingDir) => {
        runToLog(ESBUILD, sentinelEsbuildArgs(join(stagingDir, 'cli.js')), {
          cwd: join(REPO_ROOT, 'apps/api-sentinel'),
          env: ChildEnv.with(),
          log: sentinelBuildLog,
          timeoutMs: 120_000,
        })
        cpSync(join(REPO_ROOT, 'apps/api-sentinel/drizzle'), join(stagingDir, 'drizzle'), { recursive: true })
      },
      verifyStamp: async () => buildStampAsync(),
    })
    sentinelEntryPoint = cachedSentinel.entryPoint
    if (cachedSentinel.hit) {
      writeFileSync(join(paths.logsDir, 'sentinel-build.log'), `Reused cached Sentinel build ${cachedSentinel.key}\n`, {
        flag: 'a',
      })
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    writeFileSync(join(paths.logsDir, 'sentinel-build.log'), `Sentinel bundle fallback to tsx: ${detail}\n`, {
      flag: 'a',
    })
    if (detail.includes('Source tree changed during Sentinel build')) {
      await abort(detail)
    }
    sentinelEntryPoint = null
  } finally {
    closeSync(sentinelBuildLog)
  }
}

try {
  console.log('Starting the fake Electrum and mempool servers')
  const fakesProcess = await startProcess(
    'fakes',
    TSX,
    ['--tsconfig', 'tools/verify/tsconfig.json', 'tools/verify/fakes.ts', '--run', runId],
    REPO_ROOT,
    ChildEnv.with(),
  )
  const fakes = await until('the fakes to listen', async () => {
    const record = readJsonFile(FakesRecordSchema, paths.fakesFile)
    return record.status === 'ok' ? record.value : null
  })

  console.log('Starting Sentinel')
  const sentinelCommand = sentinelEntryPoint !== null ? process.execPath : TSX
  const sentinelArgs =
    sentinelEntryPoint !== null
      ? desktop
        ? ['--enable-source-maps', sentinelEntryPoint, '--desktop']
        : ['--enable-source-maps', sentinelEntryPoint]
      : desktop
        ? ['src/cli.ts', '--desktop']
        : ['src/cli.ts']

  let port = 0
  let url = ''
  let sentinelProcess: RecordedProcess | null = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    port = await freePort()
    url = `http://127.0.0.1:${port}`
    const sentinelVars = {
      TSX_TSCONFIG_PATH: join(REPO_ROOT, 'apps/api-sentinel/tsconfig.json'),
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: paths.dataDir,
      APP_DIR: paths.appDir,
      ELECTRUM_HOST: '127.0.0.1',
      ELECTRUM_PORT: String(fakes.electrumPort),
      ELECTRUM_PROTOCOL: 'tcp',
      BITCOIN_NETWORK: 'mainnet',
      MEMPOOL_API_URL: `http://127.0.0.1:${fakes.mempoolPort}`,
      STRIKE_API_URL: `http://127.0.0.1:${fakes.strikePort}`,
      LOG_LEVEL: 'info',
    }
    const sentinelEnv = ChildEnv.with(pin ? { ...sentinelVars, SENTINEL_PIN: 'umbrel' } : sentinelVars)
    const candidate = await startProcess(
      'sentinel',
      sentinelCommand,
      sentinelArgs,
      join(REPO_ROOT, 'apps/api-sentinel'),
      sentinelEnv,
    )
    const boundDeadline = Date.now() + READY_TIMEOUT_MS
    let bound = false
    let exitedEarly = false
    let pollMs = 50
    while (Date.now() < boundDeadline) {
      if (!isOurProcess(candidate)) {
        exitedEarly = true
        break
      }
      if (portOwnedBy(port, candidate.pid)) {
        bound = true
        break
      }
      await wait(pollMs)
      pollMs = Math.min(500, pollMs * 2)
    }
    if (bound) {
      sentinelProcess = candidate
      break
    }
    await stopProcess(candidate)
    if (!exitedEarly || attempt === 1) {
      await abort(`Sentinel did not bind port ${port}. See ${join(paths.logsDir, 'sentinel.log')}`)
    }
  }
  if (sentinelProcess === null) {
    await abort(`Sentinel did not start. See ${join(paths.logsDir, 'sentinel.log')}`)
    throw new Error('Sentinel did not start')
  }
  const activeSentinel: RecordedProcess = sentinelProcess
  const sentinelAlive = async (): Promise<void> => {
    const sentinelOwnership = ownsProcessOnPort(activeSentinel, port)
    if (!sentinelOwnership.processOurs || !sentinelOwnership.portOwned) {
      await abort(`Sentinel stopped or lost ownership of port ${port}. See ${join(paths.logsDir, 'sentinel.log')}`)
    }
  }

  const client = sentinelClient(url)
  await until('Sentinel /health', async () => ((await fetch(`${url}/health`)).ok ? true : null), sentinelAlive)
  await until('the web app', async () => ((await servesWebApp(url)) ? true : null), sentinelAlive)
  if (pin) {
    await sentinelAlive()
    await signIn(client, true)
  }
  await until(
    'Electrum to connect',
    async () => ((await client.portalProve.settings.electrumStatus.query()).connected ? true : null),
    sentinelAlive,
  )

  await sentinelAlive()
  await client.portalProve.price.setSettings.mutate({ source: 'mempool', fallbacks: false })

  const state: RunState = {
    runId,
    launchedAt: new Date().toISOString(),
    fresh,
    desktop,
    electron: false,
    setupPinInUi: false,
    pin,
    build,
    url,
    sentinel: { ...activeSentinel, port },
    fakes: { ...fakesProcess, ...fakes },
  }
  await writeRunState(paths, state)
  let emulatorSummary = ''
  if (emulator === 'ledger') {
    const ledgerStart = await startLedger(paths, {
      model,
      seed,
      bridge: { mode: autoApprove ? 'auto' : 'manual', target: url },
    })
    const { bridge } = ledgerStart.isErr()
      ? await abort(
          `The Ledger emulator did not start: ${ledgerStart.unwrapErr().message}`,
          ledgerStart.unwrapErr().bridgeKept,
        )
      : ledgerStart.unwrap()
    emulatorSummary = `\n  ledger: ${model}, seed ${seed}, ${autoApprove ? 'auto-approve' : 'manual'}${bridge === undefined ? '' : `\n  open:  ${bridge.url} (reaches the Ledger; ${url} does not)`}`
  } else if (emulator === 'trezor') {
    const trezorStart = await startTrezor(paths, {
      model: trezorModel,
      seed,
      bridge: { mode: autoApprove ? 'auto' : 'manual', target: url },
    })
    const { bridge } = trezorStart.isErr()
      ? await abort(`The Trezor emulator did not start: ${trezorStart.unwrapErr()}`)
      : trezorStart.unwrap()
    emulatorSummary = `\n  trezor: ${trezorModel}, seed ${seed}, ${autoApprove ? 'auto-approve' : 'manual'}${bridge === undefined ? '' : `\n  open:  ${bridge.url} (reaches the Trezor; ${url} does not)`}`
  }
  console.log(`
Run ${runId} is ready at ${url}${fresh ? ' (fresh: no seed)' : ''}${desktop ? ' (desktop)' : ''}${pin ? ` (PIN ${VERIFY_PIN})` : ''}
  data:  ${paths.dataDir}
  logs:  ${paths.logsDir}${emulatorSummary}
Next: ${fresh ? '' : `${HELPER} seed --run ${runId}\n      `}${HELPER} doctor --run ${runId}`)
} catch (error) {
  await abort(`Launch failed: ${error instanceof Error ? error.message : String(error)}`)
}
