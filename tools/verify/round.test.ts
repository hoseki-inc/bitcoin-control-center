import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { describe, it } from 'vitest'
import { z } from 'zod'
import { tryAcquireLock } from './lock'
import { ChildEnv, runAsync, runCommand, runCommandResult, spawnDetached, verifyHelperEnv } from './process'
import {
  HELPER_BIN,
  portfolioAllTimeMonthlyAvg,
  portfolioOneYearChangeRegex,
  statementDefaultOpeningDate,
} from './round-drivers/context'
import { waitForDeviceState } from './round-drivers/recipes-ledger'
import {
  MANUAL_CLI_TRANSCRIPT_RECIPES,
  REQUIRED_GATES,
  buildRoundPlan,
  evaluateRoundParity,
  loadMappedRecipeIds,
} from './round-parity'
import {
  type ContainerListResult,
  RoundUsageError,
  auditGlobalLeftovers,
  auditPerRunCleanup,
  captureRunResourcesInto,
  cleanupRunForAbort,
  createDockerAuditPolicy,
  createLiveStageState,
  createTrackedRunResources,
  extractTestTimeouts,
  formatDuration,
  readScopedProdDiff,
  roundLockPaths,
  runVerificationRound,
  shouldWarmWebBuildCache,
  teardownLiveStage,
  withWatchdog,
} from './round-runner'
import {
  REPO_ROOT,
  type RecordedProcess,
  boundPort,
  cleanupRunResources,
  clearPersistedContainerJournals,
  containerJournalObservationPath,
  isOurProcess,
  processIdentity,
  processStartTime,
  roundTreeStamp,
  runPaths,
  stopProcess,
  stopRecordedGroups,
  wait,
  withRunLock,
  writeJson,
} from './run'

interface CapturedProcess {
  value: RecordedProcess | null
}

describe('round-runner helpers', () => {
  it('formats durations consistently in seconds and minutes', () => {
    assert.equal(formatDuration(4500), '4.5s')
    assert.equal(formatDuration(125_400), '2m 5.4s')
  })

  it('skips web build cache warming when only electron runs are selected', () => {
    const planned = buildRoundPlan('warm-check', loadMappedRecipeIds())
    const electronOnly = planned.filter((item) => item.lane === 'electron')
    const desktopShellOnly = planned.filter((item) => item.recipe === 'desktop-shell')
    const webOnly = planned.filter((item) => item.lane === 'web')
    const ledgerOnly = planned.filter((item) => item.lane === 'ledger')
    assert.equal(shouldWarmWebBuildCache(electronOnly), false)
    assert.equal(shouldWarmWebBuildCache(desktopShellOnly), false)
    assert.equal(shouldWarmWebBuildCache([]), false)
    assert.equal(shouldWarmWebBuildCache(webOnly), true)
    assert.equal(shouldWarmWebBuildCache(ledgerOnly), true)
    assert.equal(shouldWarmWebBuildCache(planned), true)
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
      runCommand('git', ['init', '-b', 'main'], { cwd: repo, env })
      mkdirSync(join(repo, '.agents/skills/verify-control-center/features'), { recursive: true })
      mkdirSync(join(repo, 'apps/control-center'), { recursive: true })
      writeFileSync(join(repo, '.agents/skills/verify-control-center/features/app-shell.md'), 'v1\n')
      writeFileSync(join(repo, 'apps/control-center/index.ts'), 'export const x = 1\n')
      runCommand('git', ['add', '.'], { cwd: repo, env })
      runCommand('git', ['commit', '-m', 'init'], { cwd: repo, env })
      runCommand('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repo, env })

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
      const audit = auditGlobalLeftovers(prefix, new Set([runId]), new Set(), new Set([sleeperPid]))
      assert.equal(audit.scratchRemaining.includes(runDir), true)
      assert.equal(
        audit.roundProcesses.some((line) => line.includes(`PID ${sleeperPid}`)),
        true,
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

  it('populates errorCode on runCommandResult and enforces the narrow darwin Docker-absent matrix', () => {
    const missingBin = runCommandResult('bcc-nonexistent-binary-for-enoent-test', [], { env: ChildEnv.with() })
    assert.equal(missingBin.errorCode, 'ENOENT')
    assert.equal(missingBin.status, null)

    const planned = buildRoundPlan('docker-matrix', loadMappedRecipeIds())
    const electronOnly = planned.filter((item) => item.lane === 'electron')
    const ledgerIncluded = planned.filter((item) => item.lane === 'electron' || item.recipe === 'add-ledger')
    const enoentList = (): ContainerListResult => ({
      containers: [],
      error: 'docker ps failed (status=null): spawnSync docker ENOENT',
      errorCode: 'ENOENT',
      exitCode: null,
    })
    const deadDaemonList = (): ContainerListResult => ({
      containers: [],
      error: 'docker ps failed (status=1): Cannot connect to the Docker daemon',
      errorCode: null,
      exitCode: 1,
    })
    const workingDockerList = (): ContainerListResult => ({
      containers: [],
      error: null,
      errorCode: null,
      exitCode: 0,
    })

    const runId = `docker-matrix-${Math.random().toString(36).slice(2, 8)}`
    const paths = runPaths(runId)

    const darwinElectronPolicy = createDockerAuditPolicy({
      fullRound: false,
      willRunLive: false,
      selectedPlanned: electronOnly,
      platform: 'darwin',
    })
    assert.equal(darwinElectronPolicy.allowDockerAbsent, true)
    const case1PerRun = auditPerRunCleanup(
      runId,
      [],
      [],
      [],
      {},
      {
        dockerAuditPolicy: darwinElectronPolicy,
        listContainers: enoentList,
      },
    )
    assert.equal(case1PerRun.clean, true, case1PerRun.detail)
    assert.equal(case1PerRun.dockerAudit, 'not-applicable-no-docker')
    assert.match(case1PerRun.detail, /docker_audit=not-applicable-no-docker errors=\[\]$/)
    const case1Global = auditGlobalLeftovers('docker-matrix', new Set(), new Set(), new Set(), {
      dockerAuditPolicy: darwinElectronPolicy,
      listContainers: enoentList,
    })
    assert.equal(case1Global.auditErrors.length, 0)
    assert.equal(case1Global.dockerAudit, 'not-applicable-no-docker')

    const case2Policy = createDockerAuditPolicy({
      fullRound: false,
      willRunLive: false,
      selectedPlanned: electronOnly,
      platform: 'darwin',
    })
    const case2PerRun = auditPerRunCleanup(
      runId,
      [],
      [],
      [],
      {},
      {
        dockerAuditPolicy: case2Policy,
        listContainers: deadDaemonList,
      },
    )
    assert.equal(case2PerRun.clean, false)
    assert.equal(case2PerRun.dockerAudit, 'checked')
    assert.equal(case2PerRun.errors.length, 1)

    const case3LedgerPolicy = createDockerAuditPolicy({
      fullRound: false,
      willRunLive: false,
      selectedPlanned: ledgerIncluded,
      platform: 'darwin',
    })
    assert.equal(case3LedgerPolicy.allowDockerAbsent, false)
    const case3Ledger = auditPerRunCleanup(
      runId,
      [],
      [],
      [],
      {},
      {
        dockerAuditPolicy: case3LedgerPolicy,
        listContainers: enoentList,
      },
    )
    assert.equal(case3Ledger.clean, false)
    assert.equal(case3Ledger.errors.length, 1)

    const case3LivePolicy = createDockerAuditPolicy({
      fullRound: false,
      willRunLive: true,
      selectedPlanned: electronOnly,
      platform: 'darwin',
    })
    assert.equal(case3LivePolicy.allowDockerAbsent, false)
    const case3Live = auditGlobalLeftovers('docker-matrix', new Set(), new Set(), new Set(), {
      dockerAuditPolicy: case3LivePolicy,
      listContainers: enoentList,
    })
    assert.equal(case3Live.auditErrors.length, 1)

    const case4FullPolicy = createDockerAuditPolicy({
      fullRound: true,
      willRunLive: false,
      selectedPlanned: electronOnly,
      platform: 'darwin',
    })
    assert.equal(case4FullPolicy.allowDockerAbsent, false)
    const case4Full = auditGlobalLeftovers('docker-matrix', new Set(), new Set(), new Set(), {
      dockerAuditPolicy: case4FullPolicy,
      listContainers: enoentList,
    })
    assert.equal(case4Full.auditErrors.length, 1)

    const case5LinuxPolicy = createDockerAuditPolicy({
      fullRound: false,
      willRunLive: false,
      selectedPlanned: electronOnly,
      platform: 'linux',
    })
    assert.equal(case5LinuxPolicy.allowDockerAbsent, false)
    const case5Linux = auditPerRunCleanup(
      runId,
      [],
      [],
      [],
      {},
      {
        dockerAuditPolicy: case5LinuxPolicy,
        listContainers: enoentList,
      },
    )
    assert.equal(case5Linux.clean, false)
    assert.equal(case5Linux.errors.length, 1)

    const journalCases: ReadonlyArray<{ label: string; write: () => void; expectError: boolean }> = [
      {
        label: 'populated containers.json',
        write: () => {
          writeFileSync(
            paths.containersFile,
            JSON.stringify([
              {
                name: 'ledger',
                containerId: 'a'.repeat(64),
                image: 'ghcr.io/ledgerhq/speculos:latest',
                startedAt: '2026-11-29T16:00:00.000Z',
                daemon: { daemonId: 'd1', endpoint: 'unix:///var/run/docker.sock', context: 'default' },
              },
            ]),
          )
        },
        expectError: false,
      },
      {
        label: 'malformed containers.json',
        write: () => {
          writeFileSync(paths.containersFile, '{not valid json')
        },
        expectError: true,
      },
      {
        label: 'dangling containers.json symlink',
        write: () => {
          symlinkSync(join(paths.runDir, 'missing-target.json'), paths.containersFile)
        },
        expectError: true,
      },
      {
        label: 'populated container-intents.json',
        write: () => {
          writeFileSync(
            paths.intentsFile,
            JSON.stringify([
              {
                name: 'ledger',
                containerName: `bcc-verify-${runId}-11111111`,
                image: 'ghcr.io/ledgerhq/speculos:latest',
                startedAt: '2026-11-29T16:00:00.000Z',
                daemon: { daemonId: 'd1', endpoint: 'unix:///var/run/docker.sock', context: 'default' },
              },
            ]),
          )
        },
        expectError: false,
      },
      {
        label: 'malformed container-intents.json',
        write: () => {
          writeFileSync(paths.intentsFile, '{not valid json')
        },
        expectError: true,
      },
      {
        label: 'populated run.json emulators',
        write: () => {
          writeFileSync(
            paths.stateFile,
            JSON.stringify({
              runId,
              launchedAt: '2026-11-29T16:00:00.000Z',
              fresh: true,
              build: { commit: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: false },
              url: 'http://127.0.0.1:41001',
              emulators: [
                {
                  device: 'ledger',
                  model: 'flex',
                  seed: 'primary',
                  containerId: 'a'.repeat(64),
                  daemon: { daemonId: 'd1', endpoint: 'unix:///var/run/docker.sock', context: 'default' },
                  apiPort: 15000,
                  healthUrl: 'http://127.0.0.1:15000/events',
                },
              ],
              sentinel: { name: 'sentinel', pid: 1001, startedAt: 't1', port: 41001 },
              fakes: { name: 'fakes', pid: 1002, startedAt: 't1', electrumPort: 41002, mempoolPort: 41003 },
            }),
          )
        },
        expectError: false,
      },
      {
        label: 'malformed run.json',
        write: () => {
          writeFileSync(paths.stateFile, '{not valid json')
        },
        expectError: true,
      },
    ]

    for (const journalCase of journalCases) {
      rmSync(paths.runDir, { recursive: true, force: true })
      clearPersistedContainerJournals(paths)
      mkdirSync(paths.runDir, { recursive: true })
      try {
        journalCase.write()
        const case6Policy = createDockerAuditPolicy({
          fullRound: false,
          willRunLive: false,
          selectedPlanned: electronOnly,
          platform: 'darwin',
        })
        const captured = createTrackedRunResources()
        captureRunResourcesInto(runId, captured, undefined, { dockerAuditPolicy: case6Policy })
        if (journalCase.expectError) {
          assert.equal(captured.journalObservation.errors.length > 0, true, journalCase.label)
        } else {
          assert.equal(captured.journalObservation.hadContainerActivity, true, journalCase.label)
        }
        rmSync(paths.runDir, { recursive: true, force: true })
        const case6Audit = auditPerRunCleanup(
          runId,
          [],
          [],
          [],
          {},
          {
            dockerAuditPolicy: case6Policy,
            listContainers: enoentList,
          },
        )
        assert.equal(case6Audit.clean, false, journalCase.label)
        assert.equal(case6Audit.errors.length > 0, true, journalCase.label)
      } finally {
        rmSync(paths.runDir, { recursive: true, force: true })
        clearPersistedContainerJournals(paths)
      }
    }

    rmSync(paths.runDir, { recursive: true, force: true })
    clearPersistedContainerJournals(paths)
    mkdirSync(paths.runDir, { recursive: true })
    try {
      const absentPolicy = createDockerAuditPolicy({
        fullRound: false,
        willRunLive: false,
        selectedPlanned: electronOnly,
        platform: 'darwin',
      })
      const absentCaptured = createTrackedRunResources()
      captureRunResourcesInto(runId, absentCaptured, undefined, {
        dockerAuditPolicy: absentPolicy,
      })
      assert.equal(absentCaptured.journalObservation.hadContainerActivity, false)
      assert.deepEqual(absentCaptured.journalObservation.errors, [])
      rmSync(paths.runDir, { recursive: true, force: true })
      const absentAudit = auditPerRunCleanup(
        runId,
        [],
        [],
        [],
        {},
        {
          dockerAuditPolicy: absentPolicy,
          listContainers: enoentList,
        },
      )
      assert.equal(absentAudit.clean, true)
      assert.equal(absentAudit.dockerAudit, 'not-applicable-no-docker')
    } finally {
      rmSync(paths.runDir, { recursive: true, force: true })
      clearPersistedContainerJournals(paths)
    }

    const case7Policy = createDockerAuditPolicy({
      fullRound: false,
      willRunLive: false,
      selectedPlanned: electronOnly,
      platform: 'darwin',
    })
    const firstCheck = auditPerRunCleanup(
      runId,
      [],
      [],
      [],
      {},
      {
        dockerAuditPolicy: case7Policy,
        listContainers: workingDockerList,
      },
    )
    assert.equal(firstCheck.clean, true)
    assert.equal(firstCheck.dockerAudit, 'checked')
    assert.equal(case7Policy.sawWorkingDocker, true)
    const disappearedCheck = auditPerRunCleanup(
      runId,
      [],
      [],
      [],
      {},
      {
        dockerAuditPolicy: case7Policy,
        listContainers: enoentList,
      },
    )
    assert.equal(disappearedCheck.clean, false)
    assert.equal(disappearedCheck.errors.length, 1)
  })

  it('persists pre-cleanup journal errors across helper-owned cleanup so ENOENT audits fail', async () => {
    const runId = `smoke-helper-cleanup-${Math.random().toString(36).slice(2, 8)}`
    const paths = runPaths(runId)
    const enoentList = (): ContainerListResult => ({
      containers: [],
      error: 'docker ps failed (status=null): spawnSync docker ENOENT',
      errorCode: 'ENOENT',
      exitCode: null,
    })
    const smokeOnly = buildRoundPlan('smoke-helper-cleanup', loadMappedRecipeIds()).filter(
      (item) => item.recipe === 'packaged-smoke',
    )
    rmSync(paths.runDir, { recursive: true, force: true })
    clearPersistedContainerJournals(paths)
    mkdirSync(paths.runDir, { recursive: true })
    try {
      writeFileSync(paths.processesFile, JSON.stringify([{ name: 'sentinel', pid: 999_991, startedAt: 't1' }]))
      writeFileSync(paths.stateFile, '{not valid json')

      const cleanupSummary = await cleanupRunResources(paths, {
        stopProcess: async () => ({ state: 'stopped' }),
        log: () => {},
      })
      assert.equal(cleanupSummary.ok, true)
      assert.equal(cleanupSummary.removedRunDir, true)
      assert.equal(existsSync(paths.runDir), false)

      const policy = createDockerAuditPolicy({
        fullRound: false,
        willRunLive: false,
        selectedPlanned: smokeOnly,
        platform: 'darwin',
      })
      const postCleanupTracked = createTrackedRunResources()
      captureRunResourcesInto(runId, postCleanupTracked, undefined, { dockerAuditPolicy: policy })
      assert.equal(postCleanupTracked.journalObservation.errors.length > 0, true)

      const perRunAudit = auditPerRunCleanup(
        runId,
        [],
        [],
        [],
        {},
        {
          dockerAuditPolicy: policy,
          listContainers: enoentList,
        },
      )
      assert.equal(perRunAudit.clean, false)
      assert.equal(perRunAudit.dockerAudit, 'checked')
      assert.equal(
        perRunAudit.errors.some((err) => err.includes('run.json does not parse')),
        true,
      )

      const globalAudit = auditGlobalLeftovers('smoke-helper-cleanup', new Set(), new Set(), new Set(), {
        dockerAuditPolicy: policy,
        listContainers: enoentList,
      })
      assert.equal(globalAudit.dockerAudit, 'checked')
      assert.equal(
        globalAudit.auditErrors.some((err) => err.includes('run.json does not parse')),
        true,
      )
    } finally {
      rmSync(paths.runDir, { recursive: true, force: true })
      clearPersistedContainerJournals(paths)
    }
  })

  it('merges observations recorded after the worker snapshot before per-run ENOENT audit', async () => {
    const runId = `late-worker-journal-${Math.random().toString(36).slice(2, 8)}`
    const paths = runPaths(runId)
    const enoentList = (): ContainerListResult => ({
      containers: [],
      error: 'docker ps failed (status=null): spawnSync docker ENOENT',
      errorCode: 'ENOENT',
      exitCode: null,
    })
    const electronOnly = buildRoundPlan('late-worker-journal', loadMappedRecipeIds()).filter(
      (item) => item.recipe === 'desktop-shell',
    )
    rmSync(paths.runDir, { recursive: true, force: true })
    clearPersistedContainerJournals(paths)
    mkdirSync(paths.runDir, { recursive: true })
    try {
      writeFileSync(paths.processesFile, JSON.stringify([{ name: 'sentinel', pid: 999_991, startedAt: 't1' }]))
      const policy = createDockerAuditPolicy({
        fullRound: false,
        willRunLive: false,
        selectedPlanned: electronOnly,
        platform: 'darwin',
      })
      const tracked = createTrackedRunResources()
      captureRunResourcesInto(runId, tracked, undefined, { dockerAuditPolicy: policy })
      assert.deepEqual(policy.journalObservation, { hadContainerActivity: false, errors: [] })

      await withRunLock(paths, () => {
        writeFileSync(paths.stateFile, '{not valid json')
      })

      const cleanupSummary = await cleanupRunResources(paths, {
        stopProcess: async () => ({ state: 'stopped' }),
        log: () => {},
      })
      assert.equal(cleanupSummary.ok, true)
      assert.equal(cleanupSummary.removedRunDir, true)
      assert.equal(existsSync(paths.runDir), false)

      const audit = auditPerRunCleanup(
        runId,
        [],
        [],
        [],
        {},
        {
          dockerAuditPolicy: policy,
          listContainers: enoentList,
        },
      )
      assert.equal(audit.clean, false)
      assert.equal(audit.dockerAudit, 'checked')
      assert.equal(
        audit.errors.some((err) => err.includes('run.json does not parse')),
        true,
      )
    } finally {
      rmSync(paths.runDir, { recursive: true, force: true })
      clearPersistedContainerJournals(paths)
    }
  })

  it('merges abort PIDs, ports, and post-snapshot observations in cleanupRunForAbort before global ENOENT audit', async () => {
    const runId = `abort-merge-${Math.random().toString(36).slice(2, 8)}`
    const paths = runPaths(runId)
    const enoentList = (): ContainerListResult => ({
      containers: [],
      error: 'docker ps failed (status=null): spawnSync docker ENOENT',
      errorCode: 'ENOENT',
      exitCode: null,
    })
    const electronOnly = buildRoundPlan('abort-merge', loadMappedRecipeIds()).filter(
      (item) => item.recipe === 'desktop-shell',
    )
    rmSync(paths.runDir, { recursive: true, force: true })
    clearPersistedContainerJournals(paths)
    mkdirSync(paths.runDir, { recursive: true })
    try {
      writeFileSync(
        paths.processesFile,
        JSON.stringify([
          { name: 'sentinel', pid: 999_991, startedAt: 't1' },
          { name: 'fakes', pid: 999_992, startedAt: 't1' },
        ]),
      )
      writeFileSync(
        paths.stateFile,
        JSON.stringify({
          runId,
          launchedAt: '2026-11-29T16:00:00.000Z',
          fresh: true,
          build: { commit: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: false },
          url: 'http://127.0.0.1:49101',
          sentinel: { name: 'sentinel', pid: 999_991, startedAt: 't1', port: 49_101 },
          fakes: { name: 'fakes', pid: 999_992, startedAt: 't1', electrumPort: 49_102, mempoolPort: 49_103 },
        }),
      )

      const policy = createDockerAuditPolicy({
        fullRound: false,
        willRunLive: false,
        selectedPlanned: electronOnly,
        platform: 'darwin',
      })
      const allPids = new Set<number>()
      const allPorts = new Set<number>()
      await cleanupRunForAbort(runId, allPids, allPorts, {
        dockerAuditPolicy: policy,
        cleanup: async (p) => {
          writeFileSync(p.stateFile, '{not valid json')
          return cleanupRunResources(p, {
            stopProcess: async () => ({ state: 'stopped' }),
            log: () => {},
          })
        },
      })

      assert.equal(allPids.has(999_991), true)
      assert.equal(allPids.has(999_992), true)
      assert.equal(allPorts.has(49_101), true)
      assert.equal(allPorts.has(49_102), true)
      assert.equal(allPorts.has(49_103), true)
      assert.equal(existsSync(paths.runDir), false)
      assert.equal(existsSync(containerJournalObservationPath(paths)), false)

      const globalAudit = auditGlobalLeftovers('abort-merge', new Set([runId]), allPorts, allPids, {
        dockerAuditPolicy: policy,
        listContainers: enoentList,
      })
      assert.equal(globalAudit.dockerAudit, 'checked')
      assert.equal(
        globalAudit.auditErrors.some((err) => err.includes('run.json does not parse')),
        true,
      )
    } finally {
      rmSync(paths.runDir, { recursive: true, force: true })
      clearPersistedContainerJournals(paths)
    }
  })

  it('refuses ENOENT exemption after a failed observation write is retried with all containers already removed', async () => {
    const runId = `retry-obs-enoent-${Math.random().toString(36).slice(2, 8)}`
    const paths = runPaths(runId)
    const enoentList = (): ContainerListResult => ({
      containers: [],
      error: 'docker ps failed (status=null): spawnSync docker ENOENT',
      errorCode: 'ENOENT',
      exitCode: null,
    })
    const electronOnly = buildRoundPlan('retry-obs-enoent', loadMappedRecipeIds()).filter(
      (item) => item.recipe === 'desktop-shell',
    )
    rmSync(paths.runDir, { recursive: true, force: true })
    clearPersistedContainerJournals(paths)
    mkdirSync(paths.runDir, { recursive: true })
    try {
      const containerId = 'a'.repeat(64)
      writeFileSync(
        paths.containersFile,
        JSON.stringify([
          {
            name: 'emulator:ledger',
            containerId,
            image: 'ghcr.io/ledgerhq/speculos:latest',
            startedAt: '2026-11-29T16:00:00.000Z',
            daemon: { daemonId: 'd1', endpoint: 'unix:///var/run/docker.sock', context: 'default' },
          },
        ]),
      )

      const removed = new Set<string>()
      const removeOnce = (id: string) => {
        const alreadyAbsent = removed.has(id)
        removed.add(id)
        return {
          containerId: id,
          removed: true,
          detail: alreadyAbsent ? `container ${id} already absent` : `removed ${id}`,
        }
      }

      let failWrite = true
      const first = await cleanupRunResources(paths, {
        stopProcess: async () => ({ state: 'stopped' }),
        removeContainer: removeOnce,
        writeObservation: (file, obs) => {
          if (failWrite) {
            failWrite = false
            throw new Error('ENOSPC: no space left on device')
          }
          writeJson(file, obs)
        },
        log: () => {},
      })
      assert.equal(first.ok, false)
      assert.equal(removed.has(containerId), true)

      const second = await cleanupRunResources(paths, {
        stopProcess: async () => ({ state: 'stopped' }),
        removeContainer: removeOnce,
        log: () => {},
      })
      assert.equal(second.ok, true)
      assert.equal(second.removedRunDir, true)

      const policy = createDockerAuditPolicy({
        fullRound: false,
        willRunLive: false,
        selectedPlanned: electronOnly,
        platform: 'darwin',
      })
      const audit = auditPerRunCleanup(
        runId,
        [],
        [],
        [],
        {},
        {
          dockerAuditPolicy: policy,
          listContainers: enoentList,
        },
      )
      assert.equal(audit.clean, false)
      assert.equal(audit.dockerAudit, 'checked')
    } finally {
      rmSync(paths.runDir, { recursive: true, force: true })
      clearPersistedContainerJournals(paths)
    }
  })

  it('consumes and unlinks persisted observations under the run lock when a second cleanup writes concurrently', async () => {
    const runId = `concurrent-obs-${Math.random().toString(36).slice(2, 8)}`
    const paths = runPaths(runId)
    const electronOnly = buildRoundPlan('concurrent-obs', loadMappedRecipeIds()).filter(
      (item) => item.recipe === 'desktop-shell',
    )
    rmSync(paths.runDir, { recursive: true, force: true })
    clearPersistedContainerJournals(paths)
    try {
      let notifyLockHeld = (): void => {}
      const lockHeld = new Promise<void>((resolve) => {
        notifyLockHeld = resolve
      })
      let releaseSecondCleanup = (): void => {}
      const secondCleanupGate = new Promise<void>((resolve) => {
        releaseSecondCleanup = resolve
      })

      const secondCleanup = withRunLock(paths, async () => {
        notifyLockHeld()
        await secondCleanupGate
        writeJson(containerJournalObservationPath(paths), { hadContainerActivity: true, errors: [] })
      })

      await lockHeld

      const policy = createDockerAuditPolicy({
        fullRound: false,
        willRunLive: false,
        selectedPlanned: electronOnly,
        platform: 'darwin',
      })
      let abortFinished = false
      const abortPromise = cleanupRunForAbort(runId, new Set(), new Set(), {
        dockerAuditPolicy: policy,
        cleanup: async () => ({
          ok: true,
          errors: [],
          stoppedProcesses: [],
          removedContainers: [],
          keptLogsDir: null,
          removedRunDir: true,
        }),
      }).then(() => {
        abortFinished = true
      })

      await wait(50)
      assert.equal(abortFinished, false)
      releaseSecondCleanup()
      await Promise.all([secondCleanup, abortPromise])

      assert.equal(policy.journalObservation.hadContainerActivity, true)
      assert.equal(existsSync(containerJournalObservationPath(paths)), false)
    } finally {
      rmSync(paths.runDir, { recursive: true, force: true })
      clearPersistedContainerJournals(paths)
    }
  })

  it('picks up a persisted observation for a startedRunIds entry in auditGlobalLeftovers with a fresh policy and rejects ENOENT', async () => {
    const runId = `global-persisted-obs-${Math.random().toString(36).slice(2, 8)}`
    const paths = runPaths(runId)
    const enoentList = (): ContainerListResult => ({
      containers: [],
      error: 'docker ps failed (status=null): spawnSync docker ENOENT',
      errorCode: 'ENOENT',
      exitCode: null,
    })
    const electronOnly = buildRoundPlan('global-persisted-obs', loadMappedRecipeIds()).filter(
      (item) => item.recipe === 'desktop-shell',
    )
    rmSync(paths.runDir, { recursive: true, force: true })
    clearPersistedContainerJournals(paths)
    mkdirSync(paths.runDir, { recursive: true })
    try {
      const containerId = 'c'.repeat(64)
      writeFileSync(
        paths.containersFile,
        JSON.stringify([
          {
            name: 'emulator:ledger',
            containerId,
            image: 'ghcr.io/ledgerhq/speculos:latest',
            startedAt: '2026-11-29T16:00:00.000Z',
            daemon: { daemonId: 'd1', endpoint: 'unix:///var/run/docker.sock', context: 'default' },
          },
        ]),
      )

      const cleaned = await cleanupRunResources(paths, {
        stopProcess: async () => ({ state: 'stopped' }),
        removeContainer: (id) => ({ containerId: id, removed: true, detail: `removed ${id}` }),
        log: () => {},
      })
      assert.equal(cleaned.ok, true)
      assert.equal(cleaned.removedRunDir, true)
      assert.equal(existsSync(paths.runDir), false)
      assert.equal(existsSync(containerJournalObservationPath(paths)), true)

      const freshPolicy = createDockerAuditPolicy({
        fullRound: false,
        willRunLive: false,
        selectedPlanned: electronOnly,
        platform: 'darwin',
      })
      assert.equal(freshPolicy.journalObservation.hadContainerActivity, false)

      const globalAudit = auditGlobalLeftovers('global-persisted-obs', new Set([runId]), new Set(), new Set(), {
        dockerAuditPolicy: freshPolicy,
        listContainers: enoentList,
      })
      assert.equal(freshPolicy.journalObservation.hadContainerActivity, true)
      assert.equal(globalAudit.dockerAudit, 'checked')
      assert.equal(
        globalAudit.auditErrors.some((err) => err.includes('ENOENT')),
        true,
      )
    } finally {
      rmSync(paths.runDir, { recursive: true, force: true })
      clearPersistedContainerJournals(paths)
    }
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
        'fs.writeFileSync(process.argv[1], String(child.pid));',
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
      while (Date.now() < deadline && !existsSync(childPidFile)) {
        await wait(25)
      }
      assert.equal(existsSync(childPidFile), true, 'Detached child PID file was not written')
      const detachedChildPid = Number(readFileSync(childPidFile, 'utf8').trim())
      assert.ok(Number.isInteger(detachedChildPid) && detachedChildPid > 0)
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
          dockerAudit: 'checked',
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
})
