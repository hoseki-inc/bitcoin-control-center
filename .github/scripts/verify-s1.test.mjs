import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { onTestFinished, test } from 'vitest'
import { checkBundle, evaluateSessionProbe, judgeS1, readAsarFile } from './verify-s1.mjs'

const COMMIT = '9c4f5515'.padEnd(40, 'a')
const PREFIX = 's1-123456-1'
const DOCKER_ENOENT = 'docker ps failed (status=null): spawnSync docker ENOENT'
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('test')])

/**
 * @param {Record<string, string>} filesMap
 * @returns {Buffer}
 */
function buildSyntheticAsar(filesMap) {
  /** @type {Record<string, { size: number, offset: string }>} */
  const entries = {}
  /** @type {Buffer[]} */
  const payloads = []
  let offset = 0
  for (const [name, content] of Object.entries(filesMap)) {
    const buf = Buffer.from(content, 'utf8')
    entries[name] = { size: buf.length, offset: String(offset) }
    payloads.push(buf)
    offset += buf.length
  }
  const headerJson = Buffer.from(JSON.stringify({ files: entries }), 'utf8')
  const alignedJsonLen = Math.ceil(headerJson.length / 4) * 4
  const pad = Buffer.alloc(alignedJsonLen - headerJson.length)
  const stringSize = headerJson.length
  const headerSize = 4 + 4 + alignedJsonLen
  const pre = Buffer.alloc(16)
  pre.writeUInt32LE(4, 0)
  pre.writeUInt32LE(headerSize, 4)
  pre.writeUInt32LE(headerSize - 4, 8)
  pre.writeUInt32LE(stringSize, 12)
  return Buffer.concat([pre, headerJson, pad, ...payloads])
}

/**
 * @param {string} phase
 * @param {Record<string, unknown>} [overrides]
 */
function validSessionProbe(phase, overrides = {}) {
  return {
    phase,
    timestamp: '2026-11-29T16:00:00.000Z',
    processUid: 501,
    devConsoleUid: 501,
    commandStatus: 0,
    commandError: null,
    stderr: '',
    dictIsNull: false,
    session: {
      dictKeys: ['kCGSSessionOnConsoleKey', 'kCGSSessionUserIDKey', 'kCGSessionLoginDoneKey'],
      onConsoleKeyPresent: true,
      kCGSSessionOnConsoleKey: 1,
      loginDoneKeyPresent: true,
      kCGSessionLoginDoneKey: 1,
      screenIsLockedKeyPresent: false,
      CGSSessionScreenIsLocked: /** @type {boolean | number | null} */ (null),
      sessionUserIdKeyPresent: true,
      kCGSSessionUserIDKey: 501,
      kCGSSessionUserNameKey: 'runner',
    },
    windowListIsNull: false,
    layer0WindowCount: 2,
    layer0Windows: [
      { ownerName: 'Window Server', ownerPid: 100, windowNumber: 1, bounds: null, alpha: 1 },
      { ownerName: 'Finder', ownerPid: 200, windowNumber: 2, bounds: null, alpha: 1 },
    ],
    ...overrides,
  }
}

/**
 * @param {{ dockerAbsent?: boolean }} [options]
 */
function createPassingFixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bcc-s1-test-'))
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true })
  })
  const diagDir = join(root, 'diag')
  const roundDir = join(root, 'round')
  const evidenceRoot = join(root, 'verify-output')
  const summaryFile = join(root, 'summary.md')
  const reportOut = join(diagDir, 'judge-report.json')
  mkdirSync(diagDir, { recursive: true })
  mkdirSync(roundDir, { recursive: true })
  mkdirSync(evidenceRoot, { recursive: true })

  writeFileSync(
    join(diagDir, 'bundle-check.json'),
    JSON.stringify({
      appBundle: 'desktop/release/mac-arm64/Bitcoin Control Center.app',
      expectedCommit: COMMIT,
      archs: ['arm64'],
      bccReleaseVersion: '0.2.8:0',
      bccSourceCommit: COMMIT,
      bccSourceDirty: false,
      ok: true,
      failures: [],
    }),
  )

  for (const phase of ['before', 'pre-launch', 'after']) {
    writeFileSync(join(diagDir, `session-${phase}.json`), JSON.stringify(validSessionProbe(phase)))
  }

  for (const phase of ['before', 'after']) {
    const pngPath = join(diagDir, `screen-${phase}.png`)
    writeFileSync(pngPath, PNG_BYTES)
    writeFileSync(
      join(diagDir, `screencapture-${phase}.json`),
      JSON.stringify({
        phase,
        timestamp: '2026-11-29T16:00:00.000Z',
        path: pngPath,
        status: 0,
        error: null,
        stderr: '',
        exists: true,
        sizeBytes: PNG_BYTES.length,
        validPng: true,
        ok: true,
      }),
    )
  }

  const dockerAbsent = options.dockerAbsent !== false
  const runsSpec = [
    { idx: 33, variant: 'regression', phase: 'regression' },
    { idx: 77, variant: 'shutdown-2', phase: 'shutdown' },
    { idx: 80, variant: 'shutdown-3', phase: 'shutdown' },
  ]

  const dockerAudit = dockerAbsent ? 'not-applicable-no-docker' : 'checked'

  /** @type {Record<string, unknown>[]} */
  const ledgerRows = []
  for (const spec of runsSpec) {
    const runId = `${PREFIX}-w${spec.idx}`
    const logFile = join(roundDir, `w${spec.idx}.log`)
    const auditDetail = `cleanup scratch_exists=false survivors=[] listeners=[] containers=[] docker_audit=${dockerAudit} errors=[]`
    const logLines = [
      `2026-11-29T16:01:00.000Z START ${runId} recipe=desktop-shell variant=${spec.variant} lane=electron`,
      '2026-11-29T16:01:30.000Z desktop-shell PASS',
    ]
    if (spec.phase === 'shutdown') {
      logLines.push(
        `2026-11-29T16:01:30.100Z $ helpers/verify cleanup --run ${runId}`,
        '2026-11-29T16:01:31.400Z helpers/verify cleanup exit=0 signal=null',
        `2026-11-29T16:01:31.401Z cleanup CLI exit=0\nLogs kept in ${join(evidenceRoot, runId, 'logs')}\nRemoved /tmp/bcc-verify/abcd/${runId}`,
      )
    } else {
      logLines.push(
        `2026-11-29T16:01:31.200Z Logs kept in ${join(evidenceRoot, runId, 'logs')}`,
        `2026-11-29T16:01:31.250Z Removed /tmp/bcc-verify/abcd/${runId}`,
      )
    }
    logLines.push(`2026-11-29T16:01:31.500Z ${auditDetail}`)
    writeFileSync(logFile, `${logLines.join('\n')}\n`)

    const runDir = join(evidenceRoot, runId)
    const attemptDir = join(runDir, 'desktop-shell', 'attempt-1')
    const logsDir = join(runDir, 'logs')
    mkdirSync(attemptDir, { recursive: true })
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(join(logsDir, 'sentinel.log'), 'verify-shutdown:clean\n')
    writeFileSync(join(runDir, 'report.md'), `# Verification report: ${runId}\n`)
    writeFileSync(
      join(runDir, 'evidence.json'),
      JSON.stringify({
        runId,
        startedAt: '2026-11-29T16:01:00.000Z',
        commit: COMMIT,
        tree: '1111222233334444',
        dirty: false,
        baseline: 'unseeded',
        app: 'electron-packaged',
        pins: 'desktop',
        setupPinInUi: true,
        releaseTag: null,
        bundle: {
          origin: 'app',
          source: 'desktop/release/mac-arm64/Bitcoin Control Center.app',
          release: '0.2.8:0',
          commit: COMMIT,
          dirty: false,
        },
        url: 'http://127.0.0.1:41001',
        versions: { Electron: '35.0.0' },
        attempts: [
          {
            recipe: 'desktop-shell',
            number: 1,
            feature: 'desktop-shell',
            proves: ['window hide/restore'],
            begunAt: '2026-11-29T16:01:05.000Z',
            sentinelStartedAt: '2026-11-29T16:01:00.000Z',
            abandonedAt: null,
            outcome: {
              status: 'verified',
              reason: null,
              recordedAt: '2026-11-29T16:01:29.000Z',
              artifacts: ['trace.md'],
            },
          },
        ],
      }),
    )

    writeFileSync(
      join(attemptDir, 'trace.md'),
      [
        'set-up-pin → / · 01-set-up-pin.aria.txt',
        'pin-set → / · 02-pin-set.aria.txt',
        'home → / · 03-home.aria.txt',
        'Close to hide: windowsBefore=1, windowsAfter=0',
        'hidden-locked → / · 04-hidden-locked.aria.txt',
        'Second instance restore: windowsAfterSecond=1',
        'after-second-instance → / · 05-after-second-instance.aria.txt',
        'unlocked → / · 06-unlocked.aria.txt',
        'settings-security → /settings · 07-settings-security.aria.txt',
        'Read-only query profiles → 1 row(s)',
        'Doctor ok=true',
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(attemptDir, 'stored.json'),
      JSON.stringify({ profiles: [{ pin_hash_len: 97, failed_attempts: 0 }] }),
    )

    writeFileSync(
      join(attemptDir, 'doctor-after.txt'),
      [
        `PASS  run              ${runId} launched 2026-11-29T16:01:00.000Z (electron)`,
        'PASS  electron process PID 9001 running',
        'PASS  fakes process    PID 9002 running',
        'PASS  ports            all owned',
        'PASS  emulators        none',
        'PASS  faults           none',
        'PASS  fake coverage    the fakes answered every request',
      ].join('\n') + '\n',
    )

    ledgerRows.push({
      run: runId,
      recipe: 'desktop-shell',
      variant: spec.variant,
      phase: spec.phase,
      lane: 'electron',
      result: 'Verified',
      reason: '',
      durationMs: 31_500,
      doctorPassed: true,
      evidenceExists: true,
      cleanupClean: true,
      logFileExists: true,
      buildTreeMatch: true,
      logFile,
      time: '2026-11-29T16:01:31.600Z',
    })
  }

  writeFileSync(join(roundDir, 'results.jsonl'), `${ledgerRows.map((row) => JSON.stringify(row)).join('\n')}\n`)
  writeFileSync(
    join(roundDir, 'round-summary.json'),
    JSON.stringify({
      prefix: PREFIX,
      outDir: roundDir,
      ok: false,
      fullRound: false,
      verdict: 'PARTIAL',
      partialReasons: ['--only desktop-shell', '--skip-gates'],
      wallTimeMs: 125_400,
      ledgerCount: 3,
      verifiedCount: 3,
      failedCount: 0,
      dockerAudit,
      leftovers: {
        scratchRemaining: [],
        roundProcesses: [],
        containers: [],
        roundListeners: [],
        auditErrors: [],
        checkedPorts: 12,
        checkedPids: 6,
        dockerAudit,
      },
      stamps: {
        startCommit: COMMIT,
        startTree: 'aaaa1111bbbb2222',
        endCommit: COMMIT,
        endTree: 'aaaa1111bbbb2222',
        startCodeTree: 'cccc3333dddd4444',
        endCodeTree: 'cccc3333dddd4444',
        startStatus: '',
        endStatus: '',
        prodDiffFiles: [],
        prodDiffError: null,
        runBuildTreeMismatches: [],
      },
      parityFailures: [],
    }),
  )
  writeFileSync(
    join(roundDir, 'leftovers.log'),
    [
      '2026-11-29T16:03:00.000Z',
      'Scratch remaining: []',
      'Round processes remaining: []',
      'bcc-verify containers remaining: []',
      `Docker audit: ${dockerAudit}`,
      'Round listeners remaining: []',
      'Observer errors: []',
    ].join('\n') + '\n',
  )

  const runJudge = () =>
    judgeS1({
      image: 'macos-15',
      prefix: PREFIX,
      commit: COMMIT,
      roundDir,
      evidenceRoot,
      diagDir,
      summaryFile,
      reportOut,
    })

  return { root, diagDir, roundDir, evidenceRoot, summaryFile, reportOut, runJudge }
}

test('passes when all three runs observe 1 -> 0 -> 1 with Docker-absence-only audit error', () => {
  const f = createPassingFixture({ dockerAbsent: true })
  const { report, summaryMarkdown } = f.runJudge()
  assert.equal(report.ok, true)
  assert.deepEqual(report.failures, [])
  assert.equal(report.runs.length, 3)
  assert.equal(
    report.runs.every((run) => run.exactTriple && run.driverOk && run.cleanupOk),
    true,
  )
  assert.equal(summaryMarkdown.includes('`1 → 0 → 1`'), true)
  assert.equal(summaryMarkdown.includes('`Finder` (1)'), true)
  assert.equal(summaryMarkdown.includes('1.3s (clean)'), true)
  assert.equal(readFileSync(f.summaryFile, 'utf8'), summaryMarkdown)
})

test('passes when Docker is present and all three rows are Verified', () => {
  const f = createPassingFixture({ dockerAbsent: false })
  const { report } = f.runJudge()
  assert.equal(report.ok, true)
  assert.deepEqual(report.failures, [])
})

test('fails automatically on 2 -> 0 -> 2 and still reports the triple and window owners', () => {
  const f = createPassingFixture()
  const tracePath = join(f.evidenceRoot, `${PREFIX}-w33`, 'desktop-shell', 'attempt-1', 'trace.md')
  const updated = readFileSync(tracePath, 'utf8')
    .replace('windowsBefore=1, windowsAfter=0', 'windowsBefore=2, windowsAfter=0')
    .replace('windowsAfterSecond=1', 'windowsAfterSecond=2')
  writeFileSync(tracePath, updated)
  const { report, summaryMarkdown } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('must be 1 -> 0, got 2 -> 0')),
    true,
  )
  assert.equal(
    report.failures.some((msg) => msg.includes('restore must be 1, got 2')),
    true,
  )
  assert.equal(summaryMarkdown.includes('`2 → 0 → 2`'), true)
  assert.equal(summaryMarkdown.includes('`Window Server` (1)'), true)
})

test('fails when trace window-count lines are missing', () => {
  const f = createPassingFixture()
  const tracePath = join(f.evidenceRoot, `${PREFIX}-w77`, 'desktop-shell', 'attempt-1', 'trace.md')
  const updated = readFileSync(tracePath, 'utf8').replace(/^Close to hide:.*\n/m, '')
  writeFileSync(tracePath, updated)
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('expected exactly 1 "Close to hide" line')),
    true,
  )
})

test('fails when post-settings pin-hash asserts or doctor-after did not pass', () => {
  const f = createPassingFixture()
  const attemptDir = join(f.evidenceRoot, `${PREFIX}-w80`, 'desktop-shell', 'attempt-1')
  writeFileSync(
    join(attemptDir, 'stored.json'),
    JSON.stringify({ profiles: [{ pin_hash_len: 0, failed_attempts: 1 }] }),
  )
  writeFileSync(
    join(attemptDir, 'doctor-after.txt'),
    readFileSync(join(attemptDir, 'doctor-after.txt'), 'utf8').replace('PASS  ports', 'FAIL  ports'),
  )
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('pin-hash check failed')),
    true,
  )
  assert.equal(
    report.failures.some((msg) => msg.includes('doctor-after.txt has non-PASS line')),
    true,
  )
})

test('fails when cleanup CLI command failed even if audit only shows Docker absence', () => {
  const f = createPassingFixture()
  const logPath = join(f.roundDir, 'w77.log')
  writeFileSync(logPath, readFileSync(logPath, 'utf8').replace('cleanup CLI exit=0', 'cleanup CLI exit=1'))
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('cleanup CLI command did not exit 0')),
    true,
  )
})

test('fails when a row is Failed even if its only error is Docker ENOENT', () => {
  const f = createPassingFixture({ dockerAbsent: true })
  const logPath = join(f.roundDir, 'w33.log')
  const failedAudit = `cleanup scratch_exists=false survivors=[] listeners=[] containers=[] docker_audit=checked errors=[${DOCKER_ENOENT}]`
  writeFileSync(
    logPath,
    readFileSync(logPath, 'utf8').replace(
      'cleanup scratch_exists=false survivors=[] listeners=[] containers=[] docker_audit=not-applicable-no-docker errors=[]',
      failedAudit,
    ),
  )
  const resultsPath = join(f.roundDir, 'results.jsonl')
  writeFileSync(
    resultsPath,
    readFileSync(resultsPath, 'utf8')
      .replace('"result":"Verified"', '"result":"Failed"')
      .replace('"cleanupClean":true', '"cleanupClean":false')
      .replace('"reason":""', `"reason":${JSON.stringify(`cleanup failed: ${failedAudit}`)}`),
  )
  const summaryPath = join(f.roundDir, 'round-summary.json')
  writeFileSync(
    summaryPath,
    readFileSync(summaryPath, 'utf8').replace('"auditErrors":[]', `"auditErrors":[${JSON.stringify(DOCKER_ENOENT)}]`),
  )

  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('expected Verified row result, got Failed')),
    true,
  )
  assert.equal(
    report.failures.some((msg) => msg.includes('per-run audit has errors')),
    true,
  )
  assert.equal(
    report.failures.some((msg) => msg.includes('host-wide leftovers audit errors')),
    true,
  )
})

test('fails when round-summary.json is missing dockerAudit', () => {
  const f = createPassingFixture({ dockerAbsent: false })
  const summaryPath = join(f.roundDir, 'round-summary.json')
  writeFileSync(summaryPath, readFileSync(summaryPath, 'utf8').replace('"dockerAudit":"checked",', ''))
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('missing or invalid dockerAudit')),
    true,
  )
})

test('fails when all three rows are Verified but round-summary.json reports failed parity', () => {
  const f = createPassingFixture({ dockerAbsent: true })
  const summaryPath = join(f.roundDir, 'round-summary.json')
  writeFileSync(
    summaryPath,
    readFileSync(summaryPath, 'utf8')
      .replace('"verdict":"PARTIAL"', '"verdict":"FAIL"')
      .replace('"parityFailures":[]', '"parityFailures":["run set mismatch"]'),
  )
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('verdict is FAIL, expected PARTIAL')),
    true,
  )
  assert.equal(
    report.failures.some((msg) => msg.includes('parityFailures must be empty')),
    true,
  )
})

test('fails when docker_audit regresses from checked to not-applicable-no-docker across workers or final audit', () => {
  const f = createPassingFixture({ dockerAbsent: true })
  const w33Log = join(f.roundDir, 'w33.log')
  writeFileSync(
    w33Log,
    readFileSync(w33Log, 'utf8').replace('docker_audit=not-applicable-no-docker', 'docker_audit=checked'),
  )
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('docker_audit regressed from checked to not-applicable-no-docker')),
    true,
  )

  const fFinal = createPassingFixture({ dockerAbsent: false })
  const summaryPath = join(fFinal.roundDir, 'round-summary.json')
  writeFileSync(
    summaryPath,
    readFileSync(summaryPath, 'utf8').replaceAll('"dockerAudit":"checked"', '"dockerAudit":"not-applicable-no-docker"'),
  )
  const leftoversLogPath = join(fFinal.roundDir, 'leftovers.log')
  writeFileSync(
    leftoversLogPath,
    readFileSync(leftoversLogPath, 'utf8').replace('Docker audit: checked', 'Docker audit: not-applicable-no-docker'),
  )
  const finalRegression = fFinal.runJudge().report
  assert.equal(finalRegression.ok, false)
  assert.equal(
    finalRegression.failures.some((msg) =>
      msg.includes('docker_audit regressed from checked to not-applicable-no-docker at round-summary.json'),
    ),
    true,
  )
})

test('fails when leftovers.log Docker audit line disagrees with round-summary.json or is duplicated', () => {
  const f = createPassingFixture({ dockerAbsent: true })
  const leftoversLogPath = join(f.roundDir, 'leftovers.log')
  const original = readFileSync(leftoversLogPath, 'utf8')
  writeFileSync(leftoversLogPath, original.replace('Docker audit: not-applicable-no-docker', 'Docker audit: checked'))
  const mismatch = f.runJudge().report
  assert.equal(mismatch.ok, false)
  assert.equal(
    mismatch.failures.some((msg) =>
      msg.includes('disagrees with round-summary.json dockerAudit=not-applicable-no-docker'),
    ),
    true,
  )

  writeFileSync(leftoversLogPath, `${original}Docker audit: not-applicable-no-docker\n`)
  const duplicate = f.runJudge().report
  assert.equal(duplicate.ok, false)
  assert.equal(
    duplicate.failures.some((msg) => msg.includes('expected exactly one "Docker audit:" line, found 2')),
    true,
  )

  writeFileSync(leftoversLogPath, `${original}Docker audit:checked\n`)
  const malformedDuplicate = f.runJudge().report
  assert.equal(malformedDuplicate.ok, false)
  assert.equal(
    malformedDuplicate.failures.some((msg) => msg.includes('expected exactly one "Docker audit:" line, found 2')),
    true,
  )
})

test('fails when leftovers.log reports observer errors even if round-summary.json claims none', () => {
  const f = createPassingFixture({ dockerAbsent: true })
  const leftoversLogPath = join(f.roundDir, 'leftovers.log')
  const original = readFileSync(leftoversLogPath, 'utf8')
  writeFileSync(leftoversLogPath, original.replace('Observer errors: []', 'Observer errors: [lsof failed]'))
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('expected exactly one "Observer errors: []" line')),
    true,
  )

  writeFileSync(leftoversLogPath, `${original}Observer errors:[lsof failed]\n`)
  const malformedDuplicate = f.runJudge().report
  assert.equal(malformedDuplicate.ok, false)
  assert.equal(
    malformedDuplicate.failures.some((msg) => msg.includes('expected exactly one "Observer errors: []" line')),
    true,
  )
})

test('fails when per-run cleanup has a surviving listener', () => {
  const f = createPassingFixture()
  const logPath = join(f.roundDir, 'w33.log')
  const badAudit =
    'cleanup scratch_exists=false survivors=[] listeners=[41001] containers=[] docker_audit=not-applicable-no-docker errors=[]'
  writeFileSync(
    logPath,
    readFileSync(logPath, 'utf8').replace(
      'cleanup scratch_exists=false survivors=[] listeners=[] containers=[] docker_audit=not-applicable-no-docker errors=[]',
      badAudit,
    ),
  )
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('surviving listeners: [41001]')),
    true,
  )
})

test('fails on host-wide leftovers even when all three per-run rows are clean', () => {
  const f = createPassingFixture()
  const summaryPath = join(f.roundDir, 'round-summary.json')
  writeFileSync(
    summaryPath,
    readFileSync(summaryPath, 'utf8').replace(
      '"roundProcesses":[]',
      '"roundProcesses":["PID 4242 (PGID 4242): leftover-electron"]',
    ),
  )
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('host-wide leftover processes')),
    true,
  )
})

test('evaluates session probes strictly for absent lock key, locked screen, NULL dict, off-console, UID mismatch, and dialogs', () => {
  assert.equal(evaluateSessionProbe(validSessionProbe('before')).ok, true)

  const locked = validSessionProbe('before')
  locked.session.screenIsLockedKeyPresent = true
  locked.session.CGSSessionScreenIsLocked = 1
  assert.equal(evaluateSessionProbe(locked).ok, false)

  const explicitUnlocked = validSessionProbe('before')
  explicitUnlocked.session.screenIsLockedKeyPresent = true
  explicitUnlocked.session.CGSSessionScreenIsLocked = false
  assert.equal(evaluateSessionProbe(explicitUnlocked).ok, true)

  const nullDict = validSessionProbe('before', { dictIsNull: true, session: null })
  assert.equal(evaluateSessionProbe(nullDict).ok, false)

  const offConsole = validSessionProbe('before')
  offConsole.session.kCGSSessionOnConsoleKey = 0
  assert.equal(evaluateSessionProbe(offConsole).ok, false)

  const uidMismatch = validSessionProbe('before')
  uidMismatch.session.kCGSSessionUserIDKey = 502
  assert.equal(evaluateSessionProbe(uidMismatch).ok, false)

  const dialog = validSessionProbe('before', {
    layer0Windows: [{ ownerName: 'UserNotificationCenter', ownerPid: 999, windowNumber: 7, bounds: null, alpha: 1 }],
  })
  assert.equal(evaluateSessionProbe(dialog).ok, false)

  const survivingApp = validSessionProbe('after', {
    layer0Windows: [{ ownerName: 'Bitcoin Control Center', ownerPid: 888, windowNumber: 8, bounds: null, alpha: 1 }],
  })
  assert.equal(evaluateSessionProbe(survivingApp, { forbidAppWindows: true }).ok, false)
})

test('fails when a screenshot PNG is corrupt or missing', () => {
  const f = createPassingFixture()
  writeFileSync(join(f.diagDir, 'screen-after.png'), 'not-a-png')
  const { report } = f.runJudge()
  assert.equal(report.ok, false)
  assert.equal(
    report.failures.some((msg) => msg.includes('screen-after.png is missing or not a valid PNG')),
    true,
  )
})

test('checkBundle verifies embedded ASAR commit, cleanliness, and arm64 architecture', () => {
  const root = mkdtempSync(join(tmpdir(), 'bcc-asar-test-'))
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true })
  })
  const appBundle = join(root, 'Bitcoin Control Center.app')
  mkdirSync(join(appBundle, 'Contents/MacOS'), { recursive: true })
  mkdirSync(join(appBundle, 'Contents/Resources'), { recursive: true })
  writeFileSync(join(appBundle, 'Contents/MacOS/Bitcoin Control Center'), 'stub')
  const asarPath = join(appBundle, 'Contents/Resources/app.asar')

  const okAsar = buildSyntheticAsar({
    'package.json': JSON.stringify({
      bccReleaseVersion: '0.2.8:0',
      bccSourceCommit: COMMIT,
      bccSourceDirty: false,
    }),
  })
  writeFileSync(asarPath, okAsar)
  assert.notEqual(readAsarFile(asarPath, ['package.json']), null)

  const arm64Deps = { readArchs: () => ({ ok: true, archs: ['arm64'], error: null }) }
  assert.equal(checkBundle(appBundle, COMMIT, join(root, 'out.json'), arm64Deps).ok, true)
  assert.equal(checkBundle(appBundle, 'b'.repeat(40), undefined, arm64Deps).ok, false)
  assert.equal(
    checkBundle(appBundle, COMMIT, undefined, { readArchs: () => ({ ok: true, archs: ['x86_64'], error: null }) }).ok,
    false,
  )

  const dirtyAsar = buildSyntheticAsar({
    'package.json': JSON.stringify({
      bccReleaseVersion: '0.2.8:0',
      bccSourceCommit: COMMIT,
      bccSourceDirty: true,
    }),
  })
  writeFileSync(asarPath, dirtyAsar)
  assert.equal(checkBundle(appBundle, COMMIT, undefined, arm64Deps).ok, false)
})

test('verify-round.yml obeys dispatch-only, least-privilege, and failure-only upload invariants', () => {
  const repoRoot = resolve(import.meta.dirname, '../..')
  const workflow = readFileSync(join(repoRoot, '.github/workflows/verify-round.yml'), 'utf8')
  assert.equal(/^name: Control Center verification$/m.test(workflow), true)
  assert.equal(workflow.includes('workflow_dispatch:'), true)
  assert.equal(/^\s*(push|pull_request|pull_request_target|schedule):/m.test(workflow), false)
  assert.equal(workflow.includes('secrets.'), false)
  assert.equal(/^\s*environment:/m.test(workflow), false)
  assert.equal(workflow.includes('self-hosted'), false)
  assert.equal(workflow.includes('id-token'), false)
  assert.equal(/^\s*verify:/m.test(workflow), false)
  assert.equal(workflow.includes('if: always()'), false)
  assert.equal(workflow.includes('if: failure() || cancelled()'), true)
  assert.equal(workflow.includes('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'), true)
  assert.equal(workflow.includes('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9'), true)
})
