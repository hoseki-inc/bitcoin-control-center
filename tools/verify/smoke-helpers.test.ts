import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { launchSpecForMappedRecipe } from './round-drivers/registry'
import {
  type StepResult,
  computeSmokeVerdict,
  evaluateCleanShutdown,
  findMainProcessErrors,
  hasLogLine,
  isCleanShutdownStepDetail,
  isWithinPortfolioUsdTolerance,
  matchesAnyPortfolioUsdQuote,
  observeTor,
  parseLsofOpenFiles,
  parseScopedUsdAmount,
  parseVerifyDownloadEvent,
  reloadAfterInitialLoad,
  smokeRunProblem,
  snapshotDir,
  verifyCleanShutdownLog,
  verifyFolderUntouched,
  waitForCondition,
} from './smoke-helpers'
import { consensusDates, dormantState, torInput, weeklyConsensus } from './tor-fixture'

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

describe('Weekly Tor consensus', () => {
  const now = () => Date.parse('2026-01-03T04:00:00Z')
  const body =
    'network-status-version 3 microdesc\nvalid-after 2026-01-01 02:00:00\nvalid-until 2026-01-01 05:00:00\ndirectory-signature test'
  it('tries older hours on 404 and records age from valid-until', async () => {
    const hours: string[] = []
    const result = await weeklyConsensus(async (url) => {
      hours.push(url.split('/').pop() ?? '')
      return hours.length < 3 ? new Response(null, { status: 404 }) : new Response(body)
    }, now)
    assert.deepEqual(
      hours,
      ['04', '03', '02'].map((h) => `2026-01-01-${h}-00-00-consensus-microdesc`),
    )
    assert.equal(result.expiredForMs, 47 * 3600000)
    assert.equal(result.text, body)
  })
  it('rejects the 24 hour boundary and fresher expired documents after fallback', async () => {
    for (const end of ['04', '05']) {
      let calls = 0
      await assert.rejects(
        weeklyConsensus(async () => {
          calls += 1
          return calls === 1
            ? new Response(null, { status: 404 })
            : new Response(body.replace('01-01 05', `01-02 ${end}`))
        }, now),
        /more than 24 hours/,
      )
      assert.equal(calls, 2)
    }
  })
  it('reports missing hours as incomplete and stops on other HTTP errors', async () => {
    for (const status of [404, 503]) {
      let calls = 0
      await assert.rejects(
        weeklyConsensus(async () => {
          calls += 1
          return new Response(null, { status })
        }, now),
        /Weekly check incomplete/,
      )
      assert.equal(calls, status === 404 ? 3 : 1)
    }
  })
})

describe('Tor preconditions', () => {
  it('uses the validity window, including the exact expiry boundary', () => {
    const text = 'valid-after 2026-01-01 00:00:00\nvalid-until 2026-01-01 03:00:00\n'
    const end = Date.parse('2026-01-01T03:00:00Z')
    consensusDates(text, 'current', end - 1)
    consensusDates(text, 'expired', end)
    assert.throws(() => consensusDates(text, 'current', end))
    assert.throws(() => consensusDates(text, 'expired', end - 1))
    assert.throws(() => consensusDates(text, 'current', 0))
    assert.throws(() => consensusDates(text.replace('03:', '00:'), 'expired', end))
    assert.throws(() => consensusDates('', 'expired', end))
  })
  it('keeps expired input separate from dormant/current validation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-history-'))
    try {
      const state = join(dir, 'state')
      const original = 'TorVersion Tor test\nLastWritten test\n'
      writeFileSync(state, dormantState(original, 0), { mode: 0o600 })
      writeFileSync(
        join(dir, 'cached-microdesc-consensus'),
        'valid-after 2020-01-01 00:00:00\nvalid-until 2020-01-01 03:00:00\n',
      )
      const history = { dormant: 0, cache: 'expired' } as const
      assert.deepEqual(torInput(dir, history), { mode: 'seeded', ...history })
      assert.throws(() => torInput(dir))
      writeFileSync(state, dormantState(original, 1))
      assert.throws(() => torInput(dir), /Expected current consensus/)
      assert.throws(() => torInput(dir, history))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('pairs independent seeded app launches with different Tor histories', () => {
    const spec = launchSpecForMappedRecipe('settings-tor-dormant')
    assert.ok(spec.seed && spec.electron)
    assert.deepEqual(spec.flags, ['--electron', '--tor-dormant'])
    assert.deepEqual(launchSpecForMappedRecipe('settings-electrum-tor').flags, ['--electron'])
  })
  it('preserves generated fields, rejects duplicate, malformed or bare records', () => {
    const state = 'TorVersion Tor test\nLastWritten test\n'
    const saved = state + 'Dormant 0\nOther field\n'
    assert.equal(dormantState(saved, 1), state + 'Dormant 1\nOther field\n')
    assert.equal(dormantState(dormantState(state, 1), 1), state + '\nDormant 1\n')
    for (const bad of ['Dormant 1\n', saved + 'Dormant 1\n', state + 'Dormant bogus']) {
      assert.throws(() => dormantState(bad, 1))
    }
  })
})

describe('observeTor', () => {
  const input = { mode: 'seeded', dormant: 1, cache: 'current' } as const
  const base = {
    input,
    torMode: 'online' as const,
    control: async () => assert.fail('unexpected control'),
    save: () => {},
  }
  for (const ready of [true, false]) {
    it(`retains a failed first result when fresh control ready=${String(ready)}`, async () => {
      const evidence: string[] = []
      const res = await observeTor({
        ...base,
        pollStatus: async () => ({
          state: 'failed',
          attempt: 1,
          socksReady: true,
          message: 'sensitive',
          diagnostics: { exitCode: 0, signal: null, events: ['sensitive'] },
        }),
        control: async () => {
          assert.match(evidence[0] ?? '', /failed/)
          return {
            ready,
            socksReady: true,
            progress: ready ? 100 : 0,
            termination: 'probe deadline',
            timeline: [0],
            signal: null,
            exitCode: 0,
          }
        },
        save: (facts) => {
          evidence.push(facts)
        },
      })
      assert.equal(res.status.state, 'failed')
      assert.ok(res.controlled)
      assert.match(res.diagnosticSummary, ready ? /first attempt failed/ : /unresolved/)
      assert.match(res.diagnosticSummary, /"dormant":1/)
      assert.doesNotMatch(evidence.join(''), /sensitive/)
    })
  }
  it('allows a full manager deadline, bounds milestones and leaves a stuck harness unresolved', async () => {
    let ms = 0
    const res = await observeTor({
      ...base,
      now: () => ms,
      sleep: async (delta) => {
        ms += delta
      },
      pollStatus: async () => ({ state: 'starting', attempt: 1, progress: (ms / 500) % 100, socksReady: true }),
    })
    assert.ok(ms > 120000)
    assert.match(res.diagnosticSummary, /unresolved/)
    assert.ok(res.diagnosticSummary.length < 1000)
  })
  it('rejects a later ready attempt', async () => {
    await assert.rejects(
      observeTor({ ...base, pollStatus: async () => ({ state: 'ready', attempt: 2, socksReady: true }) }),
      /attempt one/,
    )
  })
})
