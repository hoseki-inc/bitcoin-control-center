import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import ts from 'typescript'
import { describe, it } from 'vitest'
import { z } from 'zod'
import { trezorRuntimeImageTag } from './emulators/trezor-image'
import {
  BUNDLED_HELPER_COMMANDS,
  HELPER_ESM_BANNER,
  ensureHelperBundles,
  findUnexpectedBundleImportMeta,
  helperBundleDirForStamp,
  pruneStaleHelperBundles,
} from './helper-bundle'
import { tryAcquireLock } from './lock'
import { ChildEnv, runAsync, runCommand, spawnDetached, verifyHelperEnv } from './process'
import {
  HELPER_BIN,
  HELPER_STEP_BOUNDS_MS,
  formatPhaseBudgetLine,
  helperStepBoundMs,
  portfolioAllTimeMonthlyAvg,
  portfolioOneYearChangeRegex,
  runBoundedTeardown,
  runDuringArmedWaits,
  runHelperChecked,
  statementDefaultOpeningDate,
} from './round-drivers/context'
import {
  assertActivePinLockoutCountdown,
  assertPersistedPinLockoutWindow,
  parsePinLockoutCountdownSeconds,
} from './round-drivers/recipes-auth-fault'
import {
  DESKTOP_PIN_ENTRY_TIMEOUT_MS,
  DESKTOP_WINDOW_FINAL_CONFIRM_ALLOWANCE_MS,
  DESKTOP_WINDOW_FINAL_PROBE_TIMEOUT_MS,
  DESKTOP_WINDOW_POLL_TIMEOUT_MS,
  DESKTOP_WINDOW_PROBE_TIMEOUT_MS,
  enterDesktopPin,
  enterFirstSetupPin,
  pollOnScreenWindows,
} from './round-drivers/recipes-desktop'
import { advanceToProveControlStep, formatJourneyPhaseBudget, waitForDeviceState } from './round-drivers/recipes-ledger'
import {
  type GateOutcome,
  MANUAL_CLI_TRANSCRIPT_RECIPES,
  REQUIRED_GATES,
  buildRoundPlan,
  evaluateRoundParity,
  loadMappedRecipeIds,
} from './round-parity'
import {
  ADD_LEDGER_WATCHDOG_MS,
  type AuditProcessInfo,
  PACKAGING_DEP_PREFIXES,
  PACKAGING_LOCK_STAMP_NAME,
  RECIPE_CEILING_MS,
  type RecordedPidStarts,
  RoundUsageError,
  type RunRetryState,
  applySmokeJsonFileToRetryState,
  applySmokeJsonToRetryState,
  auditGlobalLeftovers,
  auditPerRunCleanup,
  awaitLaneAdmission,
  buildTrezorLaunchArgs,
  closeBrowserBounded,
  createLiveStageState,
  createSlotSemaphore,
  createStallProbe,
  dockerEmulatorSlotsFor,
  ensurePackagingDependencies,
  extractTestTimeouts,
  formatDuration,
  globalJourneySlotsFor,
  initializeJourneyLog,
  isLeftoverRoundProcess,
  isOwnedRoundListener,
  laneCaps,
  launchManagedChromium,
  readScopedProdDiff,
  recordPidStart,
  resolveChromiumExecutablePath,
  resolveLaneConcurrency,
  roundLockPaths,
  runElectronLaneWithTrailingSmokes,
  runPhase1aGates,
  runVerificationRound,
  teardownLiveStage,
  usesDockerEmulator,
  watchdogTimeoutFor,
  withWatchdog,
} from './round-runner'
import {
  REPO_ROOT,
  type RecordedProcess,
  boundPort,
  isOurProcess,
  processIdentity,
  processStartTime,
  resolveRepoRoot,
  roundTreeStamp,
  runPaths,
  stopProcess,
  stopRecordedGroups,
  wait,
  waitForPositiveIntFile,
  writeTextAtomic,
} from './run'

interface CapturedProcess {
  value: RecordedProcess | null
}

describe('round-runner helpers', () => {
  it('formats durations consistently in seconds and minutes', () => {
    assert.equal(formatDuration(4500), '4.5s')
    assert.equal(formatDuration(125_400), '2m 5.4s')
  })

  it('computes calendar-exact statement opening date and portfolio expectations across month and year boundaries', () => {
    assert.equal(statementDefaultOpeningDate(new Date('2026-11-28T15:00:00Z')), '2026-08-28')
    assert.equal(statementDefaultOpeningDate(new Date('2026-12-01T15:00:00Z')), '2026-09-01')
    assert.equal(statementDefaultOpeningDate(new Date('2026-05-31T15:00:00Z')), '2026-02-28')
    assert.equal(statementDefaultOpeningDate(new Date('2028-05-31T15:00:00Z')), '2028-02-29')

    assert.equal(portfolioAllTimeMonthlyAvg(new Date('2026-11-28T15:00:00Z')), '+0.14999917')
    assert.equal(portfolioAllTimeMonthlyAvg(new Date('2026-12-01T15:00:00Z')), '+0.13846077')

    assert.equal(portfolioOneYearChangeRegex(new Date('2026-11-28T15:00:00Z')).test('+1.79999000 BTC'), true)
    assert.equal(portfolioOneYearChangeRegex(new Date('2026-12-20T15:00:00Z')).test('+0.79999000 BTC'), true)

    const negRegex = portfolioOneYearChangeRegex(new Date('2027-02-25T15:00:00Z'))
    assert.equal(negRegex.test('\u22120.00001000 BTC'), true)
    assert.equal(negRegex.test('+0.00001000 BTC'), false)

    const zeroRegex = portfolioOneYearChangeRegex(new Date('2027-05-01T15:00:00Z'))
    assert.equal(zeroRegex.test('0.00000000 BTC'), true)
    assert.equal(zeroRegex.test('+0.00000000 BTC'), false)
    assert.equal(zeroRegex.test('\u22120.00000000 BTC'), false)
  })

  it('extracts real per-test timeouts from TypeScript test ASTs instead of hardcoded defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bcc-ast-timeouts-'))
    const testFile = join(dir, 'sample.test.ts')
    writeFileSync(
      testFile,
      [
        "describe('outer', () => {",
        "  it('default timeout test', () => {})",
        "  it('explicit numeric timeout', () => {}, 30_000)",
        "  it('object timeout option', { timeout: 15_000 }, () => {})",
        "  describe.concurrent('nested', { timeout: 20_000 }, () => {",
        "    test('inherits suite timeout', () => {})",
        "    test('overrides with expression', () => {}, 90 * 1000)",
        '  })',
        '})',
      ].join('\n'),
    )
    try {
      const extracted = extractTestTimeouts(testFile)
      assert.equal(extracted.byFullName.get('outer default timeout test'), 5_000)
      assert.equal(extracted.byFullName.get('outer explicit numeric timeout'), 30_000)
      assert.equal(extracted.byFullName.get('outer object timeout option'), 15_000)
      assert.equal(extracted.byFullName.get('outer nested inherits suite timeout'), 20_000)
      assert.equal(extracted.byFullName.get('outer nested overrides with expression'), 90_000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects mid-round edits under .agents/ and untracked production files', () => {
    const repo = mkdtempSync(join(tmpdir(), 'bcc-stamp-repo-'))
    const env = ChildEnv.with({
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    })
    try {
      runCommand('git', ['init', '-b', 'main'], { cwd: repo, env, timeoutMs: 30_000 })
      mkdirSync(join(repo, '.agents/skills/verify-control-center/features'), { recursive: true })
      mkdirSync(join(repo, 'apps/control-center'), { recursive: true })
      writeFileSync(join(repo, '.agents/skills/verify-control-center/features/app-shell.md'), 'v1\n')
      writeFileSync(join(repo, 'apps/control-center/index.ts'), 'export const x = 1\n')
      runCommand('git', ['add', '.'], { cwd: repo, env, timeoutMs: 30_000 })
      runCommand('git', ['commit', '-m', 'init'], { cwd: repo, env, timeoutMs: 30_000 })
      runCommand('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repo, env, timeoutMs: 30_000 })

      const before = roundTreeStamp(repo)
      const prodBefore = readScopedProdDiff(repo)
      assert.equal(prodBefore.error, null)
      assert.deepEqual(prodBefore.files, [])

      writeFileSync(join(repo, '.agents/skills/verify-control-center/features/app-shell.md'), 'v2\n')
      const afterAgentsEdit = roundTreeStamp(repo)
      assert.notEqual(afterAgentsEdit.tree, before.tree)

      writeFileSync(join(repo, 'apps/control-center/untracked.ts'), 'export const y = 2\n')
      const prodAfter = readScopedProdDiff(repo)
      assert.equal(prodAfter.error, null)
      assert.deepEqual(prodAfter.files, ['apps/control-center/untracked.ts'])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('excludes tracked and untracked *.test.ts/*.test.tsx/*.spec.ts/*.spec.tsx files from readScopedProdDiff while still catching non-test edits', () => {
    const repo = mkdtempSync(join(tmpdir(), 'bcc-prod-diff-tests-'))
    const env = ChildEnv.with({
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    })
    try {
      runCommand('git', ['init', '-b', 'main'], { cwd: repo, env, timeoutMs: 30_000 })
      runCommand('git', ['config', 'core.excludesfile', '/dev/null'], { cwd: repo, env, timeoutMs: 30_000 })
      mkdirSync(join(repo, 'apps/api-sentinel/src'), { recursive: true })
      mkdirSync(join(repo, 'packages/clients/coinbase/lib'), { recursive: true })
      writeFileSync(join(repo, 'apps/api-sentinel/src/service.ts'), 'export const a = 1\n')
      writeFileSync(join(repo, 'apps/api-sentinel/src/service.test.ts'), 'export const t = 1\n')
      writeFileSync(join(repo, 'packages/clients/coinbase/lib/request.test.ts'), 'export const r = 1\n')
      runCommand('git', ['add', '.'], { cwd: repo, env, timeoutMs: 30_000 })
      runCommand('git', ['commit', '-m', 'init'], { cwd: repo, env, timeoutMs: 30_000 })
      runCommand('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repo, env, timeoutMs: 30_000 })

      writeFileSync(join(repo, 'apps/api-sentinel/src/service.test.ts'), 'export const t = 2\n')
      writeFileSync(join(repo, 'packages/clients/coinbase/lib/request.test.ts'), 'export const r = 2\n')
      writeFileSync(join(repo, 'apps/api-sentinel/src/new.test.tsx'), 'export const u = 1\n')
      writeFileSync(join(repo, 'apps/api-sentinel/src/new.spec.ts'), 'export const s = 1\n')
      writeFileSync(join(repo, 'packages/clients/coinbase/lib/new.spec.tsx'), 'export const x = 1\n')
      const onlyTests = readScopedProdDiff(repo)
      assert.equal(onlyTests.error, null)
      assert.deepEqual(onlyTests.files, [])

      writeFileSync(join(repo, 'apps/api-sentinel/src/service.ts'), 'export const a = 2\n')
      writeFileSync(join(repo, 'packages/clients/coinbase/lib/helper.ts'), 'export const h = 1\n')
      const withProd = readScopedProdDiff(repo)
      assert.equal(withProd.error, null)
      assert.deepEqual(withProd.files, ['apps/api-sentinel/src/service.ts', 'packages/clients/coinbase/lib/helper.ts'])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('scopes per-run cleanup audit to that run and fails closed when Docker observer fails', async () => {
    const runId = `audit-scope-${Math.random().toString(36).slice(2, 8)}`
    const server = createServer()
    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done)
    })
    const siblingPort = boundPort(server.address())
    try {
      const cleanAudit = auditPerRunCleanup(runId, [], [999_991], [siblingPort])
      assert.equal(cleanAudit.clean, true, cleanAudit.detail)

      const ownAudit = auditPerRunCleanup(runId, [], [process.pid], [siblingPort])
      assert.equal(ownAudit.clean, false, ownAudit.detail)
      assert.match(ownAudit.detail, new RegExp(`listeners=\\[${siblingPort}\\]`))

      const failedObs = auditPerRunCleanup(runId, [], [999_991], [], {
        DOCKER_CONTEXT: 'bcc-nonexistent-context-for-fail-closed-test',
      })
      assert.equal(failedObs.clean, false)
      assert.ok(failedObs.errors.length > 0)
    } finally {
      await new Promise<void>((done) => {
        server.close(() => {
          done()
        })
      })
    }
  }, 15_000)

  it('detects a remaining scratch folder or leaked round process in auditGlobalLeftovers', () => {
    const prefix = `leak-test-${Math.random().toString(36).slice(2, 8)}`
    const runId = `${prefix}-w1`
    const runDir = runPaths(runId).runDir
    mkdirSync(runDir, { recursive: true })
    const sleeper = spawnDetached('sleep', ['30'], { env: ChildEnv.with(), stdio: 'ignore' })
    const sleeperPid = sleeper.pid
    assert.ok(sleeperPid !== undefined)
    try {
      const startedAt = processStartTime(sleeperPid)
      assert.ok(startedAt !== null)
      const recorded: RecordedPidStarts = new Map()
      recordPidStart(recorded, sleeperPid, startedAt)
      const audit = auditGlobalLeftovers(prefix, new Set([runId]), new Set(), recorded)
      assert.equal(audit.scratchRemaining.includes(runDir), true)
      assert.equal(
        audit.roundProcesses.some((line) => line.includes(`PID ${sleeperPid}`)),
        true,
      )

      const reusedOnly: RecordedPidStarts = new Map()
      recordPidStart(reusedOnly, sleeperPid, 'Mon Jan  1 00:00:00 2024')
      const reusedAudit = auditGlobalLeftovers(prefix, new Set(), new Set(), reusedOnly)
      assert.equal(
        reusedAudit.roundProcesses.some((line) => line.includes(`PID ${sleeperPid}`)),
        false,
      )
    } finally {
      try {
        process.kill(-sleeperPid, 'SIGKILL')
      } catch {
        sleeper.kill('SIGKILL')
      }
      rmSync(runDir, { recursive: true, force: true })
      assert.equal(existsSync(runDir), false)
    }
  })

  it('does not flag unrelated commands in a trezor-emulator worktree as leftovers, but still flags owned round processes', () => {
    const root = '/Users/cory/orca/workspaces/btc-control-center/trezor-emulator'
    const prefix = 'round-2026'
    const noPids: RecordedPidStarts = new Map()
    const tOld = 'Tue Dec  1 22:05:00 2026'
    const tNew = 'Tue Dec  1 22:13:00 2026'
    const emptyTable = new Map<number, AuditProcessInfo>()
    assert.equal(
      isLeftoverRoundProcess(`vim ${root}/README.md`, 1001, 1001, tNew, prefix, noPids, emptyTable, root),
      false,
    )
    assert.equal(
      isLeftoverRoundProcess(`git -C ${root} status`, 1002, 1002, tNew, prefix, noPids, emptyTable, root),
      false,
    )
    assert.equal(
      isLeftoverRoundProcess(
        `node ${root}/node_modules/typescript/lib/tsserver.js`,
        1003,
        1003,
        tNew,
        prefix,
        noPids,
        emptyTable,
        root,
      ),
      false,
    )
    assert.equal(
      isLeftoverRoundProcess(
        `node ${root}/tools/verify/emulator.ts status`,
        1004,
        1004,
        tNew,
        prefix,
        noPids,
        emptyTable,
        root,
      ),
      true,
    )
    assert.equal(
      isLeftoverRoundProcess(
        `node ${root}/tools/verify/emulators/trezor-bridge-daemon.ts`,
        1005,
        1005,
        tNew,
        prefix,
        noPids,
        emptyTable,
        root,
      ),
      true,
    )
    assert.equal(
      isLeftoverRoundProcess(
        `node ${root}/verify-output/.helpers/stamp-abc/doctor.mjs --run other`,
        1009,
        1009,
        tNew,
        prefix,
        noPids,
        emptyTable,
        root,
      ),
      true,
    )
    assert.equal(
      isLeftoverRoundProcess(
        `node /tmp/other.js --run ${prefix}-w1`,
        1006,
        1006,
        tNew,
        prefix,
        noPids,
        emptyTable,
        root,
      ),
      true,
    )

    const recorded: RecordedPidStarts = new Map()
    recordPidStart(recorded, 1007, tOld)
    recordPidStart(recorded, 2000, tOld)
    recordPidStart(recorded, 3000, tOld)
    const table = new Map<number, AuditProcessInfo>([
      [1007, { ppid: 1, pgid: 1007, lstart: tOld, cmd: 'sleep 30' }],
      [
        1008,
        { ppid: 1, pgid: 1008, lstart: tNew, cmd: '/System/Library/Frameworks/CoreServices.framework/mdworker_shared' },
      ],
      [2001, { ppid: 1, pgid: 2000, lstart: tOld, cmd: 'sleep 30' }],
      [3000, { ppid: 1, pgid: 3000, lstart: tNew, cmd: '/usr/libexec/reused-leader' }],
      [3001, { ppid: 3000, pgid: 3000, lstart: tNew, cmd: '/usr/libexec/reused-child' }],
    ])
    recordPidStart(recorded, 1008, tOld)

    assert.equal(isLeftoverRoundProcess('sleep 30', 1007, 1007, tOld, prefix, recorded, table, root), true)
    assert.equal(
      isLeftoverRoundProcess(
        '/System/Library/Frameworks/CoreServices.framework/mdworker_shared',
        1008,
        1008,
        tNew,
        prefix,
        recorded,
        table,
        root,
      ),
      false,
    )
    assert.equal(isLeftoverRoundProcess('sleep 30', 2001, 2000, tOld, prefix, recorded, table, root), true)
    assert.equal(
      isLeftoverRoundProcess('/usr/libexec/reused-child', 3001, 3000, tNew, prefix, recorded, table, root),
      false,
    )

    assert.equal(isOwnedRoundListener(1007, prefix, recorded, table, root), true)
    assert.equal(isOwnedRoundListener(1008, prefix, recorded, table, root), false)
    assert.equal(isOwnedRoundListener(2001, prefix, recorded, table, root), true)
    assert.equal(isOwnedRoundListener(3001, prefix, recorded, table, root), false)
    assert.equal(isOwnedRoundListener(9999, prefix, recorded, table, root), false)
  })

  it('refuses unknown --only, unguarded --inject-* flags, and non-empty --out directories', async () => {
    const nonEmptyDir = mkdtempSync(join(tmpdir(), 'bcc-nonempty-out-'))
    writeFileSync(join(nonEmptyDir, 'existing.txt'), 'keep\n')
    try {
      await assert.rejects(
        async () =>
          runVerificationRound({
            prefix: 'neg-unknown-only',
            outDir: join(nonEmptyDir, 'sub1'),
            webConcurrency: 1,
            ledgerConcurrency: 1,
            electronConcurrency: 1,
            onlyRecipes: ['not-a-real-recipe'],
          }),
        RoundUsageError,
      )
      await assert.rejects(
        async () =>
          runVerificationRound({
            prefix: 'neg-unguarded-inject',
            outDir: join(nonEmptyDir, 'sub2'),
            webConcurrency: 1,
            ledgerConcurrency: 1,
            electronConcurrency: 1,
            injectStampChange: true,
          }),
        RoundUsageError,
      )
      await assert.rejects(
        async () =>
          runVerificationRound({
            prefix: 'neg-nonempty-out',
            outDir: nonEmptyDir,
            webConcurrency: 1,
            ledgerConcurrency: 1,
            electronConcurrency: 1,
          }),
        RoundUsageError,
      )
    } finally {
      rmSync(nonEmptyDir, { recursive: true, force: true })
    }
  })

  it('stops a timed-out helper process group when withWatchdog expires during a fake launch', async () => {
    const captured: CapturedProcess = { value: null }
    const runGroups = new Map<number, RecordedProcess>()
    try {
      await assert.rejects(
        async () =>
          withWatchdog(
            250,
            'fake-launch',
            async () => {
              await runAsync('sleep', ['30'], {
                cwd: REPO_ROOT,
                env: ChildEnv.with(),
                timeoutMs: 30_000,
                onSpawn: (child) => {
                  const pid = child.pid
                  if (pid !== undefined) {
                    const startedAt = processStartTime(pid)
                    if (startedAt !== null) {
                      const rec: RecordedProcess = { name: 'fake-launch', pid, startedAt }
                      captured.value = rec
                      runGroups.set(pid, rec)
                    }
                  }
                },
              })
            },
            async () => {
              const groups = [...runGroups.values()]
              runGroups.clear()
              await stopRecordedGroups(groups, stopProcess, { confirmMs: 1_500 })
            },
          ),
        /Watchdog timed out after 250ms on fake-launch/,
      )
      assert.ok(captured.value !== null)
      assert.equal(isOurProcess(captured.value), false)
    } finally {
      if (captured.value !== null) {
        await stopRecordedGroups([captured.value], stopProcess, { confirmMs: 1_000 }).catch(() => {})
      }
    }
  }, 15_000)

  it('keeps an existing round lock on live or inconclusive owner lookup and releases locks on startup error', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bcc-lock-safety-'))
    const lockDir = join(tmp, 'held.lock')
    const binDir = join(tmp, 'fake-bin')
    const cacheDir = join(tmp, 'cache')
    const outDir = join(tmp, 'out-startup-err')
    const SummaryVerdictSchema = z.object({ verdict: z.string(), ok: z.boolean() })
    try {
      const first = tryAcquireLock(lockDir, { identify: processIdentity })
      assert.equal(first.acquired, true)
      try {
        const whileLive = tryAcquireLock(lockDir, { identify: processIdentity })
        assert.equal(whileLive.acquired, false)

        const whileUnknown = tryAcquireLock(lockDir, {
          identify: (pid) =>
            pid === process.pid ? processIdentity(pid) : { state: 'unknown', detail: 'simulated ps error' },
        })
        assert.equal(whileUnknown.acquired, false)
        assert.equal(existsSync(lockDir), true)
      } finally {
        first.release()
      }
      assert.equal(existsSync(lockDir), false)

      mkdirSync(binDir, { recursive: true })
      const fakeGit = join(binDir, 'git')
      writeFileSync(fakeGit, '#!/bin/sh\necho "git unavailable" >&2\nexit 1\n')
      chmodSync(fakeGit, 0o755)

      const prefix = `startup-err-${Math.random().toString(36).slice(2, 8)}`
      const basePath = ChildEnv.with().vars['PATH'] ?? '/usr/bin:/bin'
      const res = await runAsync(
        HELPER_BIN,
        ['round', '--prefix', prefix, '--out', outDir, '--only', 'app-shell', '--skip-gates', '--allow-partial'],
        {
          cwd: REPO_ROOT,
          env: verifyHelperEnv({
            BCC_VERIFY_CACHE_DIR: cacheDir,
            PATH: `${binDir}:${basePath}`,
          }),
          timeoutMs: 30_000,
        },
      )
      assert.equal(res.code, 1)
      const { prefixLockDir, outLockDir } = roundLockPaths(prefix, outDir)
      const cachePrefixLock = join(cacheDir, 'round-locks', `${prefix}.lock`)
      const outLockName = outLockDir.split('/').pop() ?? ''
      const cacheOutLock = join(cacheDir, 'round-locks', outLockName)
      assert.equal(existsSync(cachePrefixLock), false, `Prefix lock leaked at ${cachePrefixLock}`)
      assert.equal(existsSync(cacheOutLock), false, `Out lock leaked at ${cacheOutLock}`)
      assert.notEqual(prefixLockDir, '')
      const summaryPath = join(outDir, 'round-summary.json')
      assert.equal(existsSync(summaryPath), true, `Missing crash summary at ${summaryPath}`)
      const parsed = parseUnknown(SummaryVerdictSchema, JSON.parse(readFileSync(summaryPath, 'utf8')))
      assert.equal(parsed.isOk(), true)
      if (parsed.isOk()) {
        assert.equal(parsed.unwrap().verdict, 'CRASHED')
        assert.equal(parsed.unwrap().ok, false)
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)

  it('stage 3 interrupt cleans only owned descendants and private-TMPDIR runs while sparing unrelated helpers and containers', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bcc-s3-own-'))
    const liveTmpRoot = join(tmp, 'live-tmp')
    const childPidFile = join(tmp, 'detached-child.pid')
    const ownedRunDir = join(liveTmpRoot, 'sub-a', 'bcc-verify', 'abcd1234', 'owned-run-1')
    mkdirSync(ownedRunDir, { recursive: true })

    let unrelatedRec: RecordedProcess | null = null
    let leaderRec: RecordedProcess | null = null
    let detachedChildRec: RecordedProcess | null = null

    try {
      const unrelated = spawnDetached(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 60000)', join(REPO_ROOT, 'tools/verify/emulator.ts'), 'start'],
        { env: ChildEnv.with(), stdio: 'ignore' },
      )
      assert.ok(unrelated.pid !== undefined)
      const unrelatedStartedAt = processStartTime(unrelated.pid)
      assert.ok(unrelatedStartedAt !== null)
      unrelatedRec = { name: 'unrelated-helper', pid: unrelated.pid, startedAt: unrelatedStartedAt }

      const leaderScript = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });',
        'const tmp = process.argv[1] + ".tmp";',
        'fs.writeFileSync(tmp, String(child.pid));',
        'fs.renameSync(tmp, process.argv[1]);',
        'setTimeout(() => {}, 60000);',
      ].join(' ')
      const leader = spawnDetached(process.execPath, ['-e', leaderScript, childPidFile], {
        env: ChildEnv.with(),
        stdio: 'ignore',
      })
      assert.ok(leader.pid !== undefined)
      const leaderStartedAt = processStartTime(leader.pid)
      assert.ok(leaderStartedAt !== null)
      leaderRec = { name: 'live-leader', pid: leader.pid, startedAt: leaderStartedAt }

      const deadline = Date.now() + 5_000
      let detachedChildPid = Number.NaN
      while (Date.now() < deadline) {
        if (existsSync(childPidFile)) {
          const parsedPid = Number(readFileSync(childPidFile, 'utf8').trim())
          if (Number.isInteger(parsedPid) && parsedPid > 0) {
            detachedChildPid = parsedPid
            break
          }
        }
        await wait(25)
      }
      assert.ok(Number.isInteger(detachedChildPid) && detachedChildPid > 0, 'Detached child PID file was not written')
      const detachedChildStartedAt = processStartTime(detachedChildPid)
      assert.ok(detachedChildStartedAt !== null)
      detachedChildRec = { name: 'detached-child', pid: detachedChildPid, startedAt: detachedChildStartedAt }

      const fakeContainers = new Set<string>([
        'bcc-verify-owned-run-1-ledger-11111111',
        'bcc-verify-other-ledger-99999999',
      ])
      const cleanedRuns: string[] = []
      const removedContainers: string[] = []

      const state = createLiveStageState()
      state.started = true
      state.startedAtMs = Date.now()
      state.child = leader
      state.recorded = leaderRec
      state.tmpRoot = liveTmpRoot
      state.baselineListingOk = true
      state.baselineContainers = new Set<string>()
      state.baselineAuditError = null

      const deps = {
        graceMs: 400,
        runCleanup: (runId: string, _parentTmp: string) => {
          cleanedRuns.push(runId)
          return { status: 0, error: null, detail: 'ok' }
        },
        listContainers: (_prefix: string) => ({
          containers: [...fakeContainers],
          error: null,
          exitCode: 0,
        }),
        removeContainer: (name: string) => {
          removedContainers.push(name)
          fakeContainers.delete(name)
          return { status: 0, error: null, detail: 'ok' }
        },
      }

      const [interruptRes, concurrentRes] = await Promise.all([
        teardownLiveStage(state, { reason: 'interrupt' }, deps),
        teardownLiveStage(state, { reason: 'success' }, deps),
      ])

      assert.deepEqual(interruptRes, concurrentRes)
      assert.equal(isOurProcess(leaderRec), false, 'Stage 3 leader should be stopped')
      assert.equal(isOurProcess(detachedChildRec), false, 'Stage 3 detached child should be stopped')
      assert.equal(isOurProcess(unrelatedRec), true, 'Unrelated matching helper process must survive')
      assert.deepEqual(cleanedRuns, ['owned-run-1'])
      assert.deepEqual(removedContainers, ['bcc-verify-owned-run-1-ledger-11111111'])
      assert.equal(fakeContainers.has('bcc-verify-other-ledger-99999999'), true, 'Unrelated container must survive')
      assert.equal(existsSync(liveTmpRoot), true, 'Interrupted liveTmpRoot must be preserved')
      assert.equal(interruptRes.preservedTmpRoot, liveTmpRoot)
    } finally {
      const leftovers = [unrelatedRec, leaderRec, detachedChildRec].filter(
        (item): item is RecordedProcess => item !== null,
      )
      if (leftovers.length > 0) {
        await stopRecordedGroups(leftovers, stopProcess, { confirmMs: 1_000 }).catch(() => {})
      }
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)

  it('stage 3 teardown skips name-based container removal and reports an audit error when baseline Docker listing failed', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bcc-s3-basefail-'))
    const liveTmpRoot = join(tmp, 'live-tmp')
    mkdirSync(join(liveTmpRoot, 'sub-b', 'bcc-verify', 'abcd1234', 'owned-run-2'), { recursive: true })
    try {
      const removedContainers: string[] = []
      const state = createLiveStageState()
      state.started = true
      state.startedAtMs = Date.now()
      state.tmpRoot = liveTmpRoot
      state.baselineListingOk = false
      state.baselineContainers = new Set<string>()
      state.baselineAuditError = 'docker ps failed (status=1): daemon unreachable'

      const res = await teardownLiveStage(
        state,
        { reason: 'interrupt' },
        {
          runCleanup: () => ({ status: 0, error: null, detail: 'ok' }),
          listContainers: () => ({
            containers: ['bcc-verify-owned-run-2-ledger-22222222', 'bcc-verify-other-ledger-99999999'],
            error: null,
            exitCode: 0,
          }),
          removeContainer: (name: string) => {
            removedContainers.push(name)
            return { status: 0, error: null, detail: 'ok' }
          },
        },
      )

      assert.deepEqual(removedContainers, [])
      assert.equal(res.cleanupSucceeded, false)
      assert.ok(res.auditErrors.some((err) => err.includes('daemon unreachable')))
      assert.equal(res.afterLiveAuditError?.includes('daemon unreachable'), true)
      assert.equal(existsSync(liveTmpRoot), true)
      assert.equal(res.preservedTmpRoot, liveTmpRoot)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 15_000)

  it('stage 3 teardown preserves liveTmpRoot and fails parity on failed cleanup, and deletes liveTmpRoot on clean success', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bcc-s3-tmpown-'))
    const failedTmpRoot = join(tmp, 'failed-live-tmp')
    const cleanTmpRoot = join(tmp, 'clean-live-tmp')
    mkdirSync(join(failedTmpRoot, 'sub-c', 'bcc-verify', 'abcd1234', 'owned-run-3'), { recursive: true })
    mkdirSync(cleanTmpRoot, { recursive: true })
    try {
      const failedState = createLiveStageState()
      failedState.started = true
      failedState.startedAtMs = Date.now()
      failedState.tmpRoot = failedTmpRoot
      failedState.baselineListingOk = true
      failedState.baselineContainers = new Set<string>()
      failedState.baselineAuditError = null

      const failedTeardown = await teardownLiveStage(
        failedState,
        { reason: 'success' },
        {
          runCleanup: (runId: string) => ({
            status: 1,
            error: null,
            detail: `unconfirmed stop for ${runId}`,
          }),
          listContainers: () => ({ containers: [], error: null, exitCode: 0 }),
          removeContainer: () => ({ status: 0, error: null, detail: 'ok' }),
        },
      )

      assert.equal(failedTeardown.cleanupSucceeded, false)
      assert.equal(existsSync(failedTmpRoot), true)
      assert.equal(failedTeardown.preservedTmpRoot, failedTmpRoot)
      assert.ok(failedTeardown.cleanupErrors.some((err) => err.includes('owned-run-3')))

      const mapped = loadMappedRecipeIds()
      const planned = buildRoundPlan('s3-parity', mapped)
      const parity = evaluateRoundParity({
        mappedRecipes: mapped,
        plannedRuns: planned,
        execution: {
          fullRound: true,
          partialReasons: [],
          flagsSummary: '--prefix s3-parity',
          concurrency: { web: 6, ledger: 3, electron: 2 },
        },
        gates: REQUIRED_GATES.map((name) => ({
          name,
          command: name,
          exitCode: 0,
          durationMs: 100,
          logFile: `${name}.log`,
          startedAt: '2026-11-29T00:00:00Z',
          finishedAt: '2026-11-29T00:00:01Z',
        })),
        unitPasses: ([1, 2, 3] as const).map((pass) => ({
          pass,
          loaded: pass === 2,
          exitCode: 0,
          durationMs: 1_000,
          passed: 369,
          failed: 0,
          skipped: 8,
          loadWorkers: pass === 2 ? 8 : 0,
          remainingYesCount: 0,
          slowest: [],
          overThirdTimeout: [],
          logFile: `unit${pass}.log`,
          jsonFile: `unit${pass}.json`,
        })),
        live: {
          exitCode: 0,
          durationMs: 10_000,
          passed: 8,
          failed: 0,
          skipped: 0,
          afterLiveContainers: failedTeardown.afterLiveContainers,
          afterLiveAuditError: failedTeardown.afterLiveAuditError,
          preservedTmpRoot: failedTeardown.preservedTmpRoot,
          cleanupSucceeded: failedTeardown.cleanupSucceeded,
          cleanupErrors: failedTeardown.cleanupErrors,
          logFile: 'live.log',
          jsonFile: 'live.json',
        },
        packageBuild: { exitCode: 0, durationMs: 5_000, appBundle: 'app', logFile: 'package.log' },
        ledger: planned.map((run) => ({
          run: run.runId,
          recipe: run.recipe,
          variant: run.variant,
          phase: run.phase,
          lane: run.lane,
          result: 'Verified',
          reason: 'ok',
          durationMs: 1_000,
          doctorPassed: true,
          evidenceExists: true,
          cleanupClean: true,
          logFileExists: true,
          buildTreeMatch: true,
          smokeClean: run.recipe === 'packaged-smoke' ? true : undefined,
          releaseTraceOk: run.recipe === 'notices-release' ? true : undefined,
          manualCliTranscriptOk: MANUAL_CLI_TRANSCRIPT_RECIPES.has(run.recipe) ? true : undefined,
          logFile: `w${run.index}.log`,
          time: '2026-11-29T00:00:01Z',
        })),
        leftovers: {
          scratchRemaining: [],
          roundProcesses: [],
          containers: [],
          roundListeners: [],
          auditErrors: [],
          checkedPorts: 10,
          checkedPids: 10,
          stage4aClean: true,
        },
        stamps: {
          startCommit: 'abc12345',
          startTree: 'tree1',
          endCommit: 'abc12345',
          endTree: 'tree1',
          startCodeTree: 'code1',
          endCodeTree: 'code1',
          startStatus: '',
          endStatus: '',
          prodDiffFiles: [],
          prodDiffError: null,
          runBuildTreeMismatches: [],
        },
      })

      assert.equal(parity.ok, false)
      const liveRow = parity.rows.find((row) => row.category === 'Docker live')
      assert.equal(liveRow?.status, 'FAIL')
      assert.ok(parity.markdown.includes(`preservedTmpRoot=${failedTmpRoot}`))

      const cleanState = createLiveStageState()
      cleanState.started = true
      cleanState.startedAtMs = Date.now()
      cleanState.tmpRoot = cleanTmpRoot
      cleanState.baselineListingOk = true
      cleanState.baselineContainers = new Set<string>()
      cleanState.baselineAuditError = null

      const cleanTeardown = await teardownLiveStage(
        cleanState,
        { reason: 'success' },
        {
          runCleanup: () => ({ status: 0, error: null, detail: 'ok' }),
          listContainers: () => ({ containers: [], error: null, exitCode: 0 }),
          removeContainer: () => ({ status: 0, error: null, detail: 'ok' }),
        },
      )

      assert.equal(cleanTeardown.cleanupSucceeded, true)
      assert.equal(cleanTeardown.preservedTmpRoot, null)
      assert.equal(existsSync(cleanTmpRoot), false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 15_000)

  it('waitForDeviceState polls with progressive backoff until review screen appears and fails bounded with last real status', async () => {
    const idleWithApdu =
      'ledger: model=nanosp seed=primary container=abc (running) screen=idle ["Bitcoin","app is ready"] bridge=http://127.0.0.1:60741 (PID 52833, manual, APDU waiting 0 s) fault=ok attached=yes generation=1 quarantine=none'
    const reviewWithApdu =
      'ledger: model=nanosp seed=primary container=abc (running) screen=review ["Review message"] bridge=http://127.0.0.1:60741 (PID 52833, manual, APDU waiting 1 s) fault=ok attached=yes generation=1 quarantine=none'

    let clockMs = 1_000
    const sleeps: number[] = []
    const logged: string[] = []
    let pollCount = 0
    const matched = await waitForDeviceState({
      runId: 'nanosp-race-test',
      label: 'nanosp review prompt with APDU waiting',
      predicate: (statusText) =>
        /model=nanosp\b/.test(statusText) && /screen=review\b/.test(statusText) && statusText.includes('APDU waiting'),
      timeoutMs: 5_000,
      helperOpts: {
        log: (line) => {
          logged.push(line)
        },
      },
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        clockMs += ms
      },
      probe: async () => {
        pollCount += 1
        return {
          stdout: pollCount < 4 ? idleWithApdu : reviewWithApdu,
          stderr: '',
          code: 0,
        }
      },
    })

    assert.equal(pollCount, 4)
    assert.equal(matched, reviewWithApdu)
    assert.deepEqual(sleeps, [100, 200, 400])
    assert.equal(logged.filter((line) => line.startsWith('$ helpers/verify emulator status')).length, 1)
    assert.equal(
      logged.some((line) => line.includes('screen=review') && line.includes('APDU waiting 1 s')),
      true,
    )

    let failClockMs = 10_000
    const failSleeps: number[] = []
    const failLogged: string[] = []
    await assert.rejects(
      async () =>
        waitForDeviceState({
          runId: 'nanosp-timeout-test',
          label: 'nanosp review prompt with APDU waiting',
          predicate: (statusText) => /screen=review\b/.test(statusText) && statusText.includes('APDU waiting'),
          timeoutMs: 850,
          helperOpts: {
            log: (line) => {
              failLogged.push(line)
            },
          },
          now: () => failClockMs,
          sleep: async (ms) => {
            failSleeps.push(ms)
            failClockMs += ms
          },
          probe: async () => ({
            stdout: idleWithApdu,
            stderr: '',
            code: 0,
          }),
        }),
      /never matched nanosp review prompt with APDU waiting within 850ms[\s\S]*screen=idle \["Bitcoin","app is ready"\][\s\S]*APDU waiting 0 s/,
    )
    assert.deepEqual(failSleeps, [100, 200, 400, 150])
    assert.equal(
      failLogged.some((line) => line.includes('screen=idle') && line.includes('APDU waiting 0 s')),
      true,
    )
  })

  it('advanceToProveControlStep requires Prove Control on step 3 instead of stopping at step 2 shared heading after a Retry reload', async () => {
    let step = 1
    let reloadResetPending = true
    let clockMs = 0
    const sleeps: number[] = []
    const observedHeadings: string[] = []
    const clickedSteps: number[] = []

    const clicks = await advanceToProveControlStep({
      page: {
        isProveControlVisible: async () => {
          if (step >= 2) {
            observedHeadings.push('Proving Control With Your Ledger')
          }
          return step === 3
        },
        isNextVisible: async () => step < 3,
        clickNext: async () => {
          clickedSteps.push(step)
          if (reloadResetPending) {
            reloadResetPending = false
            step = 1
            return
          }
          step = Math.min(step + 1, 3)
        },
      },
      timeoutMs: 5_000,
      pollMs: 150,
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        clockMs += ms
      },
    })

    assert.equal(clicks, 3)
    assert.equal(step, 3)
    assert.deepEqual(clickedSteps, [1, 1, 2])
    assert.equal(observedHeadings.length > 0, true)
    assert.deepEqual(sleeps, [150, 150])

    let stuckClockMs = 0
    let stuckClicks = 0
    await assert.rejects(
      async () =>
        advanceToProveControlStep({
          page: {
            isProveControlVisible: async () => false,
            isNextVisible: async () => true,
            clickNext: async () => {
              stuckClicks += 1
            },
          },
          timeoutMs: 300,
          pollMs: 150,
          now: () => stuckClockMs,
          sleep: async (ms) => {
            stuckClockMs += ms
          },
        }),
      /Timed out waiting for Prove Control button within 300ms after 2 Next clicks/,
    )
    assert.equal(stuckClicks, 2)

    let recoverStep = 1
    let recoverClockMs = 0
    let transientThrown = false
    const recoverClicks = await advanceToProveControlStep({
      page: {
        isProveControlVisible: async () => recoverStep === 3,
        isNextVisible: async () => recoverStep < 3,
        clickNext: async () => {
          if (!transientThrown) {
            transientThrown = true
            recoverStep = 3
            throw new Error('Element is not attached to the DOM')
          }
          recoverStep = Math.min(recoverStep + 1, 3)
        },
      },
      timeoutMs: 1_000,
      pollMs: 150,
      now: () => recoverClockMs,
      sleep: async (ms) => {
        recoverClockMs += ms
      },
    })
    assert.equal(recoverClicks, 0)
    assert.equal(recoverStep, 3)

    let errClockMs = 0
    await assert.rejects(
      async () =>
        advanceToProveControlStep({
          page: {
            isProveControlVisible: async () => false,
            isNextVisible: async () => true,
            clickNext: async () => {
              throw new Error('Target button intercepted')
            },
          },
          timeoutMs: 300,
          pollMs: 150,
          now: () => errClockMs,
          sleep: async (ms) => {
            errClockMs += ms
          },
        }),
      /Timed out waiting for Prove Control button within 300ms after 0 Next clicks \(last Next click error: Target button intercepted\)/,
    )
  })

  it('gives add-ledger its 360s watchdog budget and logs elapsed/remaining phase time', () => {
    assert.equal(watchdogTimeoutFor('add-ledger'), ADD_LEDGER_WATCHDOG_MS)
    assert.equal(ADD_LEDGER_WATCHDOG_MS, 360_000)
    assert.equal(watchdogTimeoutFor('packaged-smoke'), 270_000)
    assert.equal(watchdogTimeoutFor('pin-lock'), 240_000)
    assert.equal(watchdogTimeoutFor('onboarding-server-tor'), 240_000)
    assert.equal(watchdogTimeoutFor('manual-flex'), 300_000)
    assert.equal(watchdogTimeoutFor('manual-nanosp'), 300_000)
    assert.equal(watchdogTimeoutFor('accounts-sync-electrum'), 240_000)
    assert.equal(watchdogTimeoutFor('home-sync-electrum'), 240_000)
    assert.equal(watchdogTimeoutFor('accounts-archive-offline'), 240_000)
    assert.equal(watchdogTimeoutFor('add-trezor'), 600_000)
    assert.equal(watchdogTimeoutFor('add-bitkey'), 180_000)
    assert.throws(() => watchdogTimeoutFor('unknown-recipe-c8'), /No journey ceiling entry/)

    const budget = { startedAtMs: 1_000, timeoutMs: ADD_LEDGER_WATCHDOG_MS }
    assert.equal(
      formatJourneyPhaseBudget('nanosp-prove-and-press', budget, 115_700),
      '[phase:nanosp-prove-and-press] elapsed=114.7s remaining=245.3s budget=360.0s',
    )
    assert.equal(
      formatJourneyPhaseBudget('overrun', budget, 500_000),
      '[phase:overrun] elapsed=499.0s remaining=0.0s budget=360.0s',
    )
    assert.equal(
      formatJourneyPhaseBudget('skew', budget, 500),
      '[phase:skew] elapsed=0.0s remaining=360.0s budget=360.0s',
    )
  })

  it('defines a journey ceiling in RECIPE_CEILING_MS for every planned recipe', () => {
    const plan = buildRoundPlan('c8-check', loadMappedRecipeIds())
    const ceilingEntries = new Map<string, number>(Object.entries(RECIPE_CEILING_MS))
    assert.equal(plan.length, 92)
    for (const item of plan) {
      const ceiling = ceilingEntries.get(item.recipe)
      assert.ok(
        ceiling !== undefined && ceiling >= 180_000,
        `Missing or invalid RECIPE_CEILING_MS entry for planned recipe "${item.recipe}"`,
      )
      assert.equal(watchdogTimeoutFor(item.recipe), ceiling)
    }
  })

  it('derives Trezor-lane launch args from registry so add-trezor launches manual and hardware-test-page-trezor launches auto', () => {
    const addTrezorArgs = buildTrezorLaunchArgs('add-trezor', 'r-add')
    assert.deepEqual(addTrezorArgs, ['launch', '--emulator', 'trezor', '--trezor-model', 'safe5', '--run', 'r-add'])
    assert.equal(addTrezorArgs.includes('--auto-approve'), false)

    const detailsArgs = buildTrezorLaunchArgs('hardware-test-page-trezor', 'r-details')
    assert.deepEqual(detailsArgs, [
      'launch',
      '--emulator',
      'trezor',
      '--trezor-model',
      'safe5',
      '--auto-approve',
      '--run',
      'r-details',
    ])
  })

  it('bounds helper steps per command, logs phase lines, and kills a stuck helper naming the step and in-flight child', async () => {
    assert.equal(helperStepBoundMs(['doctor', '--run', 'r1']), HELPER_STEP_BOUNDS_MS.doctor)
    assert.equal(helperStepBoundMs(['seed', '--run', 'r1']), HELPER_STEP_BOUNDS_MS.seed)
    assert.equal(helperStepBoundMs(['evidence', 'record', 'app-shell']), HELPER_STEP_BOUNDS_MS.evidence)
    assert.equal(helperStepBoundMs(['query', '--sql', 'SELECT 1']), HELPER_STEP_BOUNDS_MS.query)
    assert.equal(helperStepBoundMs(['fault', 'electrum', 'down']), HELPER_STEP_BOUNDS_MS.fault)
    assert.equal(helperStepBoundMs(['emulator', 'start', 'flex']), HELPER_STEP_BOUNDS_MS.emulator)
    assert.equal(helperStepBoundMs(['emulator', 'stop', 'flex']), HELPER_STEP_BOUNDS_MS.emulator)
    assert.equal(helperStepBoundMs(['emulator', 'press', 'flex', '--timeout', '45']), 75_000)
    assert.equal(helperStepBoundMs(['emulator', 'reject', 'flex', '--timeout=20']), 50_000)
    assert.equal(helperStepBoundMs(['emulator', 'press', 'flex']), HELPER_STEP_BOUNDS_MS.emulatorPressDefault)
    assert.equal(helperStepBoundMs(['launch', '--run', 'r1']), HELPER_STEP_BOUNDS_MS.launch)
    assert.equal(helperStepBoundMs(['cleanup', '--run', 'r1']), HELPER_STEP_BOUNDS_MS.cleanup)
    assert.equal(helperStepBoundMs(['smoke', '--run', 'r1']), HELPER_STEP_BOUNDS_MS.smoke)

    assert.equal(
      formatPhaseBudgetLine('doctor', 10_000, 180_000, 22_500),
      '[phase:doctor] elapsed=12.5s remaining=167.5s budget=180.0s',
    )

    const dir = mkdtempSync(join(tmpdir(), 'bcc-c8-stuck-'))
    const fakeHelper = join(dir, 'fake-helper.sh')
    writeFileSync(fakeHelper, '#!/usr/bin/env bash\nsleep 30\n')
    chmodSync(fakeHelper, 0o755)
    const logs: string[] = []
    try {
      await assert.rejects(
        async () =>
          runHelperChecked(['doctor', '--run', 'r-stuck'], {
            helperBin: fakeHelper,
            timeoutMs: 250,
            budgetTracker: { startedAtMs: Date.now() - 5_000, budgetMs: 180_000 },
            log: (line) => {
              logs.push(line)
            },
          }),
        (error: Error) => {
          assert.ok(error.message.includes('Helper step "doctor" timed out after 250ms'), error.message)
          assert.ok(error.message.includes('in-flight:') && error.message.includes('sleep'), error.message)
          return true
        },
      )
      assert.equal(
        logs.some((line) => line.startsWith('[phase:doctor] elapsed=')),
        true,
      )
      assert.equal(
        logs.some((line) => line.includes('Step "doctor" timed out after 250ms') && line.includes('sleep')),
        true,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('computes host-derived laneCaps for 4, 8, 10, 12, and 16 CPUs and respects CLI override precedence', () => {
    assert.deepEqual(laneCaps({ cpus: 8, dockerCpus: 8 }), { web: 3, ledger: 2, trezor: 2, electron: 2 })
    assert.deepEqual(laneCaps({ cpus: 10, dockerCpus: 10 }), { web: 4, ledger: 2, trezor: 2, electron: 2 })
    assert.deepEqual(laneCaps({ cpus: 12, dockerCpus: 12 }), { web: 4, ledger: 2, trezor: 2, electron: 2 })
    assert.deepEqual(laneCaps({ cpus: 16, dockerCpus: 16 }), { web: 4, ledger: 2, trezor: 2, electron: 2 })
    assert.deepEqual(laneCaps({ cpus: 10, dockerCpus: 6 }), { web: 4, ledger: 1, trezor: 1, electron: 2 })
    assert.deepEqual(laneCaps({ cpus: 4, dockerCpus: 3 }), { web: 2, ledger: 1, trezor: 1, electron: 1 })
    assert.equal(dockerEmulatorSlotsFor(10), 3)
    assert.equal(dockerEmulatorSlotsFor(6), 2)
    assert.equal(dockerEmulatorSlotsFor(2), 1)

    const detected = {
      inputs: { cpus: 10, dockerCpus: 10, dockerCpusSource: 'docker' as const },
      defaults: laneCaps({ cpus: 10, dockerCpus: 10 }),
    }
    const defaulted = resolveLaneConcurrency(detected, {})
    assert.deepEqual(defaulted.resolved, { web: 4, ledger: 2, trezor: 2, electron: 2 })
    const overridden = resolveLaneConcurrency(detected, { web: 2, trezor: 1, electron: 1 })
    assert.deepEqual(overridden.defaults, { web: 4, ledger: 2, trezor: 2, electron: 2 })
    assert.deepEqual(overridden.resolved, { web: 2, ledger: 2, trezor: 1, electron: 1 })
  })

  it('caps concurrent Docker emulator journeys across ledger, trezor, and packaged-sign lanes', async () => {
    assert.equal(usesDockerEmulator({ lane: 'ledger', recipe: 'add-ledger' }), true)
    assert.equal(usesDockerEmulator({ lane: 'trezor', recipe: 'add-trezor' }), true)
    assert.equal(usesDockerEmulator({ lane: 'electron', recipe: 'packaged-sign-ledger' }), true)
    assert.equal(usesDockerEmulator({ lane: 'electron', recipe: 'packaged-sign-trezor' }), true)
    assert.equal(usesDockerEmulator({ lane: 'electron', recipe: 'desktop-shell' }), false)
    assert.equal(usesDockerEmulator({ lane: 'web', recipe: 'home-summary' }), false)

    const sem = createSlotSemaphore(3)
    const r1 = await sem.acquire()
    const r2 = await sem.acquire()
    const r3 = await sem.acquire()
    assert.ok(r1 !== null && r2 !== null && r3 !== null)
    assert.equal(sem.activeCount(), 3)

    let fourthAcquired = false
    const pendingFourth = sem.acquire().then((rel) => {
      fourthAcquired = rel !== null
      return rel
    })
    await Promise.resolve()
    assert.equal(fourthAcquired, false)

    r1()
    r1()
    const r4 = await pendingFourth
    assert.equal(fourthAcquired, true)
    assert.ok(r4 !== null)
    assert.equal(sem.activeCount(), 3)
    r2()
    r3()
    r4()
    assert.equal(sem.activeCount(), 0)

    assert.equal(await sem.acquire(() => true), null)
    const hold1 = await sem.acquire()
    const hold2 = await sem.acquire()
    const hold3 = await sem.acquire()
    assert.ok(hold1 !== null && hold2 !== null && hold3 !== null)
    const cancelledWaiter = sem.acquire()
    sem.cancelWaiters()
    assert.equal(await cancelledWaiter, null)
    hold1()
    hold2()
    hold3()
    assert.equal(sem.activeCount(), 0)
  })

  it('waitForPositiveIntFile ignores an empty file until a positive port is atomically published', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bcc-port-file-'))
    try {
      const portFile = join(dir, 'fake-control-port.txt')
      writeFileSync(portFile, '')
      const publishTimer = setTimeout(() => {
        writeTextAtomic(portFile, '41234')
      }, 50)
      try {
        const port = await waitForPositiveIntFile(portFile, 2_000, 10)
        assert.equal(port, 41234)
      } finally {
        clearTimeout(publishTimer)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs packaged smokes sequentially in the electron lane only after other electron journeys finish', async () => {
    const plan = buildRoundPlan('c12-check', loadMappedRecipeIds())
    const electronItems = plan.filter((item) => item.lane === 'electron')
    const smokeItems = electronItems.filter((item) => item.recipe === 'packaged-smoke')
    const otherElectronItems = electronItems.filter((item) => item.recipe !== 'packaged-smoke')
    assert.equal(smokeItems.length, 3)
    assert.ok(otherElectronItems.length > 0)

    const events: string[] = []
    let releaseOther: () => void = () => {}
    const otherGate = new Promise<void>((done) => {
      releaseOther = done
    })
    let smokesEnded = false

    const pending = runElectronLaneWithTrailingSmokes({
      otherItems: otherElectronItems,
      smokeItems: [...smokeItems].reverse(),
      electronConcurrency: 2,
      isAborted: () => false,
      runPool: async (items, concurrency) => {
        if (items.some((item) => item.recipe !== 'packaged-smoke')) {
          events.push(`other:start:c=${concurrency}:n=${items.length}`)
          await otherGate
          events.push('other:end')
          return items.map((item) => item.variant)
        }
        assert.equal(concurrency, 1)
        const out: string[] = []
        for (const item of items) {
          events.push(`smoke:start:${item.variant}`)
          await Promise.resolve()
          events.push(`smoke:end:${item.variant}`)
          out.push(item.variant)
        }
        return out
      },
      onSmokesEnd: () => {
        smokesEnded = true
      },
    })

    await Promise.resolve()
    assert.deepEqual(events, [`other:start:c=2:n=${otherElectronItems.length}`])

    releaseOther()
    const res = await pending
    assert.equal(smokesEnded, true)
    assert.deepEqual(res.smokeResults, ['smoke-1', 'smoke-2', 'smoke-3'])
    assert.deepEqual(events, [
      `other:start:c=2:n=${otherElectronItems.length}`,
      'other:end',
      'smoke:start:smoke-1',
      'smoke:end:smoke-1',
      'smoke:start:smoke-2',
      'smoke:end:smoke-2',
      'smoke:start:smoke-3',
      'smoke:end:smoke-3',
    ])

    let smokeStartedOnAbort = false
    await runElectronLaneWithTrailingSmokes({
      otherItems: otherElectronItems,
      smokeItems,
      electronConcurrency: 2,
      isAborted: () => true,
      runPool: async (items) => {
        if (items.some((item) => item.recipe === 'packaged-smoke')) {
          smokeStartedOnAbort = true
        }
        return []
      },
    })
    assert.equal(smokeStartedOnAbort, false)
  })

  it('runDuringArmedWaits arms transient marker waits before the action and fails when missing', async () => {
    const events: string[] = []
    let toastVisible = false
    let resolveToast: (() => void) | null = null

    await runDuringArmedWaits(async () => {
      events.push('action-start')
      toastVisible = true
      resolveToast?.()
      events.push('marker-appeared')
      toastVisible = false
      events.push('marker-dismissed')
    }, [
      async () => {
        events.push('arm')
        await new Promise<void>((resolve) => {
          if (toastVisible) {
            resolve()
            return
          }
          resolveToast = resolve
        })
      },
    ])

    assert.deepEqual(events, ['arm', 'action-start', 'marker-appeared', 'marker-dismissed'])
    assert.equal(toastVisible, false)

    await assert.rejects(
      async () =>
        runDuringArmedWaits(async () => {}, [
          async () => {
            throw new Error('Marker wait timed out')
          },
        ]),
      /Marker wait timed out/,
    )
  })

  it('static check forbids waiting on transient toast or PIN-accepted strings outside during(...)', () => {
    const walkTs = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walkTs(full, out)
        } else if (
          /\.(ts|tsx)$/.test(entry.name) &&
          !entry.name.endsWith('.test.ts') &&
          !entry.name.endsWith('.test.tsx')
        ) {
          out.push(full)
        }
      }
      return out
    }

    const transientStrings = new Set<string>()
    const extractStringFromExpr = (node: ts.Expression): string[] => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        return [node.text]
      }
      if (ts.isTemplateExpression(node)) {
        const parts = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)]
        return [parts.join('X')]
      }
      if (ts.isConditionalExpression(node)) {
        return [...extractStringFromExpr(node.whenTrue), ...extractStringFromExpr(node.whenFalse)]
      }
      return []
    }

    const appSrc = join(REPO_ROOT, 'apps/control-center/src')
    for (const file of walkTs(appSrc)) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'toast' &&
          node.arguments[0] !== undefined
        ) {
          for (const text of extractStringFromExpr(node.arguments[0])) {
            if (text.trim().length >= 6) {
              transientStrings.add(text.trim())
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    const pinFieldText = readFileSync(join(appSrc, 'pin/pin-field.tsx'), 'utf8')
    assert.equal(pinFieldText.includes("'PIN accepted.'"), true)
    transientStrings.add('PIN accepted.')
    assert.equal(transientStrings.size > 20, true)

    const matchesTransient = (arg: ts.Expression): string | null => {
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        const needle = arg.text.trim().toLowerCase()
        if (needle.length < 10) {
          return null
        }
        for (const text of transientStrings) {
          if (text.toLowerCase() === needle || text.toLowerCase().includes(needle)) {
            return text
          }
        }
        return null
      }
      if (ts.isRegularExpressionLiteral(arg)) {
        const raw = arg.text
        const lastSlash = raw.lastIndexOf('/')
        const pattern = raw.slice(1, lastSlash)
        const flags = raw.slice(lastSlash + 1)
        if (pattern.length < 10) {
          return null
        }
        const re = new RegExp(pattern, flags)
        for (const text of transientStrings) {
          if (re.test(text)) {
            return text
          }
        }
      }
      return null
    }

    const scanFile = (fileName: string, content: string): string[] => {
      const violations: string[] = []
      const source = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true)
      const visit = (node: ts.Node, inDuring: boolean): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'during'
        ) {
          for (const child of node.arguments) {
            visit(child, true)
          }
          return
        }
        if (
          !inDuring &&
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'ck' ||
            node.expression.name.text === 'seen' ||
            node.expression.name.text === 'T')
        ) {
          const checkArgs = node.expression.name.text === 'ck' ? node.arguments.slice(1) : node.arguments
          for (const arg of checkArgs) {
            const hit = matchesTransient(arg)
            if (hit !== null) {
              const { line } = source.getLineAndCharacterOfPosition(arg.getStart(source))
              violations.push(`${fileName}:${line + 1} waits on transient "${hit}" via .${node.expression.name.text}()`)
            }
          }
        }
        ts.forEachChild(node, (child) => {
          visit(child, inDuring)
        })
      }
      visit(source, false)
      return violations
    }

    const syntheticViolations = scanFile(
      'synthetic-prefix-check.ts',
      [
        "await a.ck('Delete recovered wallet', '1.79999000 BTC', /account deleted/i)",
        "await a.ck('Submit PIN and observe next screen', /PIN accepted/)",
        "await a.during(async () => a.enterPin('135792'), /PIN accepted/)",
      ].join('\n'),
    )
    assert.equal(
      syntheticViolations.length,
      2,
      `Expected 2 synthetic violations, got: ${syntheticViolations.join('; ')}`,
    )
    assert.match(syntheticViolations[0] ?? '', /account deleted/)
    assert.match(syntheticViolations[1] ?? '', /PIN accepted\./)

    const driverDir = join(REPO_ROOT, 'tools/verify/round-drivers')
    const realViolations: string[] = []
    for (const entry of readdirSync(driverDir)) {
      if (entry.startsWith('recipes-') && entry.endsWith('.ts')) {
        const full = join(driverDir, entry)
        realViolations.push(...scanFile(entry, readFileSync(full, 'utf8')))
      }
    }
    assert.deepEqual(realViolations, [])
  })

  it('enterDesktopPin fills the full PIN, replaces partial inputs, and fails if readback mismatches', async () => {
    const calls: string[] = []
    let value = ''
    await enterDesktopPin(
      {
        waitFor: async (options) => {
          calls.push(`waitFor:${options?.state ?? ''}:${String(options?.timeout ?? '')}`)
        },
        inputValue: async (options) => {
          calls.push(`inputValue:${String(options?.timeout ?? '')}`)
          return value
        },
        fill: async (next, options) => {
          calls.push(`fill:${next}:${String(options?.timeout ?? '')}`)
          value = next
        },
      },
      '246813',
    )
    assert.deepEqual(calls, [
      `waitFor:visible:${DESKTOP_PIN_ENTRY_TIMEOUT_MS}`,
      `inputValue:${DESKTOP_PIN_ENTRY_TIMEOUT_MS}`,
      `fill:246813:${DESKTOP_PIN_ENTRY_TIMEOUT_MS}`,
      `inputValue:${DESKTOP_PIN_ENTRY_TIMEOUT_MS}`,
    ])

    let partialValue = '46813'
    let partialFills = 0
    await enterDesktopPin(
      {
        waitFor: async () => {},
        inputValue: async () => partialValue,
        fill: async (next) => {
          partialFills += 1
          partialValue = next
        },
      },
      '246813',
    )
    assert.equal(partialFills, 1)
    assert.equal(partialValue, '246813')

    let badFills = 0
    await assert.rejects(
      async () =>
        enterDesktopPin(
          {
            waitFor: async () => {},
            inputValue: async () => '46813',
            fill: async () => {
              badFills += 1
            },
          },
          '246813',
        ),
      /PIN input did not hold the full PIN after fill \(observed "46813"\)/,
    )
    assert.equal(badFills, 1)
  })

  it('enterFirstSetupPin succeeds once Confirm your PIN shows, without reading the renamed field back', async () => {
    const calls: string[] = []
    await enterFirstSetupPin(
      {
        waitFor: async () => {
          calls.push('field visible')
        },
        inputValue: async () => {
          calls.push('readback')
          throw new Error('locator.inputValue: Timeout exceeded')
        },
        fill: async (next) => {
          calls.push(`fill:${next}`)
        },
      },
      '246813',
      {
        waitFor: async (options) => {
          calls.push(`confirm visible:${String(options?.timeout)}`)
        },
      },
    )
    assert.deepEqual(calls, ['field visible', 'fill:246813', 'confirm visible:30000'])

    const neverAdvances = { waitFor: async () => Promise.reject(new Error('Timeout 15000ms exceeded')) }
    await assert.rejects(
      async () =>
        enterFirstSetupPin(
          { waitFor: async () => {}, inputValue: async () => '46813', fill: async () => {} },
          '246813',
          neverAdvances,
        ),
      /first PIN entry never reached "Confirm your PIN" \(the field held "46813"\): Timeout 15000ms exceeded/,
    )
    await assert.rejects(
      async () =>
        enterFirstSetupPin(
          {
            waitFor: async () => {},
            inputValue: async () => Promise.reject(new Error('detached')),
            fill: async () => {},
          },
          '246813',
          neverAdvances,
        ),
      /first PIN entry never reached "Confirm your PIN" \(the field was gone\)/,
    )
    await assert.rejects(
      async () =>
        enterFirstSetupPin(
          {
            waitFor: async () => {},
            inputValue: async () => '',
            fill: async () => Promise.reject(new Error('fill timed out')),
          },
          '246813',
          { waitFor: async () => {} },
        ),
      /fill timed out/,
    )
  })

  it('pollOnScreenWindows keeps a fixed probe timeout and stays within ceiling on delayed window match', async () => {
    assert.equal(DESKTOP_WINDOW_POLL_TIMEOUT_MS, 30_000)
    assert.equal(DESKTOP_WINDOW_PROBE_TIMEOUT_MS, 10_000)
    assert.equal(DESKTOP_WINDOW_FINAL_PROBE_TIMEOUT_MS, 15_000)
    assert.equal(DESKTOP_WINDOW_FINAL_CONFIRM_ALLOWANCE_MS, 2_000)

    const order: string[] = []
    let clock = 0
    const samples = [0, 0, 1]
    const ok = await pollOnScreenWindows(
      1234,
      (count) => count >= 1,
      async (ms) => {
        clock += ms
      },
      {
        timeoutMs: 4_000,
        probeTimeoutMs: 1_000,
        finalProbeTimeoutMs: 1_500,
        intervalMs: 250,
        finalConfirmAllowanceMs: 500,
        confirmShown: async (remainingMs) => {
          order.push(`confirmShown:${remainingMs}`)
          clock += 100
        },
        queryCount: async (_pid, probeTimeoutMs) => {
          const next = samples.shift() ?? 0
          order.push(`query:${next}:${probeTimeoutMs}`)
          return next
        },
        now: () => clock,
      },
    )
    assert.deepEqual(order, ['confirmShown:4000', 'query:0:1000', 'query:0:1000', 'query:1:1000'])
    assert.deepEqual(ok, {
      count: 1,
      attempts: 3,
      elapsedMs: 600,
      ceilingMs: 6_000,
      counts: [0, 0, 1],
      probeErrors: [],
    })
    assert.equal(ok.elapsedMs <= ok.ceilingMs, true)
  })

  it('pollOnScreenWindows polls for the full 30 s window on fast non-matching probes and stays within ceiling for both show and hide', async () => {
    let showClock = 0
    const showOrdinaryStarts: number[] = []
    let showFinalProbeTimeout: number | null = null
    let showConfirmCalls = 0
    const showRes = await pollOnScreenWindows(
      1234,
      (count) => count >= 1,
      async (ms) => {
        showClock += ms
      },
      {
        confirmShown: async () => {
          showConfirmCalls += 1
        },
        queryCount: async (_pid, probeTimeoutMs) => {
          if (showConfirmCalls === 1) {
            assert.equal(probeTimeoutMs, DESKTOP_WINDOW_PROBE_TIMEOUT_MS)
            showOrdinaryStarts.push(showClock)
          } else {
            showFinalProbeTimeout = probeTimeoutMs
          }
          showClock += 300
          return 0
        },
        now: () => showClock,
      },
    )
    const lastShowOrdinary = showOrdinaryStarts.at(-1) ?? 0
    assert.equal(lastShowOrdinary >= DESKTOP_WINDOW_POLL_TIMEOUT_MS - 800, true, `lastShowOrdinary=${lastShowOrdinary}`)
    assert.equal(showFinalProbeTimeout, DESKTOP_WINDOW_FINAL_PROBE_TIMEOUT_MS)
    assert.equal(showRes.ceilingMs, 47_000)
    assert.equal(showRes.elapsedMs <= showRes.ceilingMs, true)

    let hideClock = 0
    const hideStarts: number[] = []
    const hideRes = await pollOnScreenWindows(
      1234,
      (count) => count === 0,
      async (ms) => {
        hideClock += ms
      },
      {
        queryCount: async (_pid, probeTimeoutMs) => {
          assert.equal(probeTimeoutMs, DESKTOP_WINDOW_PROBE_TIMEOUT_MS)
          hideStarts.push(hideClock)
          hideClock += 300
          return 1
        },
        now: () => hideClock,
      },
    )
    const lastHideStart = hideStarts.at(-1) ?? 0
    assert.equal(lastHideStart >= DESKTOP_WINDOW_POLL_TIMEOUT_MS - 800, true, `lastHideStart=${lastHideStart}`)
    assert.equal(hideRes.ceilingMs, 40_000)
    assert.equal(hideRes.elapsedMs <= hideRes.ceilingMs, true)
  })

  it('pollOnScreenWindows stays within the 47 s ceiling and records probe errors when initial confirm takes 14,990 ms', async () => {
    const events: string[] = []
    let clock = 0
    const res = await pollOnScreenWindows(
      1234,
      (count) => count >= 1,
      async (ms) => {
        events.push(`sleep:${ms}`)
        clock += ms
      },
      {
        confirmShown: async (remainingMs) => {
          events.push(`confirmShown@${clock}:${remainingMs}`)
          if (clock === 0) {
            clock += 14_990
          }
        },
        queryCount: async (_pid, probeTimeoutMs) => {
          events.push(`query@${clock}:${probeTimeoutMs}`)
          clock += probeTimeoutMs
          throw new Error(`osascript timed out after ${probeTimeoutMs}ms`)
        },
        now: () => clock,
      },
    )
    assert.equal(res.ceilingMs, 47_000)
    assert.equal(res.elapsedMs <= res.ceilingMs, true)
    assert.equal(res.count, -1)
    assert.equal(res.probeErrors.length, res.attempts)
    assert.equal(res.probeErrors[0]?.includes('osascript timed out'), true)
  })

  it('pollOnScreenWindows records probe timeouts as -1 with error reasons within ceiling for both show and hide checks', async () => {
    let clockShow = 0
    const probeErrShow = await pollOnScreenWindows(
      1234,
      (count) => count >= 1,
      async (ms) => {
        clockShow += ms
      },
      {
        timeoutMs: 1_000,
        probeTimeoutMs: 300,
        finalProbeTimeoutMs: 500,
        intervalMs: 250,
        finalConfirmAllowanceMs: 100,
        confirmShown: async () => {},
        queryCount: async (_pid, probeTimeoutMs) => {
          clockShow += probeTimeoutMs
          throw new Error(`probe failed (${probeTimeoutMs}ms)`)
        },
        now: () => clockShow,
      },
    )
    assert.equal(probeErrShow.count, -1)
    assert.equal(probeErrShow.ceilingMs, 1_600)
    assert.equal(probeErrShow.elapsedMs <= probeErrShow.ceilingMs, true)
    assert.equal(probeErrShow.probeErrors.length, probeErrShow.attempts)
    assert.equal(probeErrShow.probeErrors.at(-1), 'probe failed (500ms)')

    let clockHide = 0
    const probeErrHide = await pollOnScreenWindows(
      1234,
      (count) => count === 0,
      async (ms) => {
        clockHide += ms
      },
      {
        timeoutMs: 1_000,
        probeTimeoutMs: 300,
        intervalMs: 250,
        queryCount: async (_pid, probeTimeoutMs) => {
          assert.equal(probeTimeoutMs, 300)
          clockHide += 300
          throw new Error('osascript timed out')
        },
        now: () => clockHide,
      },
    )
    assert.equal(probeErrHide.count, -1)
    assert.equal(probeErrHide.ceilingMs, 1_300)
    assert.equal(probeErrHide.elapsedMs <= probeErrHide.ceilingMs, true)
    assert.deepEqual(probeErrHide.probeErrors, ['osascript timed out', 'osascript timed out'])
  })

  it('pollOnScreenWindows annotates confirmShown failures with counts, attempts, and elapsed time', async () => {
    let clock3 = 0
    let confirmCalls = 0
    await assert.rejects(
      async () =>
        pollOnScreenWindows(
          1234,
          (count) => count >= 1,
          async (ms) => {
            clock3 += ms
          },
          {
            timeoutMs: 1_000,
            probeTimeoutMs: 200,
            finalProbeTimeoutMs: 300,
            intervalMs: 250,
            finalConfirmAllowanceMs: 100,
            confirmShown: async () => {
              confirmCalls += 1
              if (confirmCalls === 2) {
                throw new Error('visibility wait timed out')
              }
            },
            queryCount: async () => 0,
            now: () => clock3,
          },
        ),
      /confirmShown \(final\) failed after 4 check\(s\) in 750ms \(counts=\[0,0,0,0\]\): visibility wait timed out/,
    )
  })

  it('accepts active positive PIN lockout countdowns and verifies 30s->60s persisted deadline escalation', () => {
    assert.equal(parsePinLockoutCountdownSeconds('Too many wrong PINs. Try again in 51 seconds.'), 51)
    assert.equal(parsePinLockoutCountdownSeconds('Too many wrong PINs. Try again in 1 second.'), 1)
    assert.equal(parsePinLockoutCountdownSeconds('Too many wrong PINs. Try again in 1:00.'), 60)
    assert.equal(parsePinLockoutCountdownSeconds('Enter your PIN'), null)

    assert.equal(assertActivePinLockoutCountdown('Too many wrong PINs. Try again in 24 seconds.', 30), 24)
    assert.equal(assertActivePinLockoutCountdown('Too many wrong PINs. Try again in 51 seconds.', 60), 51)
    assert.equal(assertActivePinLockoutCountdown('Too many wrong PINs. Try again in 1:00.', 60), 60)
    assert.throws(() => assertActivePinLockoutCountdown('Too many wrong PINs. Try again in 0 seconds.', 30))
    assert.throws(() => assertActivePinLockoutCountdown('Too many wrong PINs. Try again in 31 seconds.', 30))
    assert.throws(() => assertActivePinLockoutCountdown('Too many wrong PINs. Try again in 1:01.', 60))

    assert.equal(
      assertPersistedPinLockoutWindow({
        nextAttemptAt: 1_030_500,
        beforeSubmitMs: 1_000_000,
        afterSubmitMs: 1_002_000,
        expectedDelayMs: 30_000,
        label: '5th attempt',
      }),
      1_030_500,
    )
    assert.equal(
      assertPersistedPinLockoutWindow({
        nextAttemptAt: 1_096_000,
        beforeSubmitMs: 1_035_000,
        afterSubmitMs: 1_045_000,
        expectedDelayMs: 60_000,
        label: '6th attempt with 9s observation lag',
      }),
      1_096_000,
    )
    assert.throws(
      () =>
        assertPersistedPinLockoutWindow({
          nextAttemptAt: 1_066_000,
          beforeSubmitMs: 1_035_000,
          afterSubmitMs: 1_045_000,
          expectedDelayMs: 60_000,
          label: '6th attempt missing escalation',
        }),
      /outside expected 60000ms window/,
    )
    assert.throws(
      () =>
        assertPersistedPinLockoutWindow({
          nextAttemptAt: 1_061_000,
          beforeSubmitMs: 1_000_000,
          afterSubmitMs: 1_002_000,
          expectedDelayMs: 30_000,
          label: '5th attempt unexpectedly long',
        }),
      /outside expected 30000ms window/,
    )
    assert.throws(
      () =>
        assertPersistedPinLockoutWindow({
          nextAttemptAt: null,
          beforeSubmitMs: 1_000_000,
          afterSubmitMs: 1_002_000,
          expectedDelayMs: 30_000,
          label: 'missing deadline',
        }),
      /expected numeric next_attempt_at/,
    )
  })

  it('disarms the journey watchdog at recipe completion, bounds hanging teardown, and SIGKILLs hanging browser close', async () => {
    let onTimeoutCalled = false
    const value = await withWatchdog(
      120,
      'disarm-test',
      async ({ disarm }) => {
        await wait(60)
        disarm()
        await runBoundedTeardown(500, 'disarm-test', async () => {
          await wait(140)
        })
        return 'ok'
      },
      async () => {
        onTimeoutCalled = true
      },
    )
    assert.equal(value, 'ok')
    assert.equal(onTimeoutCalled, false)

    await assert.rejects(
      async () =>
        runBoundedTeardown(60, 'hung-teardown-recipe', async () => {
          await new Promise<void>(() => {})
        }),
      /Teardown timed out after 60ms on hung-teardown-recipe/,
    )

    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = []
    const logs: string[] = []
    const t0 = Date.now()
    const outcome = await closeBrowserBounded(
      {
        close: async () => new Promise<void>(() => {}),
        pid: 424242,
      },
      {
        timeoutMs: 80,
        log: (line) => {
          logs.push(line)
        },
        killProcess: (pid, signal) => {
          killed.push({ pid, signal })
        },
      },
    )
    assert.equal(outcome.timedOut, true)
    assert.equal(outcome.signalSent, true)
    assert.equal(outcome.killedPid, 424242)
    assert.equal(Date.now() - t0 < 1_000, true)
    assert.deepEqual(killed, [{ pid: 424242, signal: 'SIGKILL' }])
    assert.equal(
      logs.some((line) => line.includes('SIGKILL') && line.includes('424242')),
      true,
    )

    const noPidLogs: string[] = []
    const noPidOutcome = await closeBrowserBounded(
      {
        close: async () => new Promise<void>(() => {}),
        pid: null,
      },
      {
        timeoutMs: 50,
        log: (line) => {
          noPidLogs.push(line)
        },
      },
    )
    assert.equal(noPidOutcome.timedOut, true)
    assert.equal(noPidOutcome.signalSent, false)
    assert.equal(noPidOutcome.killedPid, null)
    assert.equal(
      noPidLogs.some((line) => line.includes('unable to SIGKILL')),
      true,
    )
    assert.equal(
      noPidLogs.some((line) => line.includes('sent SIGKILL')),
      false,
    )

    if (resolveChromiumExecutablePath() !== undefined) {
      const managed = await launchManagedChromium()
      assert.ok(managed.pid !== null && managed.pid > 0, 'launchManagedChromium must capture a real Chromium PID')
      const realPid = managed.pid
      process.kill(realPid, 0)
      const realLogs: string[] = []
      const realOutcome = await closeBrowserBounded(
        {
          pid: managed.pid,
          kill: managed.kill,
          close: async () => new Promise<void>(() => {}),
        },
        {
          timeoutMs: 80,
          log: (line) => {
            realLogs.push(line)
          },
        },
      )
      assert.equal(realOutcome.timedOut, true)
      assert.equal(realOutcome.signalSent, true)
      assert.equal(realOutcome.killedPid, realPid)
      assert.equal(
        realLogs.some((line) => line.includes(`sent SIGKILL to PID ${realPid}`)),
        true,
      )
      let exited = false
      for (let i = 0; i < 40; i += 1) {
        try {
          process.kill(realPid, 0)
          await wait(50)
        } catch {
          exited = true
          break
        }
      }
      assert.equal(exited, true, `Expected Chromium PID ${realPid} to exit after SIGKILL`)
    }
  }, 20_000)

  it('preserves admission hold in journey log after normal release and aborts without starting when shutdown fires during hold', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bcc-admission-'))
    try {
      const releaseNormal: Array<() => void> = []
      const normalProbe = createStallProbe({
        intervalMs: 25,
        thresholdMs: 40,
        spawnProbe: async () => {
          if (releaseNormal.length === 0) {
            await new Promise<void>((done) => {
              releaseNormal.push(done)
            })
          }
        },
      })
      normalProbe.start()
      try {
        await wait(80)
        assert.equal(normalProbe.isStalled(), true)
        const admissionPromise = awaitLaneAdmission(normalProbe, () => false, 5_000)
        await wait(35)
        for (const done of releaseNormal) {
          done()
        }
        const admission = await admissionPromise
        assert.equal(admission.aborted, false)
        assert.equal(admission.heldMs > 0, true)

        const logFile = join(dir, 'w1.log')
        initializeJourneyLog(logFile, 'adm-w1', 'app-shell', 'default', 'web', 1.25, admission.heldMs)
        const content = readFileSync(logFile, 'utf8')
        assert.match(content, /START adm-w1 recipe=app-shell/)
        assert.match(content, /ADMISSION HOLD: waited \d+ms for host stall probe before starting adm-w1/)
      } finally {
        normalProbe.stop()
      }

      let aborted = false
      const releaseAbort: Array<() => void> = []
      const abortProbe = createStallProbe({
        intervalMs: 25,
        thresholdMs: 40,
        spawnProbe: async () => {
          if (releaseAbort.length === 0) {
            await new Promise<void>((done) => {
              releaseAbort.push(done)
            })
          }
        },
      })
      abortProbe.start()
      try {
        await wait(80)
        assert.equal(abortProbe.isStalled(), true)
        const heldPromise = awaitLaneAdmission(abortProbe, () => aborted, 60_000)
        await wait(25)
        aborted = true
        abortProbe.stop()
        const admission = await heldPromise
        assert.equal(admission.aborted, true)
      } finally {
        abortProbe.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stall probe never overlaps itself, records a fake stall, holds admission within bound, and parity accepts new fields', async () => {
    let activeProbes = 0
    let maxConcurrentProbes = 0
    const releaseWaiters: Array<() => void> = []
    let calls = 0

    const probe = createStallProbe({
      intervalMs: 25,
      thresholdMs: 50,
      spawnProbe: async () => {
        calls += 1
        activeProbes += 1
        maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes)
        try {
          if (calls === 1) {
            await new Promise<void>((done) => {
              releaseWaiters.push(done)
            })
          }
        } finally {
          activeProbes -= 1
        }
      },
    })

    const beforeStall = Date.now()
    probe.start()
    try {
      await wait(90)
      assert.equal(maxConcurrentProbes, 1)
      assert.equal(probe.isStalled(), true)

      const heldCap = await probe.waitForAdmission(60)
      assert.equal(heldCap >= 40 && heldCap < 400, true, `Expected bounded admission hold, got ${heldCap}ms`)

      const heldUntilReleasePromise = probe.waitForAdmission(5_000)
      await wait(30)
      for (const done of releaseWaiters) {
        done()
      }
      const heldUntilRelease = await heldUntilReleasePromise
      assert.equal(heldUntilRelease < 500, true)
      await wait(40)
      assert.equal(probe.isStalled(), false)
      assert.equal(maxConcurrentProbes, 1)
      const intervals = probe.intervals()
      assert.equal(intervals.length, 1)
      assert.equal(probe.overlaps(beforeStall, Date.now()), true)
      assert.equal(probe.overlaps(0, 1), false)
    } finally {
      probe.stop()
    }

    const mapped = ['app-shell']
    const planned = buildRoundPlan('c5-parity', mapped).filter((item) => item.recipe === 'app-shell')
    const planItem = planned[0]
    assert.ok(planItem !== undefined)
    const parity = evaluateRoundParity({
      mappedRecipes: mapped,
      plannedRuns: planned,
      gates: [],
      unitPasses: [],
      live: null,
      packageBuild: null,
      ledger: [
        {
          run: planItem.runId,
          recipe: planItem.recipe,
          variant: planItem.variant,
          phase: planItem.phase,
          lane: planItem.lane,
          result: 'Verified',
          reason: '',
          durationMs: 1_200,
          doctorPassed: true,
          evidenceExists: true,
          cleanupClean: true,
          logFileExists: true,
          buildTreeMatch: true,
          hostStall: true,
          spawns: 14,
          loadAvg1m: 2.35,
          logFile: '/tmp/w1.log',
          time: new Date().toISOString(),
        },
      ],
      leftovers: {
        scratchRemaining: [],
        roundProcesses: [],
        containers: [],
        roundListeners: [],
        auditErrors: [],
        checkedPorts: 0,
        checkedPids: 0,
      },
      stamps: {
        startCommit: 'abc',
        startTree: '123',
        endCommit: 'abc',
        endTree: '123',
        startCodeTree: '123',
        endCodeTree: '123',
        startStatus: '',
        endStatus: '',
        prodDiffFiles: [],
        prodDiffError: null,
        runBuildTreeMismatches: [],
      },
      execution: {
        fullRound: false,
        partialReasons: ['selected scope'],
        flagsSummary: '--only app-shell',
        concurrency: { web: 6, ledger: 3, electron: 2 },
      },
      enforceNoProdDiff: true,
      skipGateChecks: true,
    })
    assert.equal(parity.verdict, 'PARTIAL')
    assert.deepEqual(parity.failures, [])
  })

  it('surfaces a packaged-smoke Tor retry from smoke.json (pass or fail) with a short retryNote pointer and gives packaged-smoke a 270s watchdog', () => {
    assert.equal(watchdogTimeoutFor('packaged-smoke'), 270_000)

    const retryState: RunRetryState = { retried: false }
    applySmokeJsonToRetryState(
      {
        status: 'pass',
        cleanedUp: true,
        steps: [{ detail: '0 survivors, 0 open ports' }],
        torRetried: true,
        torDiagnostics: 'attempt 1 (120.0s): state=failed | attempt 2 (9.2s): state=ready',
      },
      retryState,
      '/evidence/w16/smoke.json',
    )
    assert.equal(retryState.retried, true)
    assert.equal(retryState.retryNote, 'tor bootstrap retry (pass; see /evidence/w16/smoke.json)')

    const failedDir = mkdtempSync(join(tmpdir(), 'bcc-smoke-fail-retry-'))
    try {
      const smokePath = join(failedDir, 'smoke.json')
      writeFileSync(
        smokePath,
        JSON.stringify({
          status: 'fail',
          cleanedUp: true,
          steps: [{ detail: '5. Bundled Tor startup failed' }],
          torRetried: true,
          torDiagnostics: 'attempt 1 (120.0s): state=failed | attempt 2 (60.0s): state=failed',
        }),
      )
      const failedRetryState: RunRetryState = { retried: false }
      const loaded = applySmokeJsonFileToRetryState(smokePath, failedRetryState)
      assert.equal(loaded?.status, 'fail')
      assert.equal(failedRetryState.retried, true)
      assert.equal(failedRetryState.retryNote, `tor bootstrap retry (fail; see ${smokePath})`)
    } finally {
      rmSync(failedDir, { recursive: true, force: true })
    }

    const cleanState: RunRetryState = { retried: false }
    applySmokeJsonToRetryState(
      {
        status: 'pass',
        cleanedUp: true,
        steps: [{ detail: '0 survivors, 0 open ports' }],
        torRetried: false,
        torDiagnostics: 'attempt 1 (8.4s): state=ready',
      },
      cleanState,
    )
    assert.equal(cleanState.retried, false)
    assert.equal(cleanState.retryNote, undefined)
  })

  it('pre-bundles all 9 helpers with structural import.meta guard and bundled trezor-image/ledger-bridge file reads', async () => {
    assert.equal(resolveRepoRoot(REPO_ROOT, join(REPO_ROOT, 'verify-output', '.helpers', 'stamp-1')), REPO_ROOT)
    assert.equal(resolveRepoRoot(undefined, join(REPO_ROOT, 'tools', 'verify')), REPO_ROOT)

    const stamp = `c7-unit-${Math.random().toString(36).slice(2, 10)}`
    const expectedDir = helperBundleDirForStamp(stamp)
    const helpersRoot = join(REPO_ROOT, 'verify-output', '.helpers')
    const tempDir = mkdtempSync(join(tmpdir(), 'bcc-c7-bundle-'))
    try {
      const built = await ensureHelperBundles(stamp)
      assert.equal(built.bundleDir, expectedDir)
      assert.equal(built.hit, false)
      for (const cmd of BUNDLED_HELPER_COMMANDS) {
        const bundleFile = join(expectedDir, `${cmd}.mjs`)
        assert.equal(existsSync(bundleFile), true, `Missing ${cmd}.mjs`)
        const unexpected = findUnexpectedBundleImportMeta(readFileSync(bundleFile, 'utf8'))
        assert.deepEqual(unexpected, [], `Unexpected import.meta in ${cmd}.mjs: ${unexpected.join('; ')}`)
      }

      const cached = await ensureHelperBundles(stamp)
      assert.equal(cached.bundleDir, expectedDir)
      assert.equal(cached.hit, true)

      const probeEntry = join(tempDir, 'bundle-probe.ts')
      const probeOut = join(tempDir, 'bundle-probe.mjs')
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(tempDir, 'node_modules'))
      writeFileSync(
        probeEntry,
        [
          `import { trezorRuntimeImageTag } from ${JSON.stringify(join(REPO_ROOT, 'tools/verify/emulators/trezor-image.ts'))}`,
          `import { bundleShim } from ${JSON.stringify(join(REPO_ROOT, 'tools/verify/emulators/ledger-bridge.ts'))}`,
          'const tag = trezorRuntimeImageTag()',
          'const shim = await bundleShim()',
          'process.stdout.write(JSON.stringify({ tag, shimLen: shim.length }))',
        ].join('\n'),
      )
      const probeBuild = await runAsync(
        join(REPO_ROOT, 'node_modules/.bin/esbuild'),
        [
          probeEntry,
          '--bundle',
          '--platform=node',
          '--format=esm',
          '--target=node22',
          '--tsconfig=tools/verify/tsconfig.json',
          `--banner:js=${HELPER_ESM_BANNER}`,
          '--external:esbuild',
          `--outfile=${probeOut}`,
        ],
        { cwd: REPO_ROOT, env: ChildEnv.with(), timeoutMs: 30_000 },
      )
      assert.equal(probeBuild.code, 0, probeBuild.stderr)
      const probeRun = await runAsync(process.execPath, [probeOut], {
        cwd: tempDir,
        env: ChildEnv.with({ BCC_VERIFY_REPO_ROOT: REPO_ROOT }),
        timeoutMs: 30_000,
      })
      assert.equal(probeRun.code, 0, probeRun.stderr)
      const probePayload = parseUnknown(
        z.object({ tag: z.string(), shimLen: z.number().int().positive() }),
        JSON.parse(probeRun.stdout),
      )
      if (probePayload.isErr()) {
        assert.fail(`Unexpected probe payload: ${probeRun.stdout}`)
      }
      assert.equal(probePayload.unwrap().tag, trezorRuntimeImageTag())
    } finally {
      rmSync(join(helpersRoot, `.lock-${stamp}.mutex.sqlite`), { force: true })
      rmSync(expectedDir, { recursive: true, force: true })
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 120_000)

  it('handles concurrent cold helper builds and concurrent invalid-target repairs under per-stamp lock', async () => {
    const concurrentStamp = `c7-race-${Math.random().toString(36).slice(2, 10)}`
    const repairStamp = `c7-repair-${Math.random().toString(36).slice(2, 10)}`
    const concurrentDir = helperBundleDirForStamp(concurrentStamp)
    const repairDir = helperBundleDirForStamp(repairStamp)
    const helpersRoot = join(REPO_ROOT, 'verify-output', '.helpers')
    try {
      const [raceA, raceB] = await Promise.all([
        ensureHelperBundles(concurrentStamp),
        ensureHelperBundles(concurrentStamp),
      ])
      assert.equal(raceA.bundleDir, concurrentDir)
      assert.equal(raceB.bundleDir, concurrentDir)
      assert.equal(raceA.hit !== raceB.hit, true)
      assert.equal(
        readdirSync(helpersRoot).some((entry) => entry.startsWith(`.staging-${concurrentStamp}-`)),
        false,
      )

      mkdirSync(repairDir, { recursive: true })
      writeFileSync(join(repairDir, '.ready.json'), '{not-valid-json')
      const [repairA, repairB] = await Promise.all([ensureHelperBundles(repairStamp), ensureHelperBundles(repairStamp)])
      assert.equal(repairA.bundleDir, repairDir)
      assert.equal(repairB.bundleDir, repairDir)
      assert.equal(repairA.hit !== repairB.hit, true)
      for (const cmd of BUNDLED_HELPER_COMMANDS) {
        assert.equal(existsSync(join(repairDir, `${cmd}.mjs`)), true, `Repaired bundle missing ${cmd}.mjs`)
      }
      assert.equal(
        readdirSync(helpersRoot).some((entry) => entry.startsWith(`.staging-${repairStamp}-`)),
        false,
      )
    } finally {
      for (const s of [concurrentStamp, repairStamp]) {
        rmSync(join(helpersRoot, `.lock-${s}.mutex.sqlite`), { force: true })
      }
      rmSync(concurrentDir, { recursive: true, force: true })
      rmSync(repairDir, { recursive: true, force: true })
    }
  }, 120_000)

  it('prunes only stale helper bundles and staging dirs while refreshing mtime on cache hit so reused aged bundles survive', async () => {
    const agedStamp = `c7-aged-${Math.random().toString(36).slice(2, 10)}`
    const otherStamp = `c7-other-${Math.random().toString(36).slice(2, 10)}`
    const activeOtherStamp = `c7-active-${Math.random().toString(36).slice(2, 10)}`
    const staleStamp = `c7-stale-${Math.random().toString(36).slice(2, 10)}`
    const agedDir = helperBundleDirForStamp(agedStamp)
    const helpersRoot = join(REPO_ROOT, 'verify-output', '.helpers')
    const tempDir = mkdtempSync(join(tmpdir(), 'bcc-c7-prune-'))
    try {
      const built = await ensureHelperBundles(agedStamp)
      assert.equal(built.hit, false)
      const oldDate = new Date(Date.now() - 48 * 60 * 60_000)
      utimesSync(join(agedDir, '.ready.json'), oldDate, oldDate)
      utimesSync(agedDir, oldDate, oldDate)

      const reused = await ensureHelperBundles(agedStamp)
      assert.equal(reused.hit, true)
      pruneStaleHelperBundles(otherStamp, { staleBundleMs: 24 * 60 * 60_000 })
      assert.equal(existsSync(agedDir), true, 'Reused aged bundle must survive pruning by another stamp')

      const pruneRoot = join(tempDir, 'prune-repo')
      const pruneHelpers = join(pruneRoot, 'verify-output', '.helpers')
      mkdirSync(join(pruneHelpers, otherStamp), { recursive: true })
      mkdirSync(join(pruneHelpers, activeOtherStamp), { recursive: true })
      mkdirSync(join(pruneHelpers, staleStamp), { recursive: true })
      mkdirSync(join(pruneHelpers, '.staging-old-1'), { recursive: true })
      mkdirSync(join(pruneHelpers, '.staging-fresh-1'), { recursive: true })
      const nowMs = Date.now()
      const staleDate = new Date(nowMs - 25 * 60 * 60_000)
      const staleStagingDate = new Date(nowMs - 10 * 60_000)
      utimesSync(join(pruneHelpers, staleStamp), staleDate, staleDate)
      utimesSync(join(pruneHelpers, '.staging-old-1'), staleStagingDate, staleStagingDate)
      const prunedCount = pruneStaleHelperBundles(otherStamp, {
        repoRoot: pruneRoot,
        staleStagingMs: 5 * 60_000,
        staleBundleMs: 24 * 60 * 60_000,
        nowMs,
      })
      assert.equal(prunedCount, 2)
      assert.equal(existsSync(join(pruneHelpers, otherStamp)), true)
      assert.equal(existsSync(join(pruneHelpers, activeOtherStamp)), true)
      assert.equal(existsSync(join(pruneHelpers, '.staging-fresh-1')), true)
      assert.equal(existsSync(join(pruneHelpers, staleStamp)), false)
      assert.equal(existsSync(join(pruneHelpers, '.staging-old-1')), false)
    } finally {
      rmSync(join(helpersRoot, `.lock-${agedStamp}.mutex.sqlite`), { force: true })
      rmSync(agedDir, { recursive: true, force: true })
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 120_000)

  it('enforces stamp-checked helper bundle selection on manual stale exports, nested helper calls, and tsx fallback', async () => {
    const stamp = `c7-select-${Math.random().toString(36).slice(2, 10)}`
    const expectedDir = helperBundleDirForStamp(stamp)
    const helpersRoot = join(REPO_ROOT, 'verify-output', '.helpers')
    const tempDir = mkdtempSync(join(tmpdir(), 'bcc-c7-select-'))
    try {
      await ensureHelperBundles(stamp)

      const absentRun = `c7-absent-${Math.random().toString(36).slice(2, 8)}`
      const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
        ['doctor', ['doctor', '--run', absentRun]],
        ['emulator', ['emulator', 'status', '--run', absentRun]],
        ['launch', ['launch', '--unknown-flag-for-c7-test']],
      ]

      for (const [label, args] of cases) {
        const tsxRes = await runAsync(HELPER_BIN, [...args], {
          cwd: REPO_ROOT,
          env: verifyHelperEnv({
            TMPDIR: tempDir,
            BCC_VERIFY_HELPER_BUNDLE_DIR: '',
            BCC_VERIFY_HELPER_BUNDLE_STAMP: '',
          }),
          timeoutMs: 30_000,
        })
        const bundleRes = await runAsync(HELPER_BIN, [...args], {
          cwd: REPO_ROOT,
          env: verifyHelperEnv({
            TMPDIR: tempDir,
            BCC_VERIFY_HELPER_BUNDLE_DIR: expectedDir,
            BCC_VERIFY_HELPER_BUNDLE_STAMP: stamp,
          }),
          timeoutMs: 30_000,
        })
        assert.equal(bundleRes.code, tsxRes.code, `${label} exit code mismatch`)
        assert.equal(bundleRes.stdout, tsxRes.stdout, `${label} stdout mismatch`)
        assert.equal(bundleRes.stderr, tsxRes.stderr, `${label} stderr mismatch`)
      }

      const poisonedStamp = 'poisoned-stamp'
      const poisonedDir = join(tempDir, poisonedStamp)
      mkdirSync(poisonedDir, { recursive: true })
      writeFileSync(join(poisonedDir, 'doctor.mjs'), 'process.exit(99)\n')
      writeFileSync(join(poisonedDir, '.ready.json'), JSON.stringify({ stamp: poisonedStamp }, null, 2))

      const directTsxRes = await runAsync(HELPER_BIN, ['doctor', '--run', absentRun], {
        cwd: REPO_ROOT,
        env: verifyHelperEnv({ TMPDIR: tempDir }),
        timeoutMs: 30_000,
      })
      const staleExportRes = await runAsync(HELPER_BIN, ['doctor', '--run', absentRun], {
        cwd: REPO_ROOT,
        env: verifyHelperEnv({ TMPDIR: tempDir, BCC_VERIFY_HELPER_BUNDLE_DIR: poisonedDir }),
        timeoutMs: 30_000,
      })
      assert.equal(staleExportRes.code, directTsxRes.code)
      assert.equal(staleExportRes.stdout, directTsxRes.stdout)
      assert.equal(staleExportRes.stderr, directTsxRes.stderr)

      const wrongStampRes = await runAsync(HELPER_BIN, ['doctor', '--run', absentRun], {
        cwd: REPO_ROOT,
        env: verifyHelperEnv({
          TMPDIR: tempDir,
          BCC_VERIFY_HELPER_BUNDLE_DIR: poisonedDir,
          BCC_VERIFY_HELPER_BUNDLE_STAMP: 'other-stamp',
        }),
        timeoutMs: 30_000,
      })
      assert.equal(wrongStampRes.code, directTsxRes.code)
      assert.equal(wrongStampRes.stdout, directTsxRes.stdout)
      assert.equal(wrongStampRes.stderr, directTsxRes.stderr)

      const fallbackRes = await runAsync(HELPER_BIN, ['doctor', '--run', absentRun], {
        cwd: REPO_ROOT,
        env: verifyHelperEnv({
          TMPDIR: tempDir,
          BCC_VERIFY_HELPER_BUNDLE_DIR: join(tempDir, 'nonexistent-bundle-dir'),
          BCC_VERIFY_HELPER_BUNDLE_STAMP: 'nonexistent-bundle-dir',
        }),
        timeoutMs: 30_000,
      })
      assert.equal(fallbackRes.code, directTsxRes.code)
      assert.equal(fallbackRes.stdout, directTsxRes.stdout)
      assert.equal(fallbackRes.stderr, directTsxRes.stderr)

      const nestedEntry = join(tempDir, 'nested-probe.ts')
      const nestedOut = join(tempDir, 'nested-probe.mjs')
      writeFileSync(
        nestedEntry,
        [
          `import { verifyCliHelperEnv, runAsync } from ${JSON.stringify(join(REPO_ROOT, 'tools/verify/process.ts'))}`,
          `const env = verifyCliHelperEnv({ TMPDIR: ${JSON.stringify(tempDir)} })`,
          `const child = await runAsync(${JSON.stringify(HELPER_BIN)}, ['doctor', '--run', ${JSON.stringify(absentRun)}], { cwd: ${JSON.stringify(REPO_ROOT)}, env, timeoutMs: 30_000 })`,
          'process.stdout.write(JSON.stringify({ dir: env.vars.BCC_VERIFY_HELPER_BUNDLE_DIR ?? null, stamp: env.vars.BCC_VERIFY_HELPER_BUNDLE_STAMP ?? null, code: child.code, stderr: child.stderr }))',
        ].join('\n'),
      )
      const nestedBuild = await runAsync(
        join(REPO_ROOT, 'node_modules/.bin/esbuild'),
        [
          nestedEntry,
          '--bundle',
          '--platform=node',
          '--format=esm',
          '--target=node22',
          '--tsconfig=tools/verify/tsconfig.json',
          `--banner:js=${HELPER_ESM_BANNER}`,
          `--outfile=${nestedOut}`,
        ],
        { cwd: REPO_ROOT, env: ChildEnv.with(), timeoutMs: 30_000 },
      )
      assert.equal(nestedBuild.code, 0, nestedBuild.stderr)
      const nestedRun = await runAsync(process.execPath, [nestedOut], {
        cwd: tempDir,
        env: ChildEnv.with({
          BCC_VERIFY_REPO_ROOT: REPO_ROOT,
          BCC_VERIFY_HELPER_BUNDLE_DIR: expectedDir,
          BCC_VERIFY_HELPER_BUNDLE_STAMP: stamp,
        }),
        timeoutMs: 30_000,
      })
      assert.equal(nestedRun.code, 0, nestedRun.stderr)
      const nestedPayload = parseUnknown(
        z.object({
          dir: z.string().nullable(),
          stamp: z.string().nullable(),
          code: z.number().nullable(),
          stderr: z.string(),
        }),
        JSON.parse(nestedRun.stdout),
      )
      if (nestedPayload.isErr()) {
        assert.fail(`Unexpected nested payload: ${nestedRun.stdout}`)
      }
      assert.equal(nestedPayload.unwrap().dir, expectedDir)
      assert.equal(nestedPayload.unwrap().stamp, stamp)
      assert.equal(nestedPayload.unwrap().code, directTsxRes.code)
      assert.equal(nestedPayload.unwrap().stderr, directTsxRes.stderr)
    } finally {
      rmSync(join(helpersRoot, `.lock-${stamp}.mutex.sqlite`), { force: true })
      rmSync(expectedDir, { recursive: true, force: true })
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 120_000)

  it('ensurePackagingDependencies installs missing prefixes, reuses matching lock stamps, reinstalls on lockfile change, and fails naming the failing prefix', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bcc-pkg-deps-'))
    const repoRoot = join(tempDir, 'repo')
    const outDir = join(tempDir, 'out')
    try {
      for (const prefix of PACKAGING_DEP_PREFIXES) {
        mkdirSync(join(repoRoot, prefix), { recursive: true })
        writeFileSync(join(repoRoot, prefix, 'package-lock.json'), `{"name":"${prefix}","lockfileVersion":3}\n`)
      }

      const calls1: string[] = []
      const first = await ensurePackagingDependencies({
        repoRoot,
        outDir,
        runInstall: async (prefix) => {
          calls1.push(prefix)
          mkdirSync(join(repoRoot, prefix, 'node_modules'), { recursive: true })
          return { code: 0, timedOut: false }
        },
      })
      assert.deepEqual(calls1, ['desktop', 'start9', 'start9/runtime'])
      assert.deepEqual(first.installed, ['desktop', 'start9', 'start9/runtime'])
      assert.deepEqual(first.reused, [])
      for (const prefix of PACKAGING_DEP_PREFIXES) {
        assert.equal(existsSync(join(repoRoot, prefix, 'node_modules', PACKAGING_LOCK_STAMP_NAME)), true)
      }

      // Second run with unchanged lockfiles skips every prefix.
      const calls2: string[] = []
      const second = await ensurePackagingDependencies({
        repoRoot,
        outDir,
        runInstall: async (prefix) => {
          calls2.push(prefix)
          return { code: 0, timedOut: false }
        },
      })
      assert.deepEqual(calls2, [])
      assert.deepEqual(second.installed, [])
      assert.deepEqual(second.reused, ['desktop', 'start9', 'start9/runtime'])

      // Updating start9/package-lock.json reinstalls only start9.
      writeFileSync(join(repoRoot, 'start9', 'package-lock.json'), '{"name":"start9","lockfileVersion":3,"v":2}\n')
      const calls3: string[] = []
      const third = await ensurePackagingDependencies({
        repoRoot,
        outDir,
        runInstall: async (prefix) => {
          calls3.push(prefix)
          mkdirSync(join(repoRoot, prefix, 'node_modules'), { recursive: true })
          return { code: 0, timedOut: false }
        },
      })
      assert.deepEqual(calls3, ['start9'])
      assert.deepEqual(third.installed, ['start9'])
      assert.deepEqual(third.reused, ['desktop', 'start9/runtime'])

      // A failing install throws with the failing prefix name and stops before later prefixes.
      rmSync(join(repoRoot, 'start9', 'node_modules'), { recursive: true, force: true })
      rmSync(join(repoRoot, 'start9/runtime', 'node_modules'), { recursive: true, force: true })
      const calls4: string[] = []
      await assert.rejects(async () => {
        await ensurePackagingDependencies({
          repoRoot,
          outDir,
          runInstall: async (prefix) => {
            calls4.push(prefix)
            return { code: 1, timedOut: false }
          },
        })
      }, /Packaging dependency install failed for start9 \(exit 1;/)
      assert.deepEqual(calls4, ['start9'])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('runPhase1aGates completes packaging dependency install before starting lint or other phase 1a gates', async () => {
    const events: string[] = []
    const fakeGate = (name: GateOutcome['name']): GateOutcome => ({
      name,
      command: name,
      exitCode: 0,
      durationMs: 1,
      logFile: `${name}.log`,
      startedAt: '2026-12-03T00:00:00.000Z',
      finishedAt: '2026-12-03T00:00:00.001Z',
    })

    const result = await runPhase1aGates({
      ensureDeps: async () => {
        events.push('deps:start')
        await wait(15)
        events.push('deps:done')
      },
      runFormat: async () => {
        events.push('gate:format')
        return fakeGate('format')
      },
      runOxlint: async () => {
        events.push('gate:oxlint')
        return fakeGate('oxlint')
      },
      runLint: async () => {
        events.push('gate:lint')
        return fakeGate('lint')
      },
      runCheck: async () => {
        events.push('gate:check')
        return fakeGate('check')
      },
      runRoutes: async () => {
        events.push('gate:routes')
        return fakeGate('routes')
      },
      warmWebCache: async () => {
        events.push('warm-web')
      },
      prepareHelpers: async () => {
        events.push('prepare-helpers')
      },
    })
    assert.ok(result !== null)
    const depsDoneIdx = events.indexOf('deps:done')
    assert.equal(events[0], 'deps:start')
    assert.equal(depsDoneIdx, 1)
    assert.ok(events.indexOf('gate:lint') > depsDoneIdx, `lint must start after deps:done: ${events.join(', ')}`)
    assert.ok(events.indexOf('gate:format') > depsDoneIdx)
    assert.ok(events.indexOf('gate:oxlint') > depsDoneIdx)
    assert.ok(events.indexOf('gate:check') > depsDoneIdx)
    assert.ok(events.indexOf('gate:routes') > depsDoneIdx)

    // If dependency install fails, lint and other phase 1a gates must never start.
    const startedAfterFailure: string[] = []
    await assert.rejects(async () => {
      await runPhase1aGates({
        ensureDeps: async () => {
          throw new Error('Packaging dependency install failed for start9 (exit 1; see packaging-deps.log)')
        },
        runFormat: async () => {
          startedAfterFailure.push('format')
          return fakeGate('format')
        },
        runOxlint: async () => {
          startedAfterFailure.push('oxlint')
          return fakeGate('oxlint')
        },
        runLint: async () => {
          startedAfterFailure.push('lint')
          return fakeGate('lint')
        },
        runCheck: async () => {
          startedAfterFailure.push('check')
          return fakeGate('check')
        },
        runRoutes: async () => {
          startedAfterFailure.push('routes')
          return fakeGate('routes')
        },
        warmWebCache: async () => {
          startedAfterFailure.push('warm-web')
        },
        prepareHelpers: async () => {
          startedAfterFailure.push('prepare-helpers')
        },
      })
    }, /Packaging dependency install failed for start9/)
    assert.deepEqual(startedAfterFailure, [])
  })

  it('computes globalJourneySlotsFor across host CPU counts to cap total Phase 4 concurrency', () => {
    assert.equal(globalJourneySlotsFor(4), 2)
    assert.equal(globalJourneySlotsFor(8), 4)
    assert.equal(globalJourneySlotsFor(10), 5)
    assert.equal(globalJourneySlotsFor(12), 6)
    assert.equal(globalJourneySlotsFor(16), 6)
  })
})
