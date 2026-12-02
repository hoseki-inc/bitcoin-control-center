import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import {
  type StepResult,
  computeSmokeVerdict,
  evaluateCleanShutdown,
  findMainProcessErrors,
  hasLogLine,
  isCleanShutdownStepDetail,
  isWithinPortfolioUsdTolerance,
  matchesAnyPortfolioUsdQuote,
  parseLsofOpenFiles,
  parseScopedUsdAmount,
  parseVerifyDownloadEvent,
  reloadAfterInitialLoad,
  runTorBootstrapWithRetry,
  smokeRunProblem,
  snapshotDir,
  summarizeTorDataDir,
  verifyCleanShutdownLog,
  verifyFolderUntouched,
  waitForCondition,
} from './smoke-helpers'

function makeAllEightPassingSteps(): StepResult[] {
  return [
    { name: 'launch', status: 'pass', detail: 'ok', durationMs: 10 },
    { name: '1. Launch, preload bridge & PIN setup', status: 'pass', detail: 'ok', durationMs: 10 },
    { name: '2. Home & seeded balances', status: 'pass', detail: 'ok', durationMs: 10 },
    { name: '3. Lock, wrong PIN, hide-on-close & second-instance', status: 'pass', detail: 'ok', durationMs: 10 },
    {
      name: '4. Settings (desktop, Electrum CRUD, Statement source, WAL)',
      status: 'pass',
      detail: 'ok',
      durationMs: 10,
    },
    { name: '5. Bundled Tor startup', status: 'pass', detail: 'ok', durationMs: 10 },
    { name: '6. Statement PDF preview & desktop download', status: 'pass', detail: 'ok', durationMs: 10 },
    { name: '7. Runtime hygiene & doctor', status: 'pass', detail: 'ok', durationMs: 10 },
    { name: '8. Clean shutdown & isolation', status: 'pass', detail: 'ok', durationMs: 10 },
  ]
}

describe('smokeRunProblem', () => {
  it('accepts a fresh run id and refuses an existing run or evidence directory', () => {
    assert.equal(smokeRunProblem({ runId: 'fresh-1', runDirExists: false, evidenceDirExists: false }), null)
    const existingRun = smokeRunProblem({ runId: 'existing-1', runDirExists: true, evidenceDirExists: false })
    assert.ok(existingRun?.includes('existing-1') === true)
    const existingEvidence = smokeRunProblem({ runId: 'existing-2', runDirExists: false, evidenceDirExists: true })
    assert.ok(existingEvidence?.includes('existing-2') === true)
  })
})

describe('snapshotDir and verifyFolderUntouched', () => {
  it('detects nested file modifications under data/ and tolerates stale symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-snap-'))
    try {
      const dataDir = join(root, 'data')
      mkdirSync(dataDir, { recursive: true })
      const dbPath = join(dataDir, 'sentinel.db')
      writeFileSync(dbPath, 'before')
      symlinkSync('host-999999', join(root, 'SingletonLock'))

      const before = snapshotDir(root)
      assert.equal(before.exists, true)
      assert.equal(before.liveLockTarget, null)
      assert.equal(verifyFolderUntouched(before, snapshotDir(root)), null)

      writeFileSync(dbPath, 'after-mutated-database-bytes')
      const future = new Date(Date.now() + 5_000)
      utimesSync(dbPath, future, future)

      const diff = verifyFolderUntouched(before, snapshotDir(root))
      assert.ok(diff?.includes('data/sentinel.db') === true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('throws on directory inspection errors instead of swallowing them', () => {
    if (process.getuid?.() === 0) {
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'verify-snap-err-'))
    const blocked = join(root, 'blocked')
    mkdirSync(blocked)
    chmodSync(blocked, 0o000)
    try {
      assert.throws(() => snapshotDir(root))
    } finally {
      chmodSync(blocked, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('parseLsofOpenFiles', () => {
  it('parses hits on exit 0 and exit 1 with empty stderr, and throws on lsof errors or timeouts', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-lsof-'))
    try {
      const appSupportDesktop = join(root, 'Library', 'Application Support', 'desktop')
      const leakedFile = join(root, 'Library', 'Application Support', 'Desktop', 'data', 'sentinel.db')

      assert.deepEqual(
        parseLsofOpenFiles(
          { code: 0, signal: null, stdout: `p123\nn${leakedFile}\n`, stderr: '', timedOut: false },
          [appSupportDesktop],
          'darwin',
        ),
        [leakedFile],
      )

      assert.deepEqual(
        parseLsofOpenFiles(
          { code: 1, signal: null, stdout: '', stderr: '', timedOut: false },
          [appSupportDesktop],
          'darwin',
        ),
        [],
      )

      assert.deepEqual(
        parseLsofOpenFiles(
          { code: 1, signal: null, stdout: `p123\nn${leakedFile}\n`, stderr: '', timedOut: false },
          [appSupportDesktop],
          'darwin',
        ),
        [leakedFile],
      )

      assert.throws(
        () =>
          parseLsofOpenFiles(
            { code: 1, signal: null, stdout: '', stderr: 'lsof: illegal process ID: bad\n', timedOut: false },
            [appSupportDesktop],
            'darwin',
          ),
        /lsof failed/,
      )

      assert.throws(
        () =>
          parseLsofOpenFiles(
            { code: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: true },
            [appSupportDesktop],
            'darwin',
          ),
        /lsof timed out/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('computeSmokeVerdict', () => {
  it('passes only when all 8 checks pass, no orchestration error occurred, and required cleanup succeeded', () => {
    assert.deepEqual(
      computeSmokeVerdict({
        steps: makeAllEightPassingSteps(),
        orchestrationError: null,
        cleanupRequired: true,
        cleanedUp: true,
      }),
      { status: 'pass', reasons: [] },
    )

    assert.deepEqual(
      computeSmokeVerdict({
        steps: makeAllEightPassingSteps(),
        orchestrationError: null,
        cleanupRequired: false,
        cleanedUp: false,
      }),
      { status: 'pass', reasons: [] },
    )
  })

  it('returns offline-unverified when check 5 is offline-unverified and everything else passes', () => {
    const steps = makeAllEightPassingSteps()
    for (const step of steps) {
      if (step.name.startsWith('5. ')) {
        step.status = 'offline-unverified'
      }
    }
    assert.deepEqual(
      computeSmokeVerdict({
        steps,
        orchestrationError: null,
        cleanupRequired: true,
        cleanedUp: true,
      }),
      { status: 'offline-unverified', reasons: [] },
    )
  })

  it('fails on missing checks, orchestration errors, or failed cleanup', () => {
    const missingChecks = computeSmokeVerdict({
      steps: [{ name: 'launch', status: 'pass', detail: 'ok', durationMs: 10 }],
      orchestrationError: null,
      cleanupRequired: true,
      cleanedUp: true,
    })
    assert.equal(missingChecks.status, 'fail')
    assert.ok(missingChecks.reasons.includes('missing required check 1'))
    assert.ok(missingChecks.reasons.includes('missing required check 8'))

    const orchestrationFailure = computeSmokeVerdict({
      steps: makeAllEightPassingSteps(),
      orchestrationError: 'connectOverCDP failed',
      cleanupRequired: true,
      cleanedUp: true,
    })
    assert.equal(orchestrationFailure.status, 'fail')
    assert.ok(orchestrationFailure.reasons.some((reason) => reason.includes('connectOverCDP failed')))

    const cleanupFailure = computeSmokeVerdict({
      steps: makeAllEightPassingSteps(),
      orchestrationError: null,
      cleanupRequired: true,
      cleanedUp: false,
    })
    assert.equal(cleanupFailure.status, 'fail')
    assert.ok(cleanupFailure.reasons.includes('cleanup did not succeed'))
  })
})

describe('electron.log parsers for main-process errors, clean shutdown, and downloads', () => {
  it('detects verify-mode main-process error lines', () => {
    const log = [
      'normal startup line',
      'Desktop verify uncaughtException: Error: boom',
      'Desktop verify unhandledRejection: nope',
      'Desktop verify startup failed: bad port',
    ].join('\n')
    assert.equal(findMainProcessErrors(log).length, 3)
    assert.deepEqual(findMainProcessErrors('verify-shutdown:clean\n'), [])
  })

  it('requires verify-shutdown:clean and rejects failed or forced shutdown logs', () => {
    assert.equal(verifyCleanShutdownLog('started\nverify-shutdown:clean\n'), null)
    assert.ok(verifyCleanShutdownLog('started\n') !== null)
    assert.ok(verifyCleanShutdownLog('Desktop verify shutdown failed\nverify-shutdown:clean\n') !== null)
    assert.ok(verifyCleanShutdownLog('Desktop verify shutdown forced\n') !== null)
  })

  it('passes step 8 shutdown evaluation on confirmed verify-shutdown:clean even when the process has not exited, and fails on missing/bad logs or pre-gone leader', () => {
    const cleanExited = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: true, survivors: [] },
      electronLog: 'started\nverify-shutdown:clean\n',
      electronLogPath: '/tmp/electron.log',
    })
    assert.equal(cleanExited.ok, true)
    assert.match(cleanExited.detail, /verify-shutdown:clean/)
    assert.match(cleanExited.detail, /0 survivors/)

    const cleanLeftover = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: false, survivors: [60704] },
      electronLog: 'started\nverify-shutdown:clean\n',
      electronLogPath: '/tmp/electron.log',
    })
    assert.equal(cleanLeftover.ok, true)
    assert.match(cleanLeftover.detail, /verify-shutdown:clean/)
    assert.match(cleanLeftover.detail, /had not exited within 12s/)
    assert.match(cleanLeftover.detail, /survivors=60704/)
    assert.doesNotMatch(cleanLeftover.detail, /0 survivors/)

    const missingConfirm = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: false, survivors: [60704] },
      electronLog: 'started\n',
      electronLogPath: '/tmp/electron.log',
    })
    assert.equal(missingConfirm.ok, false)
    assert.match(missingConfirm.detail, /missing affirmative verify-shutdown:clean/)

    const failedLog = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: false, survivors: [60704] },
      electronLog: 'Desktop verify shutdown failed\nverify-shutdown:clean\n',
      electronLogPath: '/tmp/electron.log',
    })
    assert.equal(failedLog.ok, false)
    assert.match(failedLog.detail, /Desktop verify shutdown failed/)

    const forcedLog = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: true, survivors: [] },
      electronLog: 'Desktop verify shutdown forced\n',
      electronLogPath: '/tmp/electron.log',
    })
    assert.equal(forcedLog.ok, false)
    assert.match(forcedLog.detail, /Desktop verify shutdown forced/)

    const alreadyGone = evaluateCleanShutdown({
      quit: { wasRunning: false, exited: false, survivors: [] },
      electronLog: 'verify-shutdown:clean\n',
      electronLogPath: '/tmp/electron.log',
    })
    assert.equal(alreadyGone.ok, false)
    assert.match(alreadyGone.detail, /already gone/)

    const missingLog = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: false, survivors: [60704] },
      electronLog: null,
      electronLogPath: '/tmp/electron.log',
    })
    assert.equal(missingLog.ok, false)
    assert.match(missingLog.detail, /Expected Electron log/)

    const cleanOwnCdp = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: false, survivors: [45282] },
      electronLog: 'started\nverify-shutdown:clean\n',
      electronLogPath: '/tmp/electron.log',
      sentinelListeners: [],
      cdpListeners: [45282],
      ownedCdpPids: new Set([45282]),
    })
    assert.equal(cleanOwnCdp.ok, true)
    assert.match(cleanOwnCdp.detail, /verify-shutdown:clean/)
    assert.match(cleanOwnCdp.detail, /lingering Electron CDP listener pids=45282/)
    assert.match(cleanOwnCdp.detail, /sentinel port closed/)
    assert.doesNotMatch(cleanOwnCdp.detail, /0 survivors/)
    assert.equal(isCleanShutdownStepDetail(cleanOwnCdp.detail), true)
    assert.equal(isCleanShutdownStepDetail(cleanLeftover.detail), true)
    assert.equal(isCleanShutdownStepDetail(cleanExited.detail), true)
    assert.equal(isCleanShutdownStepDetail('0 survivors, 0 open ports'), true)
    assert.equal(isCleanShutdownStepDetail('5. Bundled Tor startup failed'), false)

    const foreignCdp = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: false, survivors: [45282] },
      electronLog: 'started\nverify-shutdown:clean\n',
      electronLogPath: '/tmp/electron.log',
      sentinelListeners: [],
      cdpListeners: [45282, 99999],
      ownedCdpPids: new Set([45282]),
    })
    assert.equal(foreignCdp.ok, false)
    assert.match(foreignCdp.detail, /foreignCdp=\[99999\]/)

    const sentinelStillOpen = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: false, survivors: [45282] },
      electronLog: 'started\nverify-shutdown:clean\n',
      electronLogPath: '/tmp/electron.log',
      sentinelListeners: [45282],
      cdpListeners: [45282],
      ownedCdpPids: new Set([45282]),
    })
    assert.equal(sentinelStillOpen.ok, false)
    assert.match(sentinelStillOpen.detail, /sentinel=\[45282\]/)

    const noCleanLogWithOwnCdp = evaluateCleanShutdown({
      quit: { wasRunning: true, exited: false, survivors: [45282] },
      electronLog: 'started\n',
      electronLogPath: '/tmp/electron.log',
      sentinelListeners: [],
      cdpListeners: [45282],
      ownedCdpPids: new Set([45282]),
    })
    assert.equal(noCleanLogWithOwnCdp.ok, false)
    assert.match(noCleanLogWithOwnCdp.detail, /missing affirmative verify-shutdown:clean/)
  })

  it('matches exact log lines and parses verify-download events', () => {
    assert.equal(hasLogLine('foo\nverify-shutdown:clean\nbar', 'verify-shutdown:clean'), true)
    assert.equal(hasLogLine('foo\nverify-shutdown:clean-extra\n', 'verify-shutdown:clean'), false)
    assert.deepEqual(parseVerifyDownloadEvent('log\nverify-download:completed:statement-2026.pdf\n'), {
      state: 'completed',
      fileName: 'statement-2026.pdf',
    })
    assert.equal(parseVerifyDownloadEvent('no download yet\n'), null)
  })
})

describe('portfolio USD parsing and tolerance', () => {
  it('parses scoped USD strings and enforces 1 cent per account tolerance', () => {
    assert.equal(parseScopedUsdAmount('$1,800.00'), 1800)
    assert.equal(parseScopedUsdAmount('  $12,345.67  '), 12345.67)
    assert.equal(parseScopedUsdAmount('—'), null)
    assert.equal(parseScopedUsdAmount('$0.00'), null)
    assert.equal(isWithinPortfolioUsdTolerance(1799.99, 1799.99, 3), true)
    assert.equal(isWithinPortfolioUsdTolerance(1800.02, 1799.99, 3), true)
    assert.equal(isWithinPortfolioUsdTolerance(1800.04, 1799.99, 3), false)
  })

  it('accepts a rendered portfolio total matching either of two quotes $1 apart across midnight UTC', () => {
    const btc = 1.79999
    const quoteBefore = btc * 100_000
    const quoteAfter = btc * 100_001
    const renderedFromFirstQuote = Math.round(quoteBefore * 100) / 100
    assert.equal(isWithinPortfolioUsdTolerance(renderedFromFirstQuote, quoteAfter, 3), false)
    assert.equal(matchesAnyPortfolioUsdQuote(renderedFromFirstQuote, [quoteBefore, quoteAfter], 3), true)
    assert.equal(matchesAnyPortfolioUsdQuote(Math.round(quoteAfter * 100) / 100, [quoteBefore, quoteAfter], 3), true)
    assert.equal(matchesAnyPortfolioUsdQuote(renderedFromFirstQuote + 5, [quoteBefore, quoteAfter], 3), false)
  })
})

describe('waitForCondition', () => {
  it('resolves once predicate turns true and throws on timeout for an always-false predicate', async () => {
    let attempts = 0
    await waitForCondition(
      'eventual truth',
      () => {
        attempts += 1
        return attempts >= 2
      },
      500,
      10,
    )
    assert.equal(attempts, 2)

    await assert.rejects(async () => {
      await waitForCondition('impossible state', () => false, 40, 10)
    }, /Timed out after 40ms waiting for impossible state/)
  })
})

describe('reloadAfterInitialLoad', () => {
  it('waits for initial load state to settle before issuing page.reload', async () => {
    const events: string[] = []
    let releaseInitialLoad: () => void = () => {}
    const initialLoadReady = new Promise<void>((done) => {
      releaseInitialLoad = done
    })

    const pending = reloadAfterInitialLoad(
      {
        waitForLoadState: async (state, options) => {
          events.push(`wait:${String(state)}:${String(options?.timeout)}`)
          await initialLoadReady
          events.push('wait:done')
        },
        reload: async (options) => {
          events.push(`reload:${String(options?.waitUntil)}:${String(options?.timeout)}`)
          return null
        },
      },
      12_345,
    )

    await Promise.resolve()
    assert.deepEqual(events, ['wait:load:12345'])

    releaseInitialLoad()
    await pending
    assert.deepEqual(events, ['wait:load:12345', 'wait:done', 'reload:domcontentloaded:12345'])
  })

  it('does not call reload when waiting for the initial load state fails', async () => {
    let reloadCalled = false
    await assert.rejects(async () => {
      await reloadAfterInitialLoad(
        {
          waitForLoadState: async () => {
            throw new Error('initial load timed out')
          },
          reload: async () => {
            reloadCalled = true
            return null
          },
        },
        5_000,
      )
    }, /initial load timed out/)
    assert.equal(reloadCalled, false)
  })
})

describe('runTorBootstrapWithRetry', () => {
  it('waits for failed state to settle, clears tor-data, confirms restart, and records both attempts on recovery', async () => {
    let clock = 0
    let clears = 0
    let triggers = 0
    const events: string[] = []
    const polls: Array<{
      state: 'stopped' | 'starting' | 'ready' | 'failed' | 'unavailable'
      progress?: number
      socksReady?: boolean
      message?: string
    }> = [
      { state: 'starting', progress: 0, socksReady: false },
      { state: 'starting', progress: 10, socksReady: true },
      { state: 'starting', progress: 25, socksReady: true },
      { state: 'failed', socksReady: true, message: 'Tor could not connect within two minutes.' },
      // Settle check after 1 s
      { state: 'failed', socksReady: true, message: 'Tor could not connect within two minutes.' },
      // Post-first-mutate check still shows stale failed -> re-mutate once
      { state: 'failed', socksReady: true, message: 'Tor could not connect within two minutes.' },
      // Post-second-mutate confirms starting with low progress
      { state: 'starting', progress: 0, socksReady: false },
      // Attempt 2 polls
      { state: 'starting', progress: 50, socksReady: true },
      { state: 'ready', progress: 100, socksReady: true },
    ]

    const res = await runTorBootstrapWithRetry({
      torMode: 'online',
      pollStatus: async () => polls.shift() ?? { state: 'failed', socksReady: true },
      clearTorDataDir: () => {
        clears += 1
        events.push(`clear@${clock}`)
      },
      triggerStartTor: async () => {
        triggers += 1
        events.push(`trigger#${triggers}@${clock}`)
      },
      inspectTorDataDir: () => ({ exists: true, summary: 'state(512B), cached-certs(1200B)' }),
      initialTimeoutMs: 125_000,
      retryTimeoutMs: 60_000,
      pollIntervalMs: 1_000,
      settleWaitMs: 1_000,
      confirmRestartTimeoutMs: 10_000,
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    })

    assert.equal(clears, 1)
    assert.equal(triggers, 2)
    assert.deepEqual(events, ['clear@4000', 'trigger#1@4000', 'trigger#2@5000'])
    assert.equal(res.retried, true)
    assert.equal(res.finalSnapshot.state, 'ready')
    assert.equal(res.attempts.length, 2)
    assert.equal(res.attempts[0]?.lastProgress, 25)
    assert.equal(res.attempts[1]?.lastProgress, 100)
    assert.ok(res.diagnosticSummary.includes('attempt 1'))
    assert.ok(res.diagnosticSummary.includes('lastProgress=25%'))
    assert.ok(res.diagnosticSummary.includes('attempt 2'))
    assert.ok(res.diagnosticSummary.includes('state=ready'))
  })

  it('waits for product failed state first when attempt 1 ends on smoke timeout while still starting', async () => {
    let clock = 0
    let clears = 0
    let triggers = 0
    const polls: Array<{
      state: 'stopped' | 'starting' | 'ready' | 'failed' | 'unavailable'
      progress?: number
      socksReady?: boolean
      message?: string
    }> = [
      // Attempt 1 hits smoke timeout at 2_000ms while still starting
      { state: 'starting', progress: 20, socksReady: true },
      { state: 'starting', progress: 20, socksReady: true },
      { state: 'starting', progress: 20, socksReady: true },
      // waitForFailed sees starting once, then failed
      { state: 'starting', progress: 20, socksReady: true },
      { state: 'failed', socksReady: true, message: 'Tor could not connect within two minutes.' },
      // settle check after 1s
      { state: 'failed', socksReady: true },
      // post-mutate confirms starting
      { state: 'starting', progress: 5, socksReady: false },
      // Attempt 2 succeeds
      { state: 'ready', progress: 100, socksReady: true },
    ]

    const res = await runTorBootstrapWithRetry({
      torMode: 'online',
      pollStatus: async () => polls.shift() ?? { state: 'failed', socksReady: true },
      clearTorDataDir: () => {
        clears += 1
      },
      triggerStartTor: async () => {
        triggers += 1
      },
      inspectTorDataDir: () => ({ exists: true, summary: 'state(512B)' }),
      initialTimeoutMs: 2_000,
      retryTimeoutMs: 10_000,
      pollIntervalMs: 1_000,
      settleWaitMs: 1_000,
      waitForFailedTimeoutMs: 5_000,
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    })

    assert.equal(clears, 1)
    assert.equal(triggers, 1)
    assert.equal(res.retried, true)
    assert.equal(res.finalSnapshot.state, 'ready')
    assert.equal(res.attempts[0]?.lastState, 'starting')
  })

  it('skips retry without clearing tor-data if product stays stuck in starting past waitForFailedTimeoutMs', async () => {
    let clock = 0
    let clears = 0
    let triggers = 0
    const res = await runTorBootstrapWithRetry({
      torMode: 'online',
      pollStatus: async () => ({ state: 'starting', progress: 20, socksReady: true }),
      clearTorDataDir: () => {
        clears += 1
      },
      triggerStartTor: async () => {
        triggers += 1
      },
      inspectTorDataDir: () => ({ exists: true, summary: 'state(512B)' }),
      initialTimeoutMs: 2_000,
      waitForFailedTimeoutMs: 3_000,
      pollIntervalMs: 1_000,
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    })

    assert.equal(clears, 0)
    assert.equal(triggers, 0)
    assert.equal(res.retried, false)
    assert.equal(res.finalSnapshot.state, 'starting')
    assert.ok(res.diagnosticSummary.includes('retrySkipped=still-starting-after-3000ms'))
  })

  it('caps retries at one and reports full bootstrap timeline and tor-data summary when both attempts fail', async () => {
    let clock = 0
    let clears = 0
    let triggers = 0
    const res = await runTorBootstrapWithRetry({
      torMode: 'online',
      pollStatus: async () => ({
        state: 'failed',
        socksReady: true,
        progress: clears === 0 ? 15 : 40,
        message: 'Tor could not connect within two minutes.',
      }),
      clearTorDataDir: () => {
        clears += 1
      },
      triggerStartTor: async () => {
        triggers += 1
      },
      inspectTorDataDir: () => ({ exists: true, summary: 'state(512B)' }),
      pollIntervalMs: 1_000,
      settleWaitMs: 1_000,
      confirmRestartTimeoutMs: 2_000,
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    })

    assert.equal(clears, 1)
    assert.equal(triggers, 2)
    assert.equal(res.retried, true)
    assert.equal(res.finalSnapshot.state, 'failed')
    assert.equal(res.attempts.length, 2)
    assert.ok(res.diagnosticSummary.includes('lastProgress=15%'))
    assert.ok(res.diagnosticSummary.includes('lastProgress=40%'))
    assert.ok(res.diagnosticSummary.includes('torData=[state(512B)]'))
  })

  it('does not retry when Tor fails before binding SOCKS, and summarizes tor-data directory files safely', async () => {
    let clears = 0
    let triggers = 0
    const res = await runTorBootstrapWithRetry({
      torMode: 'online',
      pollStatus: async () => ({
        state: 'failed',
        socksReady: false,
        message: 'Bundled Tor is missing.',
      }),
      clearTorDataDir: () => {
        clears += 1
      },
      triggerStartTor: async () => {
        triggers += 1
      },
      inspectTorDataDir: () => ({ exists: false, summary: 'absent' }),
    })

    assert.equal(clears, 0)
    assert.equal(triggers, 0)
    assert.equal(res.retried, false)
    assert.equal(res.attempts.length, 1)
    assert.ok(res.diagnosticSummary.includes('socksReady=no'))

    const root = mkdtempSync(join(tmpdir(), 'verify-tor-data-'))
    try {
      assert.deepEqual(summarizeTorDataDir(join(root, 'missing')), { exists: false, summary: 'absent' })
      const torDir = join(root, 'tor-data')
      mkdirSync(torDir)
      assert.deepEqual(summarizeTorDataDir(torDir), { exists: true, summary: 'empty' })
      writeFileSync(join(torDir, 'state'), 'abc')
      assert.deepEqual(summarizeTorDataDir(torDir), { exists: true, summary: 'state(3B)' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
