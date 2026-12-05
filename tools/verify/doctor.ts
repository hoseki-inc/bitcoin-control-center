import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { readArgs } from './args'
import { countAccounts, sentinelClient, signIn } from './client'
import { type DoctorCheckName, doctorLine } from './doctor-fixes'
import { SHIM_FILE, bridgeControl } from './emulators/ledger-bridge'
import { classifyScreen, isTouchLedger, screenFromEvents } from './emulators/ledger-driver'
import { probeTrezorHealth } from './emulators/trezor'
import { TREZOR_SHIM_FILE, probeTrezorProxyNonce, trezorBridgeControl } from './emulators/trezor-bridge'
import { TrezorHealthSchema } from './emulators/trezor-driver'
import {
  type EmulatorProbe,
  type ExtraContainerProbe,
  activeFaults,
  checkEmulatorsRule,
  freeAttemptNumber,
  freshSeedCheck,
} from './rules'
import {
  BridgeRecordSchema,
  type DockerDaemon,
  type EmulatorState,
  HELPER,
  LEDGER_MODELS,
  type RunState,
  TrezorAgentRecordSchema,
  bridgeRecordFile,
  buildStampAsync,
  inspectTracked,
  invalidMessage,
  isLoopbackUrlForPort,
  isOurProcess,
  isPathInside,
  listeningPidsByPort,
  portOwnedBy,
  portOwnershipFromSnapshot,
  processGroups,
  readAppliedFaults,
  readContainersFile,
  readIntentsFile,
  readJsonFile,
  readReservation,
  readRunState,
  readSeedMarker,
  reservationOwnerAlive,
  runPaths,
  selectRunId,
  servesWebApp,
  trackContainers,
  trackHelperStats,
  trezorAgentRecordFile,
  trezorBridgeRecordFile,
} from './run'

const recordHelperStats = trackHelperStats('doctor')

interface Check {
  name: DoctorCheckName
  ok: boolean
  detail: string
}

const args = readArgs(
  { run: { type: 'string' }, save: { type: 'string' } },
  {
    usage: 'helpers/verify doctor [--run <id>] [--save <attempt folder>]. Read-only checks; exits 1 if any failed.',
    flags: {
      run: 'Run to act on; needed when this checkout has more than one.',
      save: 'Also write the output to the next free doctor-<n>.log in this attempt folder.',
    },
  },
).values
const paths = runPaths(selectRunId(args.run))
recordHelperStats(paths.runId)
const checks: Check[] = []
const check = (name: DoctorCheckName, ok: boolean, detail: string): void => {
  checks.push({ name, ok, detail })
}
const attempt = async (name: DoctorCheckName, run: () => Promise<[boolean, string]>): Promise<void> => {
  try {
    const [ok, detail] = await run()
    check(name, ok, detail)
  } catch (error) {
    check(name, false, error instanceof Error ? error.message : String(error))
  }
}

/** Process, port, isolation and build checks. True when the run's processes own their ports, so its URL is safe to call. */
async function checkProcesses(
  state: RunState,
  listenersByPort: ReadonlyMap<number, readonly number[]>,
  groupsByPid: ReadonlyMap<number, number>,
): Promise<boolean> {
  const { sentinel, fakes } = state
  const alive = (ok: boolean, pid: number): string => (ok ? `PID ${pid}` : `PID ${pid} is not this run's process`)
  const sentinelOurs = isOurProcess(sentinel)
  const fakesOurs = isOurProcess(fakes)
  check(state.electron ? 'electron process' : 'sentinel process', sentinelOurs, alive(sentinelOurs, sentinel.pid))
  check('fakes process', fakesOurs, alive(fakesOurs, fakes.pid))
  const port = (name: string, number: number, leader: number): [boolean, string] => {
    const { owned, holders } = portOwnershipFromSnapshot(number, leader, listenersByPort, groupsByPid)
    return owned
      ? [true, `${name} ${number}`]
      : [
          false,
          `${name} ${number} ${holders.length === 0 ? 'has no listener' : `is held by PID ${holders.join(', ')}`}`,
        ]
  }
  const ports: Array<[boolean, string]> = [
    port('Sentinel', sentinel.port, sentinel.pid),
    port('Electrum', fakes.electrumPort, fakes.pid),
    port('mempool', fakes.mempoolPort, fakes.pid),
    port('Strike', fakes.strikePort, fakes.pid),
  ]
  if (state.electron) {
    ports.push(
      state.cdpPort === undefined ? [false, 'CDP port missing in run.json'] : port('CDP', state.cdpPort, sentinel.pid),
    )
  }
  const portsOk = ports.every(([ok]) => ok)
  check('ports', portsOk, ports.map(([, detail]) => detail).join(', '))

  if (state.electron) {
    const appSupport = join(homedir(), 'Library', 'Application Support')
    const isolated =
      state.userDataDir !== undefined &&
      isPathInside(state.userDataDir, paths.runDir) &&
      !isPathInside(state.userDataDir, appSupport)
    check(
      'isolation',
      isolated,
      isolated && state.userDataDir !== undefined
        ? `userData isolated at ${state.userDataDir}`
        : `userDataDir is missing or not isolated inside ${paths.runDir}`,
    )
  }

  const current = await buildStampAsync()
  const sameBuild = current.commit === state.build.commit && current.tree === state.build.tree
  check(
    'build',
    sameBuild,
    sameBuild
      ? `${state.build.commit.slice(0, 10)} tree ${state.build.tree}`
      : `launched from ${state.build.commit.slice(0, 10)}/${state.build.tree}, code is now ${current.commit.slice(0, 10)}/${current.tree}`,
  )
  return sentinelOurs && fakesOurs && portsOk
}

async function checkApp(state: RunState): Promise<void> {
  const { url, fakes } = state
  const client = sentinelClient(url)
  await attempt('health', async () => {
    const response = await fetch(`${url}/health`)
    return [response.ok, `/health answered ${response.status}`]
  })
  await attempt('web app', async () => [await servesWebApp(url), 'Sentinel serves the built web app'])
  const pinProgress = { awaitingUiPinSetup: false }
  await attempt('pin', async () => {
    const status = await client.auth.status.query()
    if (state.electron) {
      if (status.platform !== 'desktop') {
        return [false, `expected PINs on for desktop; got ${status.platform ?? 'PINs off'}`]
      }
      if (status.state === 'no-pin') {
        if (state.setupPinInUi) {
          pinProgress.awaitingUiPinSetup = true
          return [true, 'PINs are on (desktop); awaiting UI PIN setup']
        }
        return [false, "expected desktop PIN to be set; got state 'no-pin'"]
      }
      await signIn(client)
      return [true, "PINs are on (desktop); signed in with the run's PIN"]
    }
    if (!state.pin) {
      // Standalone Sentinel runs with PINs off, so every tab is already signed in.
      return [
        status.platform === null,
        status.platform === null ? 'PINs are off (standalone)' : `PINs are on for ${status.platform}`,
      ]
    }
    if (status.platform !== 'umbrel' || status.state === 'no-pin') {
      return [false, `expected PINs on for umbrel with the run's PIN set; got ${status.platform ?? 'PINs off'}`]
    }
    // The doctor signs in as its own tab. A browser tab's session is separate, so this doesn't sign the browser in.
    await signIn(client)
    return [true, "PINs are on (umbrel); signed in with the run's PIN"]
  })
  if (pinProgress.awaitingUiPinSetup) {
    return
  }
  await attempt('electrum', async () => {
    const status = await client.portalProve.settings.electrumStatus.query()
    const fake = status.host === '127.0.0.1' && status.port === fakes.electrumPort
    return [
      status.connected && fake,
      `${status.connected ? 'connected' : 'not connected'} to ${fake ? 'the fake' : 'another server'}`,
    ]
  })
  await attempt('prices', async () => {
    const options = await client.portalProve.price.options.query()
    return [
      options.selected === 'mempool' && !options.fallbacks,
      `source ${options.selected}, fallbacks ${options.fallbacks ? 'on' : 'off'}`,
    ]
  })
  await attempt('seed', async () => {
    const marker = readSeedMarker(paths, state)
    if (state.fresh) {
      return freshSeedCheck(marker.status, await countAccounts(client))
    }
    if (marker.status === 'missing') {
      return [false, 'not seeded']
    }
    if (marker.status === 'invalid') {
      return [false, `${marker.file} does not parse; launch a new run`]
    }
    const accounts = new Set<string>((await client.portalProve.accounts.list.query()).map((claim) => claim.id))
    const statements = new Set((await client.portalProve.statements.list.query()).map((statement) => statement.id))
    const missing = [
      ...Object.entries(marker.value.accounts).filter(([, id]) => !accounts.has(id)),
      ...marker.value.statements.filter((id) => !statements.has(id)).map((id) => ['statement', id]),
    ]
    return missing.length === 0
      ? [true, `seeded ${marker.value.seededAt}, baseline intact`]
      : [false, `seeded data is gone (${missing.map(([name]) => name).join(', ')}); launch a new run for the baseline`]
  })
}

/** Fetches a running emulator's health URL; for Ledger and Trezor, verifies idle screen (and in-container ELF hash for Trezor). */
async function probeHealth(
  emulator: EmulatorState,
  daemon: DockerDaemon | undefined,
): Promise<{ ok: boolean; detail: string; summary?: string }> {
  if (!isLoopbackUrlForPort(emulator.healthUrl, emulator.apiPort, ['http:'])) {
    return {
      ok: false,
      detail: `healthUrl ${emulator.healthUrl} does not match loopback http port ${emulator.apiPort}`,
    }
  }
  try {
    const response = await fetch(emulator.healthUrl, { redirect: 'manual', signal: AbortSignal.timeout(3_000) })
    if (response.status >= 300 && response.status < 400) {
      return { ok: false, detail: `HTTP ${response.status} (redirect rejected)` }
    }
    if (!response.ok) {
      return { ok: false, detail: `HTTP ${response.status}` }
    }
    if (emulator.device === 'trezor') {
      const parsed = parseUnknown(TrezorHealthSchema, await response.json())
      if (parsed.isErr()) {
        return { ok: false, detail: 'Trezor agent /health returned invalid JSON' }
      }
      return probeTrezorHealth(paths, emulator, daemon, parsed.unwrap())
    }
    if (emulator.device !== 'ledger') {
      return { ok: response.ok, detail: `HTTP ${response.status}` }
    }
    const model = LEDGER_MODELS.find((candidate) => candidate === emulator.model) ?? null
    if (model === null) {
      return {
        ok: false,
        detail: `run.json records Ledger model ${JSON.stringify(emulator.model)}, not ${LEDGER_MODELS.join(', ')}`,
      }
    }
    const elements = screenFromEvents(await response.text())
    if (elements === null) {
      return { ok: false, detail: 'Speculos /events did not answer a screen' }
    }
    const screen = classifyScreen(model, elements)
    if (screen.kind === 'idle') {
      return { ok: true, detail: 'HTTP 200', summary: 'screen idle' }
    }
    const hint =
      screen.kind === 'result' && isTouchLedger(model)
        ? `it returns to idle by itself in a few seconds; if it stays, dismiss it with ${HELPER} emulator press --device ledger --button dismiss`
        : screen.kind === 'result'
          ? 'it returns to idle by itself; run doctor again in a moment'
          : screen.kind === 'unknown'
            ? `inspect it with ${HELPER} emulator screenshot --device ledger, or restart with ${HELPER} emulator stop --device ledger`
            : `finish it with ${HELPER} emulator press|reject --device ledger`
    return { ok: false, detail: `screen is ${screen.kind} ${JSON.stringify(screen.texts)}, not idle; ${hint}` }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

const STUCK_APDU_SECONDS = 10

/** A live bridge's control port, token record, shim and queue: what else must hold for a browser to drive the Ledger. */
async function probeBridge(
  bridge: NonNullable<EmulatorState['bridge']>,
  listenersByPort: ReadonlyMap<number, readonly number[]>,
  groupsByPid: ReadonlyMap<number, number>,
): Promise<string[]> {
  const problems: string[] = []
  const record = readJsonFile(BridgeRecordSchema, bridgeRecordFile(paths))
  if (!portOwnershipFromSnapshot(bridge.controlPort, bridge.pid, listenersByPort, groupsByPid).owned) {
    problems.push(`bridge control port ${bridge.controlPort} is not the bridge's`)
  } else if (
    record.status !== 'ok' ||
    record.value.pid !== bridge.pid ||
    record.value.controlPort !== bridge.controlPort
  ) {
    problems.push(`${bridgeRecordFile(paths)} is missing or names another bridge`)
  } else if (!portOwnedBy(bridge.controlPort, bridge.pid)) {
    problems.push(`bridge control port ${bridge.controlPort} is no longer the bridge's`)
  } else {
    try {
      const { fault, attached, awaitingContinuation, quarantine, inFlight } = await bridgeControl(
        record.value,
        3_000,
      ).status()
      if (quarantine !== null) {
        problems.push(
          `the Ledger bridge is quarantined (${quarantine.reason}, generation ${quarantine.generation}); restart it with ${HELPER} emulator stop --device ledger, then ${HELPER} emulator start --device ledger --bridge, and open the new drive URL`,
        )
      } else if (!attached) {
        problems.push(`the Ledger is detached; plug it back in with ${HELPER} emulator fault --device ledger --mode ok`)
      }
      if (fault !== 'ok' && quarantine === null) {
        problems.push(
          `the Ledger fault ${fault} is active; clear it with ${HELPER} emulator fault --device ledger --mode ok`,
        )
      }
      if (awaitingContinuation !== null && awaitingContinuation.seconds >= STUCK_APDU_SECONDS) {
        problems.push(
          `a continuation has been owed for ${awaitingContinuation.seconds} s; restart the Ledger with ${HELPER} emulator stop --device ledger, then ${HELPER} emulator start --device ledger --bridge`,
        )
      }
      if (inFlight !== null && inFlight.seconds >= STUCK_APDU_SECONDS && quarantine === null) {
        problems.push(
          `an APDU has waited ${inFlight.seconds} s on the device; inspect with ${HELPER} emulator status before pressing or rejecting`,
        )
      }
    } catch (error) {
      problems.push(`bridge control API: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    const shim = await fetch(`${bridge.url}${SHIM_FILE}`, { redirect: 'manual', signal: AbortSignal.timeout(3_000) })
    if (!shim.ok || !(await shim.text()).includes('bcc-verify.webhid-shim')) {
      problems.push(`the drive proxy does not serve the WebHID shim (HTTP ${shim.status})`)
    }
  } catch (error) {
    problems.push(`the drive proxy did not answer: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (
    bridge.socksPort !== undefined &&
    !portOwnershipFromSnapshot(bridge.socksPort, bridge.pid, listenersByPort, groupsByPid).owned
  ) {
    problems.push(`Ledger SOCKS5 proxy port ${bridge.socksPort} is not held by the Ledger bridge`)
  }
  return problems
}

async function probeTrezorBridge(
  bridge: NonNullable<EmulatorState['bridge']>,
  listenersByPort: ReadonlyMap<number, readonly number[]>,
  groupsByPid: ReadonlyMap<number, number>,
): Promise<string[]> {
  const problems: string[] = []
  const record = readJsonFile(BridgeRecordSchema, trezorBridgeRecordFile(paths))
  if (!portOwnershipFromSnapshot(bridge.controlPort, bridge.pid, listenersByPort, groupsByPid).owned) {
    problems.push(`bridge control port ${bridge.controlPort} is not the Trezor bridge's`)
  } else if (
    record.status !== 'ok' ||
    record.value.pid !== bridge.pid ||
    record.value.controlPort !== bridge.controlPort
  ) {
    problems.push(`${trezorBridgeRecordFile(paths)} is missing or names another Trezor bridge`)
  } else if (!portOwnedBy(bridge.controlPort, bridge.pid)) {
    problems.push(`bridge control port ${bridge.controlPort} is no longer the Trezor bridge's`)
  } else {
    try {
      const status = await trezorBridgeControl(record.value, 3_000).status()
      if (status.awaitingPick) {
        problems.push(
          `the Trezor bridge is waiting for an account pick; answer with ${HELPER} emulator pick --device trezor`,
        )
      }
      if (status.inFlight !== null) {
        problems.push(
          `a Trezor Suite call (${status.inFlight}) is in flight; inspect with ${HELPER} emulator status --device trezor`,
        )
      }
      if (status.quarantine !== null) {
        problems.push(
          `the Trezor bridge is quarantined (${status.quarantine.reason}, generation ${status.quarantine.generation}); restart with ${HELPER} emulator stop --device trezor && ${HELPER} emulator start --device trezor --bridge`,
        )
      } else {
        if (!status.attached) {
          problems.push(
            `the Trezor bridge is detached; plug it back in with ${HELPER} emulator fault --device trezor --mode ok`,
          )
        }
        if (status.fault !== 'ok') {
          problems.push(
            `Trezor fault "${status.fault}" is active; clear it with ${HELPER} emulator fault --device trezor --mode ok`,
          )
        }
      }
    } catch (error) {
      problems.push(`Trezor bridge control API: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    const shim = await fetch(`${bridge.url}${TREZOR_SHIM_FILE}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(3_000),
    })
    if (!shim.ok || !(await shim.text()).includes('__bccVerifyTrezor')) {
      problems.push(`the Trezor drive proxy does not serve the Connect WS shim (HTTP ${shim.status})`)
    }
  } catch (error) {
    problems.push(`the Trezor drive proxy did not answer: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (bridge.socksPort !== undefined) {
    if (!portOwnershipFromSnapshot(bridge.socksPort, bridge.pid, listenersByPort, groupsByPid).owned) {
      problems.push(`Trezor SOCKS5 proxy port ${bridge.socksPort} is not held by the Trezor bridge`)
    } else if (record.status === 'ok' && record.value.proxyNonce !== undefined) {
      const nonceCheck = await probeTrezorProxyNonce(bridge.socksPort, record.value.proxyNonce, 3_000)
      if (!nonceCheck.ok) {
        problems.push(`Trezor SOCKS5 proxy nonce probe failed: ${nonceCheck.detail}`)
      }
    }
  }
  return problems
}

async function checkEmulators(
  state: RunState | null,
  listenersByPort: ReadonlyMap<number, readonly number[]>,
  groupsByPid: ReadonlyMap<number, number>,
): Promise<void> {
  const containersFile = readContainersFile(paths)
  const intentsFile = readIntentsFile(paths)
  const reservationFile = readReservation(paths)
  const trezorAgentFile = readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
  if (containersFile.status === 'invalid') {
    const [ok, detail] = checkEmulatorsRule([], [], containersFile.file)
    check('emulators', ok, detail)
    return
  }
  if (intentsFile.status === 'invalid') {
    const [ok, detail] = checkEmulatorsRule([], [], paths.intentsFile)
    check('emulators', ok, detail)
    return
  }
  if (reservationFile.status === 'invalid') {
    const [ok, detail] = checkEmulatorsRule([], [], reservationFile.file)
    check('emulators', ok, detail)
    return
  }
  if (trezorAgentFile.status === 'invalid') {
    const [ok, detail] = checkEmulatorsRule([], [], trezorAgentFile.file)
    check('emulators', ok, detail)
    return
  }
  const pending = intentsFile.status === 'ok' ? intentsFile.value.map((intent) => intent.name) : []
  const pendingStarts =
    reservationFile.status === 'ok'
      ? [
          `${reservationFile.value.name}: start ${reservationOwnerAlive(reservationFile.value) ? 'in progress' : 'interrupted'} (PID ${reservationFile.value.pid}); stop the device or clean up`,
        ]
      : []
  const recordedContainers = containersFile.status === 'ok' ? containersFile.value : []
  const emulators = state?.emulators ?? []
  const tracked = trackContainers(
    recordedContainers,
    emulators,
    trezorAgentFile.status === 'ok' ? trezorAgentFile.value : null,
  )

  const probes: EmulatorProbe[] = []
  for (const emulator of emulators) {
    const entry = tracked.get(emulator.containerId)
    const containerState = inspectTracked(emulator.containerId, entry)
    const health =
      containerState.state === 'running'
        ? await probeHealth(emulator, entry?.daemon ?? emulator.daemon)
        : { ok: false, detail: 'skipped (container is not running)' }

    const bridgeAlive = emulator.bridge !== undefined ? isOurProcess(emulator.bridge) : null
    const bridgePortCheck =
      emulator.bridge !== undefined
        ? portOwnershipFromSnapshot(emulator.bridge.port, emulator.bridge.pid, listenersByPort, groupsByPid)
        : null

    probes.push({
      emulator,
      containerState,
      healthOk: health.ok,
      healthDetail: health.detail,
      healthSummary: health.summary,
      bridgeAlive,
      bridgePortOwned: bridgePortCheck?.owned ?? null,
      bridgePortHolders: bridgePortCheck?.holders ?? [],
      bridgeProblems:
        emulator.bridge !== undefined && bridgeAlive === true
          ? emulator.device === 'trezor'
            ? await probeTrezorBridge(emulator.bridge, listenersByPort, groupsByPid)
            : await probeBridge(emulator.bridge, listenersByPort, groupsByPid)
          : [],
    })
  }

  const coveredIds = new Set(emulators.map((emulator) => emulator.containerId))
  const extraContainers: ExtraContainerProbe[] = [...tracked.values()]
    .filter((entry) => !coveredIds.has(entry.containerId))
    .map((entry) => ({
      name: entry.name,
      containerId: entry.containerId,
      containerState: inspectTracked(entry.containerId, entry),
    }))

  const [ok, detail] = checkEmulatorsRule(probes, extraContainers, null, pending, pendingStarts)
  check('emulators', ok, detail)
}

const state = readRunState(paths)
const listenersByPort = state.status === 'ok' ? listeningPidsByPort() : new Map<number, number[]>()
const allHolderPids: number[] = []
if (state.status === 'ok') {
  const checkedPorts = [
    state.value.sentinel.port,
    state.value.fakes.electrumPort,
    state.value.fakes.mempoolPort,
    state.value.fakes.strikePort,
  ]
  if (state.value.cdpPort !== undefined) {
    checkedPorts.push(state.value.cdpPort)
  }
  for (const emulator of state.value.emulators ?? []) {
    if (emulator.bridge !== undefined) {
      checkedPorts.push(emulator.bridge.port, emulator.bridge.controlPort)
    }
  }
  for (const port of checkedPorts) {
    const holders = listenersByPort.get(port)
    if (holders !== undefined) {
      allHolderPids.push(...holders)
    }
  }
}
const groupsByPid = processGroups(allHolderPids)

if (state.status === 'missing') {
  check('run', false, `No run state at ${paths.stateFile}`)
} else if (state.status === 'invalid') {
  check('run', false, invalidMessage(state))
} else {
  check(
    'run',
    true,
    `${state.value.runId} launched ${state.value.launchedAt}${state.value.fresh ? ' (fresh)' : ''}${state.value.electron ? ' (electron)' : ''}${state.value.desktop ? ' (desktop)' : ''}${state.value.pin ? ' (PIN)' : ''}`,
  )
  if (await checkProcesses(state.value, listenersByPort, groupsByPid)) {
    await checkApp(state.value)
  } else {
    check('app', false, "skipped: this run doesn't own its processes and ports, so its URL may be another server")
  }
}

await checkEmulators(state.status === 'ok' ? state.value : null, listenersByPort, groupsByPid)

const applied = readAppliedFaults(paths)
const faults = applied.status === 'ok' ? activeFaults(applied.value) : null
check(
  'faults',
  faults?.length === 0,
  faults === null ? `${paths.appliedFaultsFile} does not parse` : faults.length === 0 ? 'none' : faults.join(', '),
)

const unserved = existsSync(paths.requestLog)
  ? readFileSync(paths.requestLog, 'utf8')
      .split('\n')
      .filter((line) => line.includes('UNHANDLED') || line.includes(' ERROR'))
  : []
check(
  'fake coverage',
  unserved.length === 0,
  unserved.length === 0 ? 'the fakes answered every request' : unserved.slice(0, 3).join('; '),
)

const output = checks.map(({ name, ok, detail }) => doctorLine(name, ok, detail)).join('\n')
console.log(output)
const saveTo = args.save
if (saveTo !== undefined) {
  const logFile = (n: number): string => join(saveTo, `doctor-${n}.log`)
  const file = logFile(freeAttemptNumber(1, (n) => existsSync(logFile(n))))
  writeFileSync(file, `${new Date().toISOString()}\n${output}\n`, { flag: 'wx' })
  console.log(`Saved ${file}`)
}
process.exit(checks.every((item) => item.ok) ? 0 : 1)
