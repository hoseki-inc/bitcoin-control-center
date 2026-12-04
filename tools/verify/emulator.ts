import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readArgs } from './args'
import { emulatorApiUrl, withLedgerDriveLock } from './emulators/ledger'
import { type BridgeControl, BridgeControlError, bridgeControl } from './emulators/ledger-bridge'
import {
  type DriveOutcome,
  classifyScreen,
  drivePrompt,
  ledgerModelOf,
  observedFromEvidence,
  pressOnce,
  speculosApi,
} from './emulators/ledger-driver'
import { type LedgerLaunch, startLedger } from './emulators/ledger-launch'
import { trezorApiFor, trezorApiUrl, withTrezorDriveLock } from './emulators/trezor'
import { type TrezorBridgeControl, trezorBridgeControl } from './emulators/trezor-bridge'
import {
  type TrezorAgentApi,
  type TrezorDriveOutcome,
  classifyTrezorScreen,
  driveTrezorPrompt,
  pressTrezorOnce,
} from './emulators/trezor-driver'
import { type TrezorLaunch, startTrezor } from './emulators/trezor-launch'
import { RecordSchema } from './evidence-record'
import { EMULATOR_ACTIONS, nextShotName, parseEmulatorCommand, screenshotFolder } from './rules'
import {
  BridgeRecordSchema,
  type ContainerInspectResult,
  EMULATOR_DEVICES,
  EVIDENCE_ROOT,
  type EmulatorDevice,
  type EmulatorState,
  HELPER,
  LEDGER_MODELS,
  type LedgerModel,
  type RecordedProcess,
  type RunPaths,
  type RunTracking,
  TREZOR_MODELS,
  TrezorAgentRecordSchema,
  type TrezorModel,
  bridgeRecordFile,
  checkId,
  fail,
  inspectTracked,
  invalidMessage,
  isDeferredTrezorBridge,
  isPathInside,
  ledgerElfCacheDir,
  liveStartProblem,
  ownsProcessOnPort,
  readContainersFile,
  readIntentsFile,
  readJsonFile,
  readProcessesFile,
  readReservation,
  readRunState,
  readUnresolvedTrezorBridge,
  removeRunContainers,
  requireJsonFile,
  reservationOwnerAlive,
  resolveUnresolvedTrezorBridge,
  retireDeferredTrezorBridges,
  runPaths,
  selectRunId,
  stopRecordedGroups,
  trackContainers,
  trackHelperStats,
  trezorAgentRecordFile,
  trezorBridgeRecordFile,
  trezorEmuCacheDir,
  withRunLock,
} from './run'

const emulatorStatsStart = trackHelperStats('emulator')

// Controls a run's hardware wallet emulators (Ledger via Speculos + bridge; Trezor via core emulator; Coldcard exits 1 until implemented).
// Usage: helpers/verify emulator start|stop|status|press|reject|screenshot|disconnect|fault [--run <id>]
//          --device ledger|trezor|coldcard [--seed primary|secondary|empty] [--model <ledger or trezor model>] [--bridge]
//          [--auto-approve] [--button <button>] [--recipe <id>] [--step <name>] [--mode <mode>]

const USAGE = `Usage: ${HELPER} emulator ${EMULATOR_ACTIONS.join('|')} [--run <id>] [--device ${EMULATOR_DEVICES.join('|')}] [--seed primary|secondary|empty] [--model ${[...LEDGER_MODELS, ...TREZOR_MODELS].join('|')}] [--bridge] [--auto-approve] [--button <button>] [--account normal|segwit|legacy] [--index <n>] [--cancel] [--recipe <id>] [--step <name>] [--mode <mode>]`

const DEVICE_LABELS: Readonly<Record<EmulatorDevice, string>> = {
  ledger: 'Ledger',
  trezor: 'Trezor',
  coldcard: 'Coldcard',
}

function formatContainerState(state: ContainerInspectResult): string {
  return state.state === 'unavailable' ? `Docker unavailable: ${state.detail}` : state.state
}

/**
 * Stops a device's bridges and removes its containers, forgetting each container only once Docker confirms it gone
 * from the daemon that runs it. Runs under the run's lock; returns the failures, so the caller exits after releasing it.
 */
async function stopDevice(paths: RunPaths, tracking: RunTracking, device: EmulatorDevice): Promise<string[]> {
  const stateResult = readRunState(paths)
  if (stateResult.status === 'invalid') {
    return [`${invalidMessage(stateResult)}.`]
  }
  const containersResult = readContainersFile(paths)
  if (containersResult.status === 'invalid') {
    return [`${invalidMessage(containersResult)}.`]
  }
  const busy = liveStartProblem(paths)
  if (busy !== null) {
    return [busy]
  }
  const name = `emulator:${device}`
  // A Ledger's bridge is in run.json once its start finished, and in processes.json from the moment it was started,
  // so a start that died in between still leaves a record to stop it by.
  const bridges: RecordedProcess[] = (stateResult.status === 'ok' ? (stateResult.value.emulators ?? []) : []).flatMap(
    (emulator) =>
      emulator.device === device && emulator.bridge !== undefined
        ? [{ name: emulator.bridge.name, pid: emulator.bridge.pid, startedAt: emulator.bridge.startedAt }]
        : [],
  )
  let processesFileOk = false
  if (device === 'ledger' || device === 'trezor') {
    const bridgeName = device === 'ledger' ? 'ledger-bridge' : 'trezor-bridge'
    const journal = readProcessesFile(paths)
    if (journal.status === 'invalid') {
      return [`${invalidMessage(journal)}; it may name a ${DEVICE_LABELS[device]} bridge, so nothing was stopped.`]
    }
    processesFileOk = journal.status === 'ok'
    bridges.push(...(journal.status === 'ok' ? journal.value : []).filter((recorded) => recorded.name === bridgeName))
  }
  const unresolvedTrezorRecord = device === 'trezor' ? readUnresolvedTrezorBridge(paths) : null
  const deferredBridges: RecordedProcess[] = []
  const genericBridges: RecordedProcess[] = []
  for (const bridge of bridges) {
    if (unresolvedTrezorRecord !== null && isDeferredTrezorBridge(bridge, unresolvedTrezorRecord)) {
      deferredBridges.push(bridge)
    } else {
      genericBridges.push(bridge)
    }
  }
  const { gone, unresolved } = await stopRecordedGroups(genericBridges)
  if ((device === 'ledger' || device === 'trezor') && gone.length > 0) {
    tracking.forgetEmulatorBridges(gone)
  }
  if (unresolved.length > 0) {
    // Its page could still reach the device: keep its journal entry, control record, reservation and containers.
    return [
      `${unresolved.map(({ recorded, detail }) => `${recorded.name} (PID ${recorded.pid}): ${detail}`).join('; ')}; nothing else was removed. Stop it, then run emulator stop again.`,
    ]
  }
  if (device === 'trezor') {
    const state = stateResult.status === 'ok' ? stateResult.value : null
    const unresolvedRecovery = await resolveUnresolvedTrezorBridge(paths, {
      beforeUnlink: () => {
        retireDeferredTrezorBridges(tracking, state, processesFileOk, deferredBridges)
      },
    })
    if (!unresolvedRecovery.ok) {
      return [`${unresolvedRecovery.error}; nothing else was removed.`]
    }
  }
  if (device === 'ledger') {
    rmSync(bridgeRecordFile(paths), { force: true })
  } else if (device === 'trezor') {
    rmSync(trezorBridgeRecordFile(paths), { force: true })
  }
  const { results, errors } = removeRunContainers(paths, tracking, {
    select: (recorded) => recorded === name,
    log: (line) => {
      console.log(line)
    },
  })
  let clearedReservation = false
  if (errors.length === 0) {
    const reservation = readReservation(paths)
    if (reservation.status === 'ok' && reservation.value.name === name) {
      tracking.writeReservation(null)
      clearedReservation = true
    }
  }
  if (results.length === 0 && errors.length === 0) {
    if (clearedReservation) {
      console.log(`Cleared interrupted ${device} start reservation for run ${paths.runId}.`)
    } else {
      console.log(`No ${device} emulator recorded for run ${paths.runId}.`)
    }
  }
  return errors
}

/** The run's Ledger emulator, once its container is running on the daemon its records name; otherwise a failure. */
function recordedLedger(paths: RunPaths, needsBridge = false): EmulatorState & { model: LedgerModel } {
  const state = requireJsonFile(readRunState(paths)) ?? fail(`Run ${paths.runId} has no run.json.`)
  const ledger = (state.emulators ?? []).find((emulator) => emulator.device === 'ledger')
  if (ledger === undefined) {
    fail(
      `No Ledger emulator is running for run ${paths.runId}. Start one with ${HELPER} emulator start --device ledger${needsBridge ? ' --bridge' : ''}.`,
    )
  }
  const containers = requireJsonFile(readContainersFile(paths)) ?? []
  const inspected = inspectTracked(ledger.containerId, trackContainers(containers, [ledger]).get(ledger.containerId))
  if (inspected.state !== 'running') {
    fail(
      `The Ledger emulator's container ${ledger.containerId} is ${formatContainerState(inspected)}; stop it and start it again.`,
    )
  }
  return { ...ledger, model: ledgerModelOf(ledger.model) }
}

/** A recorded or requested Trezor model, or the Safe 5 (the default) when none is given. */
function trezorModelOf(model: string | undefined): TrezorModel {
  return TREZOR_MODELS.find((candidate) => candidate === model) ?? 'safe5'
}

interface RecordedTrezor {
  emulator: EmulatorState & { model: TrezorModel }
  api: TrezorAgentApi
}

/** The run's Trezor emulator and authenticated agent client, once its container is running on its daemon; otherwise a failure. */
function recordedTrezor(paths: RunPaths): RecordedTrezor {
  const state = requireJsonFile(readRunState(paths)) ?? fail(`Run ${paths.runId} has no run.json.`)
  const trezor = (state.emulators ?? []).find((emulator) => emulator.device === 'trezor')
  if (trezor === undefined) {
    fail(
      `No Trezor emulator is running for run ${paths.runId}. Start one with ${HELPER} emulator start --device trezor.`,
    )
  }
  const containers = requireJsonFile(readContainersFile(paths)) ?? []
  const trezorAgent = requireJsonFile(readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths)))
  const inspected = inspectTracked(
    trezor.containerId,
    trackContainers(containers, [trezor], trezorAgent).get(trezor.containerId),
  )
  if (inspected.state !== 'running') {
    fail(
      `The Trezor emulator's container ${trezor.containerId} is ${formatContainerState(inspected)}; stop it and start it again.`,
    )
  }
  const apiResult = trezorApiFor(paths, trezor)
  if (apiResult.isErr()) {
    fail(`Cannot connect to Trezor agent: ${apiResult.unwrapErr()}`)
  }
  const model = trezorModelOf(trezor.model)
  return { emulator: { ...trezor, model }, api: apiResult.unwrap() }
}

/**
 * The control API of the Ledger's bridge, from the record the bridge wrote. Throws when there is no usable record, or
 * when the control port isn't held by the bridge's process group, so the token never goes to another process.
 */
function controlOf(paths: RunPaths, bridge: NonNullable<EmulatorState['bridge']>): BridgeControl {
  const record = readJsonFile(BridgeRecordSchema, bridgeRecordFile(paths))
  if (record.status !== 'ok' || record.value.pid !== bridge.pid || record.value.controlPort !== bridge.controlPort) {
    throw new Error(`the bridge (PID ${bridge.pid}) left no usable ${bridgeRecordFile(paths)}`)
  }
  const ownership = ownsProcessOnPort(bridge, bridge.controlPort)
  if (!ownership.portOwned) {
    throw new Error(`control port ${bridge.controlPort} is not held by the bridge (PID ${bridge.pid})`)
  }
  if (!ownership.processOurs) {
    throw new Error(`the bridge (PID ${bridge.pid}) is not this run's process`)
  }
  return bridgeControl(record.value)
}

function trezorControlOf(paths: RunPaths, bridge: NonNullable<EmulatorState['bridge']>): TrezorBridgeControl {
  const record = readJsonFile(BridgeRecordSchema, trezorBridgeRecordFile(paths))
  if (record.status !== 'ok' || record.value.pid !== bridge.pid || record.value.controlPort !== bridge.controlPort) {
    throw new Error(`the Trezor bridge (PID ${bridge.pid}) left no usable ${trezorBridgeRecordFile(paths)}`)
  }
  const ownership = ownsProcessOnPort(bridge, bridge.controlPort)
  if (!ownership.portOwned) {
    throw new Error(`control port ${bridge.controlPort} is not held by the Trezor bridge (PID ${bridge.pid})`)
  }
  if (!ownership.processOurs) {
    throw new Error(`the Trezor bridge (PID ${bridge.pid}) is not this run's process`)
  }
  return trezorBridgeControl(record.value)
}

function saveDiagnosticShot(paths: RunPaths, device: EmulatorDevice, what: string, screenshot: string | null): string {
  if (screenshot === null) {
    return ''
  }
  try {
    mkdirSync(paths.logsDir, { recursive: true })
    const file = join(paths.logsDir, `${device}-${what}-${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
    writeFileSync(file, Buffer.from(screenshot, 'base64'))
    return ` Screen saved to ${file}`
  } catch (error) {
    console.error(
      `Warning: could not save diagnostic screenshot (${error instanceof Error ? error.message : String(error)}).`,
    )
    return ''
  }
}

function reportTrezor(paths: RunPaths, what: string, outcome: TrezorDriveOutcome): never {
  for (const line of outcome.trace) {
    console.log(`  ${line}`)
  }
  const describe = (s: { kind: string; mainComponent: string; texts: string[] }): string =>
    s.kind === 'idle' ? 'its idle screen' : `a ${s.kind} screen (${s.mainComponent}) ${JSON.stringify(s.texts)}`
  if (outcome.kind === 'decided') {
    const verb = outcome.action === 'approve' ? 'approved' : 'rejected'
    console.log(`Trezor: ${verb} the prompt (${outcome.steps} step(s)). It now shows ${describe(outcome.ended)}.`)
    process.exit(0)
  }
  if (outcome.kind === 'stepped') {
    console.log(`Trezor: pressed ${outcome.button}. It now shows ${describe(outcome.ended)}.`)
    process.exit(0)
  }
  const saved = saveDiagnosticShot(paths, 'trezor', what, outcome.screenshot)
  fail(`Trezor ${what} stopped: ${outcome.detail}.${saved}`)
}

function report(paths: RunPaths, what: string, stepLabel: string, outcome: DriveOutcome): never {
  for (const line of outcome.trace) {
    console.log(`  ${line}`)
  }
  const describe = (s: { kind: string; texts: string[] }): string =>
    s.kind === 'idle' ? 'its idle screen' : `a ${s.kind} screen ${JSON.stringify(s.texts)}`
  if (outcome.kind === 'decided') {
    const verb = observedFromEvidence(outcome.evidence)
    const suffix =
      outcome.note !== undefined
        ? ` (${outcome.note})`
        : outcome.ended !== null
          ? `. It now shows ${describe(outcome.ended)}`
          : ''
    console.log(`Ledger: ${verb} the prompt${suffix}.`)
    process.exit(0)
  }
  if (outcome.kind === 'stepped') {
    console.log(`Ledger: ${stepLabel}. It now shows ${describe(outcome.ended)}.`)
    process.exit(0)
  }
  const saved = saveDiagnosticShot(paths, 'ledger', what, outcome.screenshot)
  if (outcome.kind === 'uncertain') {
    const ackPhrase = outcome.last.ack === 'acked' ? 'last input acknowledged' : 'last input delivery unknown'
    console.error(
      `Ledger ${what} uncertain (${outcome.tapsSent} step(s) sent; ${ackPhrase}): ${outcome.detail}. Inspect with ${HELPER} emulator status before retrying.${saved}`,
    )
    process.exit(3)
  }
  fail(`Ledger ${what} stopped: ${outcome.detail}.${saved}`)
}

const { values, positionals } = readArgs(
  {
    run: { type: 'string' },
    device: { type: 'string' },
    seed: { type: 'string' },
    model: { type: 'string' },
    bridge: { type: 'boolean' },
    'auto-approve': { type: 'boolean' },
    button: { type: 'string' },
    mode: { type: 'string' },
    recipe: { type: 'string' },
    step: { type: 'string' },
    account: { type: 'string' },
    index: { type: 'string' },
    cancel: { type: 'boolean' },
  },
  {
    usage: USAGE.replace('Usage: ', ''),
    flags: {
      run: 'Run to act on; needed when this checkout has more than one.',
      device: 'ledger, trezor or coldcard.',
      seed: 'start: primary, secondary or empty (Ledger default primary, Trezor default secondary).',
      model: 'start: the device model (Ledger default flex, Trezor default safe5).',
      bridge: 'start: also start the bridge the app reaches the device through.',
      'auto-approve': 'start --bridge: approve every prompt until the first press or reject (takeover also ends it).',
      button:
        'press: one control instead of carrying the prompt through (Ledger left|right|both|next|approve|dismiss; Trezor yes|no|info|next|back|middle).',
      mode: 'fault: ok clears faults and replugs; Ledger locked|wrong-app|bad-sig; Trezor suite-cancel|suite-deny|suite-down|bad-sig|no-xpub|missing-path|invalid-path.',
      recipe: 'screenshot: the recipe whose open attempt gets the image.',
      step: 'screenshot: the step name in the file name.',
      account: 'pick (Trezor): normal, segwit or legacy.',
      index: 'pick (Trezor): account index.',
      cancel: 'pick (Trezor): cancel the waiting account pick.',
    },
  },
  1,
)

const parsed = parseEmulatorCommand({
  action: positionals[0],
  device: values.device,
  seed: values.seed,
  model: values.model,
  bridge: values.bridge,
  autoApprove: values['auto-approve'],
  button: values.button,
  mode: values.mode,
  recipe: values.recipe,
  step: values.step,
  account: values.account,
  index: values.index,
  cancel: values.cancel,
})

if (!parsed.ok) {
  console.error(`${parsed.error}\n${USAGE}`)
  process.exit(2)
}

if (values.run !== undefined) {
  checkId('Run', values.run)
  emulatorStatsStart(values.run)
}

const { command } = parsed
const notYet: (device: EmulatorDevice, action: string) => never = (device, action) =>
  fail(`${DEVICE_LABELS[device]} emulator runner is not implemented yet; cannot run '${action}'.`)

switch (command.action) {
  case 'status': {
    const paths = runPaths(selectRunId(values.run))
    const stateResult = readRunState(paths)
    const containersResult = readContainersFile(paths)
    const intents = readIntentsFile(paths)
    const reservation = readReservation(paths)
    const checkTrezorAgent = command.device === undefined || command.device === 'trezor'
    const trezorAgentResult = checkTrezorAgent
      ? readJsonFile(TrezorAgentRecordSchema, trezorAgentRecordFile(paths))
      : ({ status: 'missing', file: trezorAgentRecordFile(paths) } as const)
    if (stateResult.status === 'invalid') {
      fail(`${invalidMessage(stateResult)}.`)
    }
    if (containersResult.status === 'invalid') {
      fail(`${invalidMessage(containersResult)}.`)
    }
    if (intents.status === 'invalid') {
      fail(`${invalidMessage(intents)}.`)
    }
    if (reservation.status === 'invalid') {
      fail(`${invalidMessage(reservation)}.`)
    }
    if (trezorAgentResult.status === 'invalid') {
      fail(`${invalidMessage(trezorAgentResult)}.`)
    }
    const state = stateResult.status === 'ok' ? stateResult.value : null
    const recordedContainers = containersResult.status === 'ok' ? containersResult.value : []
    const tracked = trackContainers(
      recordedContainers,
      state?.emulators ?? [],
      trezorAgentResult.status === 'ok' ? trezorAgentResult.value : null,
    )
    // A create journaled but not yet recorded, and a start in progress, show before anything is running.
    const pending = [
      ...(intents.status === 'ok' ? intents.value : [])
        .filter((intent) => command.device === undefined || intent.name === `emulator:${command.device}`)
        .map(
          (intent) => `${intent.name}: create pending (container ${intent.containerName}, since ${intent.startedAt})`,
        ),
      ...(reservation.status === 'ok' &&
      (command.device === undefined || reservation.value.name === `emulator:${command.device}`)
        ? [
            `${reservation.value.name}: start ${reservationOwnerAlive(reservation.value) ? 'in progress' : 'interrupted'} (PID ${reservation.value.pid}, since ${reservation.value.reservedAt})`,
          ]
        : []),
    ]
    for (const line of pending) {
      console.log(line)
    }

    const emulators = (state?.emulators ?? []).filter(
      (entry) => command.device === undefined || entry.device === command.device,
    )
    const coveredIds = new Set(emulators.map((entry) => entry.containerId))
    const imagesByContainerId = new Map(recordedContainers.map((entry) => [entry.containerId, entry.image]))
    const extraContainers = [...tracked.values()].filter((entry) => {
      if (coveredIds.has(entry.containerId)) {
        return false
      }
      return command.device === undefined || entry.name === `emulator:${command.device}`
    })

    if (emulators.length === 0 && extraContainers.length === 0 && pending.length === 0) {
      const scope = command.device !== undefined ? `${command.device} emulator` : 'emulators'
      console.log(`No ${scope} recorded for run ${paths.runId}.`)
      process.exit(0)
    }

    const conflicted = [...tracked.values()].some(
      (entry) =>
        entry.conflict !== null &&
        (coveredIds.has(entry.containerId) || extraContainers.some((c) => c.containerId === entry.containerId)),
    )
    for (const emulator of emulators) {
      const inspected = inspectTracked(emulator.containerId, tracked.get(emulator.containerId))
      let screen = ''
      if (emulator.device === 'ledger' && inspected.state === 'running') {
        const model = ledgerModelOf(emulator.model)
        try {
          const shown = classifyScreen(model, await speculosApi(emulatorApiUrl(emulator)).screen())
          screen = ` screen=${shown.kind} ${JSON.stringify(shown.texts)}`
        } catch (error) {
          screen = ` screen=unreadable (${error instanceof Error ? error.message : String(error)})`
        }
      } else if (emulator.device === 'trezor' && inspected.state === 'running') {
        const apiResult = trezorApiFor(paths, emulator)
        if (apiResult.isErr()) {
          screen = ` screen=unreadable (${apiResult.unwrapErr()})`
        } else {
          try {
            const shown = classifyTrezorScreen(await apiResult.unwrap().screen())
            screen = ` screen=${shown.kind} (${shown.mainComponent}) ${JSON.stringify(shown.texts)}`
          } catch (error) {
            screen = ` screen=unreadable (${error instanceof Error ? error.message : String(error)})`
          }
        }
      }
      const modelPart = emulator.model !== undefined ? ` model=${emulator.model}` : ''
      let bridgePart = ''
      if (emulator.bridge !== undefined) {
        let mode: string
        let extra = ''
        try {
          if (emulator.device === 'trezor') {
            const status = await trezorControlOf(paths, emulator.bridge).status()
            mode = `${status.mode}${status.inFlight === null ? '' : `, call=${status.inFlight}`}`
            const q =
              status.quarantine === null ? 'none' : `${status.quarantine.reason}(gen ${status.quarantine.generation})`
            extra = ` awaiting-pick=${status.awaitingPick ? 'yes' : 'no'} calls=${status.calls.length} fault=${status.fault} attached=${status.attached ? 'yes' : 'no'} generation=${status.generation} quarantine=${q}`
          } else {
            const status = await controlOf(paths, emulator.bridge).status()
            mode = `${status.mode}${status.inFlight === null ? '' : `, APDU waiting ${status.inFlight.seconds} s`}`
            const q =
              status.quarantine === null ? 'none' : `${status.quarantine.reason}(gen ${status.quarantine.generation})`
            const awaiting =
              status.awaitingContinuation === null
                ? ''
                : ` awaiting-continuation=${status.awaitingContinuation.seconds}s`
            extra = ` fault=${status.fault} attached=${status.attached ? 'yes' : 'no'} generation=${status.generation} quarantine=${q}${awaiting}`
          }
        } catch (error) {
          mode = `not answering: ${error instanceof Error ? error.message : String(error)}`
        }
        bridgePart = ` bridge=${emulator.bridge.url} (PID ${emulator.bridge.pid}, ${mode})${extra}`
      }
      console.log(
        `${emulator.device}:${modelPart} seed=${emulator.seed} container=${emulator.containerId} (${formatContainerState(inspected)}) health=${emulator.healthUrl}${screen}${bridgePart}`,
      )
    }
    for (const container of extraContainers) {
      const inspected = inspectTracked(container.containerId, container)
      const image = imagesByContainerId.get(container.containerId)
      const imagePart = image !== undefined ? ` image=${image}` : ''
      console.log(
        `${container.name}: container=${container.containerId} (${formatContainerState(inspected)})${imagePart}`,
      )
    }
    process.exit(conflicted ? 1 : 0)
  }

  case 'stop': {
    const paths = runPaths(selectRunId(values.run))
    let failures: string[]
    try {
      failures = await withRunLock(paths, async (tracking) => stopDevice(paths, tracking, command.device))
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
    if (failures.length > 0) {
      fail(`Failed to stop ${command.device} emulator: ${failures.join('; ')}`)
    }
    process.exit(0)
  }

  case 'start': {
    if (command.device === 'trezor') {
      const model = trezorModelOf(command.model)
      try {
        trezorEmuCacheDir()
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
      }
      const paths = runPaths(selectRunId(values.run))
      const state =
        requireJsonFile(readRunState(paths)) ??
        fail(`Run ${paths.runId} has no run.json. Launch it first with ${HELPER} launch.`)
      const launch: TrezorLaunch = { model, seed: command.seed }
      if (command.bridge !== null) {
        launch.bridge = { mode: command.bridge, target: state.url }
      }
      const started = await startTrezor(paths, launch)
      if (started.isErr()) {
        fail(`Trezor emulator did not start: ${started.unwrapErr()}`)
      }
      const emulator = started.unwrap()
      console.log(
        `Trezor ${model} is ready: container ${emulator.containerId.slice(0, 12)}, agent API ${trezorApiUrl(emulator)} (seed ${emulator.seed})`,
      )
      if (emulator.bridge !== undefined) {
        console.log(
          `Open Control Center at ${emulator.bridge.url} to reach the Trezor (bridge ${emulator.bridge.mode}).`,
        )
      }
      process.exit(0)
    }
    if (command.device !== 'ledger') {
      const modelSuffix = command.model !== undefined ? `, model: ${command.model}` : ''
      fail(
        `${DEVICE_LABELS[command.device]} emulator runner is not implemented yet (seed: ${command.seed}${modelSuffix}).`,
      )
    }
    const model = ledgerModelOf(command.model)
    try {
      ledgerElfCacheDir()
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
    const paths = runPaths(selectRunId(values.run))
    const state =
      requireJsonFile(readRunState(paths)) ??
      fail(`Run ${paths.runId} has no run.json. Launch it first with ${HELPER} launch.`)
    const launch: LedgerLaunch = { model, seed: command.seed }
    if (command.bridge !== null) {
      launch.bridge = { mode: command.bridge, target: state.url }
    }
    const started = await startLedger(paths, launch)
    if (started.isErr()) {
      fail(`Ledger emulator did not start: ${started.unwrapErr().message}`)
    }
    const emulator = started.unwrap()
    console.log(
      `Ledger ${model} is ready: container ${emulator.containerId.slice(0, 12)}, Speculos API ${emulatorApiUrl(emulator)}`,
    )
    if (emulator.bridge !== undefined) {
      console.log(`Open Control Center at ${emulator.bridge.url} to reach the Ledger (bridge ${emulator.bridge.mode}).`)
    }
    process.exit(0)
  }

  case 'press':
  case 'reject': {
    if (command.device === 'trezor') {
      const paths = runPaths(selectRunId(values.run))
      const { emulator, api } = recordedTrezor(paths)
      const button = command.action === 'press' ? command.button : undefined
      const what = command.action === 'reject' ? 'reject' : button === undefined ? 'approve' : `press-${button}`
      let outcome: TrezorDriveOutcome
      if (emulator.bridge !== undefined) {
        try {
          const control = trezorControlOf(paths, emulator.bridge)
          outcome = await (command.action === 'reject' ? control.reject() : control.press(button))
        } catch (error) {
          fail(`Trezor ${what} stopped: ${error instanceof Error ? error.message : String(error)}.`)
        }
      } else {
        outcome = await withTrezorDriveLock(paths, async () =>
          command.action === 'reject'
            ? driveTrezorPrompt(api, 'reject')
            : button === undefined
              ? driveTrezorPrompt(api, 'approve')
              : pressTrezorOnce(api, button),
        )
      }
      reportTrezor(paths, what, outcome)
    }
    if (command.device !== 'ledger') {
      notYet(command.device, command.action)
    }
    const paths = runPaths(selectRunId(values.run))
    const ledger = recordedLedger(paths)
    const api = speculosApi(emulatorApiUrl(ledger))
    const button = command.action === 'press' ? command.button : undefined
    const { bridge } = ledger
    const what = command.action === 'reject' ? 'reject' : button === undefined ? 'approve' : `press-${button}`
    const stepLabel = button === undefined ? what : `pressed ${button}`
    let outcome: DriveOutcome
    if (bridge !== undefined) {
      let control: BridgeControl
      try {
        control = controlOf(paths, bridge)
      } catch (error) {
        fail(`Ledger ${what} stopped: ${error instanceof Error ? error.message : String(error)}.`)
      }
      try {
        outcome = await (command.action === 'reject' ? control.reject() : control.press(button))
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        if (error instanceof BridgeControlError && error.knownZeroInput) {
          fail(`Ledger ${what} stopped: ${detail}.`)
        }
        console.error(
          `Ledger ${what} uncertain: ${detail}; cannot tell whether an input was sent. Inspect with ${HELPER} emulator status before retrying.`,
        )
        process.exit(3)
      }
    } else {
      outcome = await withLedgerDriveLock(paths, async () =>
        command.action === 'reject'
          ? drivePrompt(api, ledger.model, 'reject')
          : button === undefined
            ? drivePrompt(api, ledger.model, 'approve')
            : pressOnce(api, ledger.model, button),
      )
    }
    report(paths, what, stepLabel, outcome)
  }

  case 'pick': {
    const paths = runPaths(selectRunId(values.run))
    const { emulator } = recordedTrezor(paths)
    if (emulator.bridge === undefined) {
      fail(
        `Trezor pick needs the bridge. Stop the Trezor and start it again with ${HELPER} emulator stop --device trezor && ${HELPER} emulator start --device trezor --bridge.`,
      )
    }
    try {
      const control = trezorControlOf(paths, emulator.bridge)
      const decision = command.cancel
        ? ({ cancel: true } as const)
        : ({ accountType: command.accountType, index: command.index } as const)
      await control.pick(decision)
      if (command.cancel) {
        console.log('Trezor: cancelled account selection.')
      } else {
        console.log(`Trezor: picked ${command.accountType} account index ${command.index}.`)
      }
      process.exit(0)
    } catch (error) {
      fail(`Trezor pick failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  case 'takeover': {
    const paths = runPaths(selectRunId(values.run))
    const { emulator } = recordedTrezor(paths)
    if (emulator.bridge === undefined) {
      fail(
        `Trezor takeover needs the bridge. Stop the Trezor and start it again with ${HELPER} emulator stop --device trezor && ${HELPER} emulator start --device trezor --bridge.`,
      )
    }
    try {
      const status = await trezorControlOf(paths, emulator.bridge).takeover()
      console.log(`Trezor: manual takeover active (mode=${status.mode}).`)
      process.exit(0)
    } catch (error) {
      fail(`Trezor takeover failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  case 'screenshot': {
    if (command.device !== 'ledger' && command.device !== 'trezor') {
      notYet(command.device, command.action)
    }
    const paths = runPaths(selectRunId(values.run))
    const runFolder = join(EVIDENCE_ROOT, paths.runId)
    const record = requireJsonFile(readJsonFile(RecordSchema, join(runFolder, 'evidence.json')))
    const target = screenshotFolder(record?.attempts ?? [], command.recipe)
    if (!target.ok) {
      fail(target.error)
    }
    const folder = target.folder === null ? runFolder : join(runFolder, target.folder)
    if (!isPathInside(folder, runFolder)) {
      fail(`Refusing to write outside ${runFolder}: ${folder}`)
    }
    // The screen first, so a failed read leaves no empty folder behind.
    let png: Buffer
    if (command.device === 'trezor') {
      const { emulator, api } = recordedTrezor(paths)
      try {
        png = await (emulator.bridge === undefined
          ? api.screenshot()
          : trezorControlOf(paths, emulator.bridge).screenshot())
      } catch (error) {
        fail(`Could not read the Trezor screen: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      const ledger = recordedLedger(paths)
      try {
        png = await (ledger.bridge === undefined
          ? speculosApi(emulatorApiUrl(ledger)).screenshot()
          : controlOf(paths, ledger.bridge).screenshot())
      } catch (error) {
        fail(`Could not read the Ledger screen: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    mkdirSync(folder, { recursive: true })
    const file = join(folder, nextShotName(readdirSync(folder), command.step, command.device))
    writeFileSync(file, png)
    console.log(file)
    process.exit(0)
  }

  case 'disconnect': {
    if (command.device === 'trezor') {
      const paths = runPaths(selectRunId(values.run))
      const { emulator } = recordedTrezor(paths)
      if (emulator.bridge === undefined) {
        fail(
          `Trezor disconnect needs the bridge. Stop the Trezor and start it again with ${HELPER} emulator stop --device trezor && ${HELPER} emulator start --device trezor --bridge.`,
        )
      }
      try {
        const status = await trezorControlOf(paths, emulator.bridge).disconnect()
        if (status.quarantine !== null) {
          console.log(
            `Trezor disconnected and quarantined (${status.quarantine.reason}, generation ${status.quarantine.generation}). Restart it with ${HELPER} emulator stop --device trezor, then ${HELPER} emulator start --device trezor --bridge.`,
          )
        } else {
          console.log(
            `Trezor disconnected: fault=${status.fault}, attached=${status.attached ? 'yes' : 'no'}, generation=${status.generation}. Plug it back in with ${HELPER} emulator fault --device trezor --mode ok.`,
          )
        }
        process.exit(0)
      } catch (error) {
        fail(`Trezor disconnect failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (command.device !== 'ledger') {
      notYet(command.device, command.action)
    }
    const paths = runPaths(selectRunId(values.run))
    const ledger = recordedLedger(paths, true)
    if (ledger.bridge === undefined) {
      fail(
        `Ledger disconnect needs the bridge. Stop the Ledger and start it again with ${HELPER} emulator stop --device ledger && ${HELPER} emulator start --device ledger --bridge.`,
      )
    }
    try {
      const status = await controlOf(paths, ledger.bridge).disconnect()
      if (status.quarantine !== null) {
        console.log(
          `Ledger disconnected and quarantined (${status.quarantine.reason}, generation ${status.quarantine.generation}). Restart it with ${HELPER} emulator stop --device ledger, then ${HELPER} emulator start --device ledger --bridge.`,
        )
      } else {
        console.log(
          `Ledger disconnected: fault=${status.fault}, attached=${status.attached ? 'yes' : 'no'}, generation=${status.generation}. Plug it back in with ${HELPER} emulator fault --device ledger --mode ok.`,
        )
      }
      if (status.inFlight !== null) {
        console.log(
          `An APDU already on the device (${status.inFlight.seconds} s) was answered 409; any prompt on the device is rejected in the background.`,
        )
      }
      process.exit(0)
    } catch (error) {
      fail(`Ledger disconnect failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  case 'fault': {
    if (command.device === 'trezor') {
      const paths = runPaths(selectRunId(values.run))
      const { emulator } = recordedTrezor(paths)
      if (emulator.bridge === undefined) {
        fail(
          `Trezor fault needs the bridge. Stop the Trezor and start it again with ${HELPER} emulator stop --device trezor && ${HELPER} emulator start --device trezor --bridge.`,
        )
      }
      try {
        const status = await trezorControlOf(paths, emulator.bridge).fault(command.mode)
        console.log(
          `Trezor fault=${status.fault}, attached=${status.attached ? 'yes' : 'no'}, generation=${status.generation}.`,
        )
        process.exit(0)
      } catch (error) {
        fail(`Trezor fault failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (command.device !== 'ledger') {
      notYet(command.device, command.action)
    }
    const paths = runPaths(selectRunId(values.run))
    const ledger = recordedLedger(paths, true)
    if (ledger.bridge === undefined) {
      fail(
        `Ledger fault needs the bridge. Stop the Ledger and start it again with ${HELPER} emulator stop --device ledger && ${HELPER} emulator start --device ledger --bridge.`,
      )
    }
    try {
      const status = await controlOf(paths, ledger.bridge).fault(command.mode)
      console.log(
        `Ledger fault=${status.fault}, attached=${status.attached ? 'yes' : 'no'}, generation=${status.generation}.`,
      )
      if (status.inFlight !== null) {
        console.log(`An APDU already on the device (${status.inFlight.seconds} s) is answered as before.`)
      }
      process.exit(0)
    } catch (error) {
      fail(`Ledger fault failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
