import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { EMULATOR_DEVICE_RUNNERS, implementedEmulatorDevices } from './round-drivers/registry'
import {
  type GateOutcome,
  IMPLEMENTED_EMULATOR_DEVICES,
  MANUAL_CLI_TRANSCRIPT_RECIPES,
  PENDING_PACKAGED_SIGN_DEVICES,
  REQUIRED_GATES,
  type RoundParityInput,
  type RunLedgerEntry,
  type UnitPassOutcome,
  buildRoundPlan,
  evaluateRoundParity,
  laneForRecipe,
  loadMappedRecipeIds,
  packagedSignRecipeFor,
  verifyManualCliTranscript,
} from './round-parity'

function buildValidManualLog(model: 'flex' | 'nanosp'): string {
  return [
    '2026-11-29T13:47:32.264Z $ helpers/verify emulator reject --device ledger --run test-w',
    '2026-11-29T13:47:34.282Z   ["Review message"] -> tap Reject at (96, 552)',
    '2026-11-29T13:47:34.282Z   idle',
    '2026-11-29T13:47:34.282Z Ledger: rejected the prompt. It now shows its idle screen.',
    '2026-11-29T13:47:34.283Z helpers/verify emulator exit=0 signal=null',
    '$ helpers/verify emulator status --device ledger --run test-w',
    `ledger: model=${model} seed=primary container=abc (running) screen=review ["Review message"] bridge=http://127.0.0.1:1 (PID 1, manual, APDU waiting 1 s) fault=ok attached=yes generation=1 quarantine=none`,
    'helpers/verify emulator exit=0 signal=null',
    '$ helpers/verify emulator press --device ledger --run test-w',
    '  ["Sign message?"] -> tap Hold to sign at (137, 430)',
    '  idle',
    'Ledger: approved the prompt. It now shows its idle screen.',
    'helpers/verify emulator exit=0 signal=null',
    '$ helpers/verify emulator fault --device ledger --mode locked --run test-w',
    'Ledger fault=locked, attached=yes, generation=1.',
    'helpers/verify emulator exit=0 signal=null',
    '$ helpers/verify doctor --run test-w',
    `FAIL  emulators        ledger (${model}): the Ledger fault locked is active`,
    'helpers/verify doctor exit=1 signal=null',
    '$ helpers/verify emulator disconnect --device ledger --run test-w',
    'Ledger disconnected: fault=ok, attached=no, generation=2.',
    'helpers/verify emulator exit=0 signal=null',
    '$ helpers/verify emulator fault --device ledger --mode ok --run test-w',
    'Ledger fault=ok, attached=yes, generation=3.',
    'helpers/verify emulator exit=0 signal=null',
  ].join('\n')
}

function buildValidKilledBridgeLog(): string {
  return [
    '$ helpers/verify emulator status --device ledger --run test-w8',
    'ledger: model=flex seed=primary container=abc (running) screen=idle ["Bitcoin"] bridge=http://127.0.0.1:1 (PID 1, manual) fault=ok attached=yes generation=1 quarantine=none',
    'helpers/verify emulator exit=0 signal=null',
    '$ helpers/verify emulator press --device ledger --run test-w8',
    'Ledger approve uncertain: control API reply lost (fetch failed); cannot tell whether an input was sent. Inspect with helpers/verify emulator status before retrying.',
    'helpers/verify emulator exit=3 signal=null',
    '$ helpers/verify emulator status --device ledger --run test-w8',
    'ledger: model=flex seed=primary container=abc (running) screen=idle ["Bitcoin"] bridge=http://127.0.0.1:1 (PID 1, not answering: control port 2 is not held by the bridge (PID 1))',
    'helpers/verify emulator exit=0 signal=null',
    '$ helpers/verify doctor --run test-w8',
    'FAIL  emulators        ledger (flex): bridge PID 1 is not this run process',
    'helpers/verify doctor exit=1 signal=null',
  ].join('\n')
}

interface PassingFixture {
  input: RoundParityInput
  cleanup: () => void
}

function createPassingFixture(mappedRecipes: readonly string[], includePackagedSign = true): PassingFixture {
  const dir = mkdtempSync(join(tmpdir(), 'bcc-parity-fixtures-'))
  const w5Path = join(dir, 'w5.log')
  const w6Path = join(dir, 'w6.log')
  const w8Path = join(dir, 'w8.log')
  writeFileSync(w5Path, buildValidManualLog('flex'))
  writeFileSync(w6Path, buildValidManualLog('nanosp'))
  writeFileSync(w8Path, buildValidKilledBridgeLog())
  const logFileFor = (recipe: string, index: number): string => {
    if (recipe === 'manual-flex') {
      return w5Path
    }
    if (recipe === 'manual-nanosp') {
      return w6Path
    }
    if (recipe === 'killed-bridge') {
      return w8Path
    }
    return `w${index}.log`
  }
  const basePlanned = buildRoundPlan('test-round', mappedRecipes)
  const plannedRuns = includePackagedSign
    ? [
        ...basePlanned,
        ...IMPLEMENTED_EMULATOR_DEVICES.map((device, offset) => ({
          index: basePlanned.length + offset + 1,
          runId: `test-round-w${basePlanned.length + offset + 1}`,
          recipe: packagedSignRecipeFor(device),
          variant: device,
          phase: 'smoke' as const,
          lane: 'electron' as const,
          priority: 50,
        })),
      ]
    : basePlanned
  const gates: GateOutcome[] = REQUIRED_GATES.map((name) => ({
    name,
    command: `corepack pnpm ${name}`,
    exitCode: 0,
    durationMs: 1000,
    logFile: `${name}.log`,
    startedAt: '2026-11-28T00:00:00.000Z',
    finishedAt: '2026-11-28T00:00:01.000Z',
  }))
  const unitPasses: UnitPassOutcome[] = ([1, 2, 3] as const).map((pass) => ({
    pass,
    loaded: pass === 2,
    exitCode: 0,
    durationMs: 20_000,
    passed: 350,
    failed: 0,
    skipped: 20,
    loadWorkers: pass === 2 ? 8 : 0,
    remainingYesCount: 0,
    slowest: [],
    overThirdTimeout: [],
    logFile: `unit${pass}.log`,
    jsonFile: `unit${pass}.json`,
  }))
  const ledger: RunLedgerEntry[] = plannedRuns.map((planned) => ({
    run: planned.runId,
    recipe: planned.recipe,
    variant: planned.variant,
    phase: planned.phase,
    lane: planned.lane,
    result: 'Verified',
    reason: '',
    durationMs: 5000,
    doctorPassed: true,
    evidenceExists: true,
    cleanupClean: true,
    logFileExists: true,
    buildTreeMatch: true,
    smokeClean: planned.recipe === 'packaged-smoke' ? true : undefined,
    releaseTraceOk: planned.recipe === 'notices-release' ? true : undefined,
    manualCliTranscriptOk: MANUAL_CLI_TRANSCRIPT_RECIPES.has(planned.recipe) ? true : undefined,
    logFile: logFileFor(planned.recipe, planned.index),
    time: '2026-11-28T00:05:00.000Z',
  }))
  return {
    input: {
      mappedRecipes,
      plannedRuns,
      gates,
      unitPasses,
      live: {
        exitCode: 0,
        durationMs: 45_000,
        passed: 19,
        failed: 0,
        skipped: 0,
        afterLiveContainers: [],
        afterLiveAuditError: null,
        logFile: 'live.log',
        jsonFile: 'live.json',
      },
      packageBuild: {
        exitCode: 0,
        durationMs: 25_000,
        appBundle: 'Bitcoin Control Center.app',
        logFile: 'package.log',
      },
      ledger,
      leftovers: {
        scratchRemaining: [],
        roundProcesses: [],
        containers: [],
        roundListeners: [],
        auditErrors: [],
        checkedPorts: 250,
        checkedPids: 160,
        stage4aClean: true,
        stage4aDetail: '0 scratch, 0 procs, 0 containers, 0 listeners, 0 errors',
      },
      stamps: {
        startCommit: '0514b13000000000',
        startTree: 'abcd1234ef567890',
        endCommit: '0514b13000000000',
        endTree: 'abcd1234ef567890',
        startCodeTree: '1111222233334444',
        endCodeTree: '1111222233334444',
        startStatus: '',
        endStatus: '',
        prodDiffFiles: [],
        prodDiffError: null,
        runBuildTreeMismatches: [],
      },
      execution: {
        fullRound: true,
        partialReasons: [],
        flagsSummary: '--prefix test-round --require-no-prod-diff',
        concurrency: { web: 6, ledger: 3, electron: 2 },
      },
      enforceNoProdDiff: true,
    },
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function withPassingInput(
  mappedRecipes: readonly string[],
  run: (input: RoundParityInput) => void,
  includePackagedSign = true,
): void {
  const fixture = createPassingFixture(mappedRecipes, includePackagedSign)
  try {
    run(fixture.input)
  } finally {
    fixture.cleanup()
  }
}

describe('round-parity', () => {
  it('plans all mapped recipes plus 24 extra/repeated runs and passes parity when clean with packaged signing', () => {
    const mapped = loadMappedRecipeIds()
    assert.ok(mapped.length > 0)
    assert.equal(buildRoundPlan('test-round', mapped).length, mapped.length + 24)
    assert.deepEqual(
      buildRoundPlan('test-round', mapped)
        .filter((run) => run.recipe === 'add-ledger')
        .map((run) => run.variant),
      ['flex', 'nanosp', 'nanox', 'stax', 'regression'],
    )
    withPassingInput(mapped, (input) => {
      assert.equal(input.plannedRuns.length, mapped.length + 24 + IMPLEMENTED_EMULATOR_DEVICES.length)
      const report = evaluateRoundParity(input)
      assert.equal(report.ok, true, report.failures.join('\n'))
      assert.equal(report.fullRound, true)
      assert.equal(report.verdict, 'PASS')
      assert.equal(report.failures.length, 0)
      assert.match(report.markdown, /\| Mapped recipe \| add-ledger \|/)
      assert.match(report.markdown, /\| Audit \| tree stamp \|/)
      assert.match(report.markdown, /\| Packaged signing \| packaged-sign-ledger \|/)
      assert.match(report.markdown, /\| Packaged signing \| packaged-sign-trezor \|/)
    })
  })

  it('derives packaged parity from the exhaustive device runner registry and fails when a newly enabled runner lacks its packaged row', () => {
    const mapped = loadMappedRecipeIds()
    const withColdcardEnabled = implementedEmulatorDevices({
      ...EMULATOR_DEVICE_RUNNERS,
      coldcard: { implemented: true },
    })
    assert.deepEqual(withColdcardEnabled, ['ledger', 'trezor', 'coldcard'])
    withPassingInput(mapped, (input) => {
      const report = evaluateRoundParity({
        ...input,
        implementedDevices: withColdcardEnabled,
      })
      assert.equal(report.ok, false)
      assert.equal(report.verdict, 'FAIL')
      assert.equal(
        report.failures.some((msg) => msg.includes('packaged-sign-coldcard') && msg.includes('missing')),
        true,
      )
    })
  })

  it('maps packaged-sign-* recipes to the electron lane and reports pending devices as PENDING (not PASS) until their chunks land', () => {
    assert.deepEqual(PENDING_PACKAGED_SIGN_DEVICES, {})
    assert.equal(laneForRecipe('packaged-sign-trezor'), 'electron')
    assert.equal(laneForRecipe('packaged-sign-ledger'), 'electron')

    const mapped = loadMappedRecipeIds().filter((id) => id !== 'packaged-sign-trezor' && id !== 'packaged-sign-ledger')
    withPassingInput(
      mapped,
      (input) => {
        const report = evaluateRoundParity({
          ...input,
          pendingPackagedSignDevices: {
            trezor: 'pending until chunk 5 (packaged Trezor signature journey)',
            ledger: 'pending until chunk 6 (packaged Ledger signature journey)',
          },
        })
        assert.equal(report.ok, true, report.failures.join('\n'))
        assert.equal(report.fullRound, true)
        assert.equal(report.verdict, 'PASS')
        assert.equal(report.pendingCoverage.length, 2)
        const trezorRow = report.rows.find(
          (row) => row.category === 'Packaged signing' && row.item === 'packaged-sign-trezor',
        )
        const ledgerRow = report.rows.find(
          (row) => row.category === 'Packaged signing' && row.item === 'packaged-sign-ledger',
        )
        assert.equal(trezorRow?.status, 'PENDING')
        assert.equal(ledgerRow?.status, 'PENDING')
        assert.match(report.markdown, /\| Packaged signing \| packaged-sign-trezor \| PENDING \|.*\| PENDING \|/)
        assert.match(report.markdown, /\| Packaged signing \| packaged-sign-ledger \| PENDING \|.*\| PENDING \|/)
        assert.match(report.markdown, /## Pending Coverage/)
      },
      false,
    )
  })

  it('hard-fails a full round when a pending mark is removed and packaged-sign coverage is missing, failing, or on the web lane', () => {
    const mapped = loadMappedRecipeIds()
    const mappedWithoutPackaged = mapped.filter((id) => id !== 'packaged-sign-trezor' && id !== 'packaged-sign-ledger')

    // Missing after removing the trezor pending mark (simulating chunk 5)
    withPassingInput(
      mappedWithoutPackaged,
      (input) => {
        const report = evaluateRoundParity({
          ...input,
          pendingPackagedSignDevices: { ledger: 'pending until chunk 6 (packaged Ledger signature journey)' },
        })
        assert.equal(report.ok, false)
        assert.equal(report.fullRound, true)
        assert.equal(report.verdict, 'FAIL')
        assert.equal(
          report.failures.some((msg) => msg.includes('packaged-sign-trezor') && msg.includes('missing')),
          true,
        )
        const ledgerRow = report.rows.find(
          (row) => row.category === 'Packaged signing' && row.item === 'packaged-sign-ledger',
        )
        assert.equal(ledgerRow?.status, 'PENDING')
      },
      false,
    )

    // Missing both after removing all pending marks (simulating chunk 6)
    withPassingInput(
      mappedWithoutPackaged,
      (input) => {
        const report = evaluateRoundParity({ ...input, pendingPackagedSignDevices: {} })
        assert.equal(report.ok, false)
        assert.equal(report.verdict, 'FAIL')
        assert.equal(
          report.failures.some((msg) => msg.includes('packaged-sign-ledger') && msg.includes('missing')),
          true,
        )
        assert.equal(
          report.failures.some((msg) => msg.includes('packaged-sign-trezor') && msg.includes('missing')),
          true,
        )
      },
      false,
    )

    // Wrong lane (web) does not count as packaged coverage
    withPassingInput(mapped, (input) => {
      const planned = input.plannedRuns.find((run) => run.recipe === 'packaged-sign-trezor')
      const target = input.ledger.find((entry) => entry.recipe === 'packaged-sign-trezor')
      assert.ok(planned !== undefined && target !== undefined)
      const modifiedPlanned = input.plannedRuns.map((run) =>
        run.recipe === 'packaged-sign-trezor' ? { ...run, lane: 'web' as const } : run,
      )
      target.lane = 'web'
      const report = evaluateRoundParity({
        ...input,
        plannedRuns: modifiedPlanned,
        pendingPackagedSignDevices: {},
      })
      assert.equal(report.ok, false)
      assert.equal(report.verdict, 'FAIL')
      assert.equal(
        report.failures.some((msg) => msg.includes('packaged-sign-trezor') && msg.includes('lane=web')),
        true,
      )
    })

    // Failing packaged-sign-trezor hard-fails
    withPassingInput(mapped, (input) => {
      const target = input.ledger.find((entry) => entry.recipe === 'packaged-sign-trezor')
      assert.ok(target !== undefined)
      target.result = 'Failed'
      const report = evaluateRoundParity({ ...input, pendingPackagedSignDevices: {} })
      assert.equal(report.ok, false)
      assert.equal(report.verdict, 'FAIL')
      assert.equal(
        report.failures.some((msg) => msg.includes('packaged-sign-trezor')),
        true,
      )
    })
  })

  it('negative: fails the round on a deliberately failing recipe', () => {
    const mapped = loadMappedRecipeIds()
    withPassingInput(mapped, (input) => {
      const target = input.ledger.find((entry) => entry.phase === 'regression' && entry.recipe === 'app-shell')
      assert.ok(target !== undefined)
      target.result = 'Failed'
      target.reason = 'deliberate test failure'
      const report = evaluateRoundParity(input)
      assert.equal(report.ok, false)
      assert.equal(report.verdict, 'FAIL')
      assert.equal(
        report.failures.some((msg) => msg.includes('app-shell')),
        true,
      )
    })
  })

  it('negative: fails a full round when a mapped recipe or planned extra row is missing from the ledger', () => {
    const mapped = loadMappedRecipeIds()
    withPassingInput(mapped, (input) => {
      input.ledger = input.ledger.filter((entry) => !(entry.phase === 'regression' && entry.recipe === 'pin-lock'))
      const report = evaluateRoundParity(input)
      assert.equal(report.ok, false)
      assert.equal(report.fullRound, true)
      assert.equal(report.verdict, 'FAIL')
      assert.equal(
        report.failures.some((msg) => msg.includes('pin-lock') && msg.includes('missing')),
        true,
      )
    })

    withPassingInput(mapped, (missingExtraInput) => {
      missingExtraInput.ledger = missingExtraInput.ledger.filter((entry) => entry.recipe !== 'killed-bridge')
      const missingExtraReport = evaluateRoundParity(missingExtraInput)
      assert.equal(missingExtraReport.ok, false)
      assert.equal(missingExtraReport.fullRound, true)
      assert.equal(missingExtraReport.verdict, 'FAIL')
      assert.equal(
        missingExtraReport.failures.some((msg) => msg.includes('killed-bridge') && msg.includes('missing')),
        true,
      )
    })
  })

  it('negative: fails the round when a leaked process or observer error remains in leftovers audit', () => {
    const mapped = loadMappedRecipeIds()
    withPassingInput(mapped, (input) => {
      input.leftovers.roundProcesses = ['PID 99999 node sentinel']
      const report = evaluateRoundParity(input)
      assert.equal(report.ok, false)
      assert.equal(
        report.failures.some((msg) => msg.includes('Leftovers audit failed') && msg.includes('99999')),
        true,
      )
    })

    withPassingInput(mapped, (obsInput) => {
      obsInput.leftovers.auditErrors = ['docker ps failed (status=1): daemon unreachable']
      const obsReport = evaluateRoundParity(obsInput)
      assert.equal(obsReport.ok, false)
      assert.equal(
        obsReport.failures.some((msg) => msg.includes('daemon unreachable')),
        true,
      )
    })
  })

  it('negative: fails and voids the round when the tree stamp changes mid-round', () => {
    const mapped = loadMappedRecipeIds()
    withPassingInput(mapped, (input) => {
      input.stamps.endTree = 'deadbeef00001111'
      const report = evaluateRoundParity(input)
      assert.equal(report.ok, false)
      assert.equal(
        report.failures.some((msg) => msg.includes('Tree stamp changed')),
        true,
      )
    })
  })

  it('negative: fails when live Speculos count is below 8 or unit passes diverge', () => {
    const mapped = loadMappedRecipeIds()
    withPassingInput(mapped, (liveInput) => {
      assert.ok(liveInput.live !== null)
      liveInput.live.passed = 4
      const liveReport = evaluateRoundParity(liveInput)
      assert.equal(liveReport.ok, false)
      assert.equal(
        liveReport.failures.some((msg) => msg.includes('ledger-integration.test.ts')),
        true,
      )
    })

    withPassingInput(mapped, (unitInput) => {
      assert.ok(unitInput.unitPasses[1] !== undefined)
      unitInput.unitPasses[1].passed = 340
      const unitReport = evaluateRoundParity(unitInput)
      assert.equal(unitReport.ok, false)
      assert.equal(
        unitReport.failures.some((msg) => msg.includes('diverged')),
        true,
      )
    })
  })

  it('negative: fails when notices-release omits releaseTraceOk or run tuple mismatches planned slot', () => {
    const mapped = loadMappedRecipeIds()
    withPassingInput(mapped, (traceInput) => {
      const release = traceInput.ledger.find(
        (entry) => entry.phase === 'shutdown' && entry.recipe === 'notices-release',
      )
      assert.ok(release !== undefined)
      release.releaseTraceOk = undefined
      const traceReport = evaluateRoundParity(traceInput)
      assert.equal(traceReport.ok, false)
      assert.equal(
        traceReport.failures.some((msg) => msg.includes('notices-release')),
        true,
      )
    })

    withPassingInput(mapped, (tupleInput) => {
      assert.ok(tupleInput.ledger[0] !== undefined)
      tupleInput.ledger[0].variant = 'wrong-variant'
      const tupleReport = evaluateRoundParity(tupleInput)
      assert.equal(tupleReport.ok, false)
      assert.equal(
        tupleReport.failures.some((msg) => msg.includes('Run set mismatch')),
        true,
      )
    })
  })

  it('negative: fails w5 (manual-flex), w6 (manual-nanosp), and w8 (killed-bridge) on missing, absent, or synthetic CLI transcripts', () => {
    const mapped = loadMappedRecipeIds()
    const tmp = mkdtempSync(join(tmpdir(), 'bcc-manual-transcript-'))
    try {
      assert.equal(verifyManualCliTranscript('manual-flex', buildValidManualLog('flex')).ok, true)
      assert.equal(verifyManualCliTranscript('manual-nanosp', buildValidManualLog('nanosp')).ok, true)
      assert.equal(verifyManualCliTranscript('killed-bridge', buildValidKilledBridgeLog()).ok, true)

      for (const recipe of ['manual-flex', 'manual-nanosp', 'killed-bridge'] as const) {
        withPassingInput(mapped, (missingFlagInput) => {
          const target = missingFlagInput.ledger.find((entry) => entry.recipe === recipe)
          assert.ok(target !== undefined)
          target.manualCliTranscriptOk = undefined
          const report = evaluateRoundParity(missingFlagInput)
          assert.equal(report.ok, false)
          assert.equal(report.verdict, 'FAIL')
          assert.equal(
            report.failures.some((msg) => msg.includes(recipe) && msg.includes('manualCli=false')),
            true,
          )
        })

        withPassingInput(mapped, (absentFileInput) => {
          const absentTarget = absentFileInput.ledger.find((entry) => entry.recipe === recipe)
          assert.ok(absentTarget !== undefined)
          absentTarget.logFile = join(tmp, `${recipe}-absent-after-snapshot.log`)
          absentTarget.logFileExists = true
          absentTarget.manualCliTranscriptOk = true
          const absentReport = evaluateRoundParity(absentFileInput)
          assert.equal(absentReport.ok, false)
          assert.equal(absentReport.verdict, 'FAIL')
          assert.equal(
            absentReport.failures.some((msg) => msg.includes(recipe) && msg.includes('log file absent or unreadable')),
            true,
          )
        })
      }

      const synthManualPath = join(tmp, 'w5-synth.log')
      writeFileSync(
        synthManualPath,
        [
          '$ helpers/verify emulator reject --device ledger --run test-w5',
          'helpers/verify emulator exit=0 signal=null',
          'GET /status mode=manual',
          '$ helpers/verify emulator press --device ledger --run test-w5',
          'helpers/verify emulator exit=0 signal=null',
        ].join('\n'),
      )
      for (const recipe of ['manual-flex', 'manual-nanosp'] as const) {
        withPassingInput(mapped, (synthInput) => {
          const target = synthInput.ledger.find((entry) => entry.recipe === recipe)
          assert.ok(target !== undefined)
          target.logFile = synthManualPath
          target.manualCliTranscriptOk = true
          const report = evaluateRoundParity(synthInput)
          assert.equal(report.ok, false)
          assert.equal(
            report.failures.some((msg) => msg.includes(recipe) && msg.includes('approval result with idle screen')),
            true,
          )
        })
      }

      const synthKilledPath = join(tmp, 'w8-synth.log')
      writeFileSync(
        synthKilledPath,
        [
          '$ helpers/verify emulator status --device ledger --run test-w8',
          'helpers/verify emulator exit=0 signal=null',
          'Killed control listener while press waited idle: exit=3',
          '$ helpers/verify doctor --run test-w8',
          'helpers/verify doctor exit=1 signal=null',
        ].join('\n'),
      )
      withPassingInput(mapped, (synthKilledInput) => {
        const killedEntry = synthKilledInput.ledger.find((entry) => entry.recipe === 'killed-bridge')
        assert.ok(killedEntry !== undefined)
        killedEntry.logFile = synthKilledPath
        killedEntry.manualCliTranscriptOk = true
        const synthKilledReport = evaluateRoundParity(synthKilledInput)
        assert.equal(synthKilledReport.ok, false)
        assert.equal(
          synthKilledReport.failures.some(
            (msg) =>
              msg.includes('killed-bridge') &&
              msg.includes('pre-kill status screen=idle') &&
              msg.includes('lost control API reply diagnostic'),
          ),
          true,
        )
      })

      const outOfOrderKilledPath = join(tmp, 'w8-order.log')
      writeFileSync(
        outOfOrderKilledPath,
        [
          '$ helpers/verify emulator press --device ledger --run test-w8',
          'Ledger approve uncertain: control API reply lost (fetch failed); cannot tell whether an input was sent.',
          'helpers/verify emulator exit=3 signal=null',
          '$ helpers/verify emulator status --device ledger --run test-w8',
          'ledger: model=flex screen=idle ["Bitcoin"] bridge=http://127.0.0.1:1 (PID 1, not answering)',
          '$ helpers/verify doctor --run test-w8',
          'FAIL  emulators        bridge down',
          'helpers/verify doctor exit=1 signal=null',
        ].join('\n'),
      )
      assert.equal(
        verifyManualCliTranscript('killed-bridge', readFileSync(outOfOrderKilledPath, 'utf8')).missing.includes(
          'pre-kill screen=idle precedes lost control reply',
        ),
        true,
      )

      withPassingInput(mapped, (realInput) => {
        const realReport = evaluateRoundParity(realInput)
        assert.equal(realReport.ok, true, realReport.failures.join('\n'))
      })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('marks partial runs with PARTIAL verdict and out-of-scope note, and fails failed partial runs clearly', () => {
    const mapped = ['app-shell']
    withPassingInput(mapped, (input) => {
      input.plannedRuns = input.plannedRuns.filter((item) => item.recipe === 'app-shell')
      input.ledger = input.ledger.filter((entry) => entry.recipe === 'app-shell')
      input.skipGateChecks = true
      input.outOfScopeRunCount = 81
      input.execution = {
        fullRound: false,
        partialReasons: ['--only app-shell', '--skip-gates'],
        flagsSummary: '--prefix test-round --only app-shell --skip-gates',
        concurrency: { web: 2, ledger: 1, electron: 1 },
      }
      const report = evaluateRoundParity(input)
      assert.equal(report.ok, true, report.failures.join('\n'))
      assert.equal(report.fullRound, false)
      assert.equal(report.verdict, 'PARTIAL')
      assert.match(report.markdown, /PARTIAL VERIFICATION RUN — NOT A FULL ROUND/)
      assert.match(report.markdown, /81 unselected run\(s\) out of scope \(not missing\)/)
    })

    withPassingInput(mapped, (failedPartial) => {
      failedPartial.plannedRuns = failedPartial.plannedRuns.filter((item) => item.recipe === 'app-shell')
      failedPartial.ledger = failedPartial.ledger.filter((entry) => entry.recipe === 'app-shell')
      assert.ok(failedPartial.ledger[0] !== undefined)
      failedPartial.ledger[0].result = 'Failed'
      failedPartial.ledger[0].reason = 'selected recipe failed'
      failedPartial.skipGateChecks = true
      failedPartial.outOfScopeRunCount = 81
      failedPartial.execution = {
        fullRound: false,
        partialReasons: ['--only app-shell', '--skip-gates'],
        flagsSummary: '--prefix test-round --only app-shell --skip-gates',
        concurrency: { web: 2, ledger: 1, electron: 1 },
      }
      const failedReport = evaluateRoundParity(failedPartial)
      assert.equal(failedReport.ok, false)
      assert.equal(failedReport.fullRound, false)
      assert.equal(failedReport.verdict, 'FAIL')
      assert.match(failedReport.markdown, /# FAILED PARTIAL VERIFICATION RUN — NOT A FULL ROUND/)
    })
  })

  it('defaults expectedSkippedUnitTests to 20 and expectedLiveTests to 19, failing on any other count', () => {
    const mapped = loadMappedRecipeIds()
    withPassingInput(mapped, (input) => {
      const okReport = evaluateRoundParity(input)
      assert.equal(okReport.ok, true)
      assert.equal(okReport.verdict, 'PASS')

      const unit1 = input.unitPasses[0]
      assert.ok(unit1 !== undefined)
      for (const stale of [13, 19, 21]) {
        unit1.skipped = stale
        const staleSkipReport = evaluateRoundParity(input)
        assert.equal(staleSkipReport.ok, false, `skipped=${stale}`)
        assert.equal(
          staleSkipReport.failures.some((line) => line.includes('Unit suite unit1') && line.includes('20 skipped')),
          true,
        )
      }
      unit1.skipped = 20

      const live = input.live
      assert.ok(live !== null)
      for (const stale of [12, 18, 20]) {
        live.passed = stale
        assert.equal(evaluateRoundParity(input).ok, false, `live passed=${stale}`)
      }
      live.passed = 19
      assert.equal(evaluateRoundParity(input).ok, true)
    })
  })

  it('routes hardware-test-page-trezor to the trezor lane, excludes driver=agent rows from scripted dispatch, and enforces port 21335 decoy', () => {
    const mapped = loadMappedRecipeIds()
    assert.equal(mapped.includes('hardware-test-page-trezor'), true)
    assert.equal(mapped.includes('trezor-manual-prompt'), false)
    assert.equal(mapped.includes('trezor-auto-approve-parity'), false)
    assert.equal(laneForRecipe('hardware-test-page-trezor'), 'trezor')
    withPassingInput(mapped, (input) => {
      input.leftovers.decoyPort21335Bound = true
      input.leftovers.decoyPort21335Connections = 0
      assert.equal(evaluateRoundParity(input).ok, true)

      input.leftovers.decoyPort21335Connections = 1
      const leaked = evaluateRoundParity(input)
      assert.equal(leaked.ok, false)
      assert.equal(
        leaked.failures.some((line) => line.includes('Port 21335 decoy received 1 connection')),
        true,
      )

      input.leftovers.decoyPort21335Bound = false
      input.leftovers.decoyPort21335Connections = undefined
      input.leftovers.decoyPort21335Note = 'port 21335 unavailable (EADDRINUSE): quit Trezor Suite Desktop and rerun'
      const unbound = evaluateRoundParity(input)
      assert.equal(unbound.ok, false)
      assert.equal(
        unbound.failures.some((line) => line.includes('port 21335 decoy was not bound')),
        true,
      )
    })
  })
})
