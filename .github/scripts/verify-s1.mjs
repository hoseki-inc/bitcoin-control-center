import { spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ASAR_LIMIT = 32 * 1024 * 1024
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const VALID_DOCKER_AUDIT_VALUES = new Set(['checked', 'not-applicable-no-docker'])

export const DIALOG_WINDOW_OWNERS = new Set([
  'UserNotificationCenter',
  'CoreServicesUIAgent',
  'SecurityAgent',
  'Problem Reporter',
  'universalAccessAuthWarn',
])

const SURVIVING_APP_OWNERS = new Set(['Bitcoin Control Center', 'Electron'])

const EXPECTED_RUN_VARIANTS = [
  { variant: 'regression', phase: 'regression' },
  { variant: 'shutdown-2', phase: 'shutdown' },
  { variant: 'shutdown-3', phase: 'shutdown' },
]

const REQUIRED_DOCTOR_CHECKS = [
  'run',
  'electron process',
  'fakes process',
  'ports',
  'emulators',
  'faults',
  'fake coverage',
]

const SESSION_PROBE_JXA = [
  'ObjC.import("CoreGraphics");',
  'ObjC.import("Foundation");',
  'const rawDict = $.CGSessionCopyCurrentDictionary();',
  'let sessionDict = null;',
  'if (rawDict) {',
  '  const unwrappedDict = ObjC.deepUnwrap(ObjC.castRefToObject(rawDict));',
  '  if (unwrappedDict && typeof unwrappedDict === "object" && !Array.isArray(unwrappedDict)) {',
  '    sessionDict = unwrappedDict;',
  '  }',
  '}',
  'const rawWindows = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0);',
  'let windows = null;',
  'if (rawWindows) {',
  '  const unwrappedWindows = ObjC.deepUnwrap(ObjC.castRefToObject(rawWindows));',
  '  if (Array.isArray(unwrappedWindows)) {',
  '    windows = unwrappedWindows',
  '      .filter((w) => w && w.kCGWindowLayer === 0)',
  '      .map((w) => ({',
  '        ownerName: typeof w.kCGWindowOwnerName === "string" ? w.kCGWindowOwnerName : null,',
  '        ownerPid: typeof w.kCGWindowOwnerPID === "number" ? w.kCGWindowOwnerPID : null,',
  '        windowNumber: typeof w.kCGWindowNumber === "number" ? w.kCGWindowNumber : null,',
  '        bounds: w.kCGWindowBounds ?? null,',
  '        alpha: typeof w.kCGWindowAlpha === "number" ? w.kCGWindowAlpha : null,',
  '      }));',
  '  }',
  '}',
  'let session = null;',
  'if (sessionDict !== null) {',
  '  const has = (k) => Object.prototype.hasOwnProperty.call(sessionDict, k);',
  '  session = {',
  '    dictKeys: Object.keys(sessionDict).sort(),',
  '    onConsoleKeyPresent: has("kCGSSessionOnConsoleKey"),',
  '    kCGSSessionOnConsoleKey: has("kCGSSessionOnConsoleKey") ? sessionDict.kCGSSessionOnConsoleKey : null,',
  '    loginDoneKeyPresent: has("kCGSessionLoginDoneKey"),',
  '    kCGSessionLoginDoneKey: has("kCGSessionLoginDoneKey") ? sessionDict.kCGSessionLoginDoneKey : null,',
  '    screenIsLockedKeyPresent: has("CGSSessionScreenIsLocked"),',
  '    CGSSessionScreenIsLocked: has("CGSSessionScreenIsLocked") ? sessionDict.CGSSessionScreenIsLocked : null,',
  '    sessionUserIdKeyPresent: has("kCGSSessionUserIDKey"),',
  '    kCGSSessionUserIDKey: has("kCGSSessionUserIDKey") ? sessionDict.kCGSSessionUserIDKey : null,',
  '    kCGSSessionUserNameKey: has("kCGSSessionUserNameKey") ? sessionDict.kCGSSessionUserNameKey : null,',
  '  };',
  '}',
  'JSON.stringify({',
  '  dictIsNull: session === null,',
  '  session,',
  '  windowListIsNull: windows === null,',
  '  layer0WindowCount: windows === null ? null : windows.length,',
  '  layer0Windows: windows,',
  '});',
].join('\n')

/**
 * @typedef {{
 *   ok: boolean,
 *   dictIsNull: boolean,
 *   onConsole: boolean,
 *   loginDone: boolean,
 *   screenLockState: string,
 *   uidMatched: boolean,
 *   layer0WindowCount: number | null,
 *   ownerCounts: Record<string, number>,
 *   detectedDialogs: string[],
 *   survivingAppWindows: string[],
 *   failures: string[],
 * }} SessionEvaluation
 * @typedef {{
 *   runId: string,
 *   variant: string,
 *   phase: string,
 *   durationMs: number | null,
 *   shutdownMs: number | null,
 *   cleanShutdownMarker: boolean | null,
 *   windowsBefore: number | null,
 *   windowsAfter: number | null,
 *   windowsAfterSecond: number | null,
 *   tripleText: string,
 *   exactTriple: boolean,
 *   driverOk: boolean,
 *   cleanupOk: boolean,
 *   dockerAudit: string | null,
 *   ok: boolean,
 *   failures: string[],
 * }} JudgedRun
 * @typedef {{
 *   scratchRemaining: string[],
 *   roundProcesses: string[],
 *   containers: string[],
 *   roundListeners: string[],
 *   auditErrors: string[],
 *   checkedPorts: number,
 *   checkedPids: number,
 * }} LeftoversSnapshot
 * @typedef {{
 *   image: string,
 *   prefix: string,
 *   commit: string,
 *   wallTimeMs: number | null,
 *   ok: boolean,
 *   runs: JudgedRun[],
 *   leftovers: LeftoversSnapshot | null,
 *   sessions: Array<{ phase: string, evaluation: SessionEvaluation }>,
 *   failures: string[],
 * }} S1JudgeReport
 * @typedef {{
 *   image: string,
 *   prefix: string,
 *   commit: string,
 *   roundDir: string,
 *   evidenceRoot: string,
 *   diagDir: string,
 *   summaryFile?: string,
 *   reportOut?: string,
 * }} JudgeS1Options
 * @typedef {{
 *   readArchs?: (bin: string) => { ok: boolean, archs: string[], error: string | null },
 * }} CheckBundleDeps
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value instanceof Object && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isString(value) {
  return Object.prototype.toString.call(value) === '[object String]'
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isNumber(value) {
  return Object.prototype.toString.call(value) === '[object Number]'
}

/**
 * @param {unknown} value
 * @returns {value is boolean}
 */
function isBoolean(value) {
  return Object.prototype.toString.call(value) === '[object Boolean]'
}

/**
 * @param {unknown} value
 * @returns {string[] | null}
 */
function asStringArray(value) {
  if (!Array.isArray(value)) {
    return null
  }
  /** @type {string[]} */
  const out = []
  for (const item of value) {
    if (!isString(item)) {
      return null
    }
    out.push(item)
  }
  return out
}

/**
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
function getField(value, key) {
  if (!isRecord(value) || !Object.hasOwn(value, key)) {
    return undefined
  }
  return Object.getOwnPropertyDescriptor(value, key)?.value
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isTruthyMacFlag(value) {
  return value === true || value === 1
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isFalsyMacFlag(value) {
  return value === false || value === 0
}

/**
 * @param {string} filePath
 * @returns {{ ok: true, error: null, value: unknown } | { ok: false, error: string, value: null }}
 */
function readJsonFileSafe(filePath) {
  if (!existsSync(filePath)) {
    return { ok: false, error: `Missing file: ${filePath}`, value: null }
  }
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return { ok: true, error: null, value: parsed }
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      value: null,
    }
  }
}

/**
 * @param {string} filePath
 * @returns {{ exists: boolean, sizeBytes: number, validPng: boolean }}
 */
export function isValidPngFile(filePath) {
  if (!existsSync(filePath)) {
    return { exists: false, sizeBytes: 0, validPng: false }
  }
  const sizeBytes = statSync(filePath).size
  if (sizeBytes < PNG_MAGIC.length) {
    return { exists: true, sizeBytes, validPng: false }
  }
  /** @type {number | null} */
  let fd = null
  try {
    fd = openSync(filePath, 'r')
    const header = Buffer.alloc(PNG_MAGIC.length)
    const bytesRead = readSync(fd, header, 0, PNG_MAGIC.length, 0)
    return { exists: true, sizeBytes, validPng: bytesRead === PNG_MAGIC.length && header.equals(PNG_MAGIC) }
  } catch {
    return { exists: true, sizeBytes, validPng: false }
  } finally {
    if (fd !== null) {
      closeSync(fd)
    }
  }
}

/**
 * @param {string} asarPath
 * @param {readonly string[]} entryPath
 * @returns {Buffer | null}
 */
export function readAsarFile(asarPath, entryPath) {
  /** @type {number | null} */
  let fd = null
  try {
    fd = openSync(asarPath, 'r')
    const pre = Buffer.alloc(16)
    if (readSync(fd, pre, 0, 16, 0) !== 16) {
      return null
    }
    const headerSize = pre.readUInt32LE(4)
    const jsonLen = pre.readUInt32LE(12)
    if (jsonLen === 0 || jsonLen > ASAR_LIMIT || headerSize < jsonLen) {
      return null
    }
    const headerBuf = Buffer.alloc(jsonLen)
    if (readSync(fd, headerBuf, 0, jsonLen, 16) !== jsonLen) {
      return null
    }
    /** @type {unknown} */
    let node = JSON.parse(headerBuf.toString('utf8'))
    for (const segment of entryPath) {
      const files = getField(node, 'files')
      if (!isRecord(files)) {
        return null
      }
      node = getField(files, segment)
    }
    const offsetRaw = getField(node, 'offset')
    const size = getField(node, 'size')
    if (!isString(offsetRaw) || !isNumber(size) || !Number.isInteger(size) || size < 0) {
      return null
    }
    const offset = Number(offsetRaw)
    if (!Number.isSafeInteger(offset) || offset < 0 || size > ASAR_LIMIT) {
      return null
    }
    const contents = Buffer.alloc(size)
    return readSync(fd, contents, 0, size, 8 + headerSize + offset) === size ? contents : null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      closeSync(fd)
    }
  }
}

/**
 * @param {unknown} windows
 * @returns {Record<string, number>}
 */
export function countWindowOwners(windows) {
  /** @type {Record<string, number>} */
  const counts = {}
  if (!Array.isArray(windows)) {
    return counts
  }
  for (const win of windows) {
    const rawOwner = getField(win, 'ownerName')
    const owner = isString(rawOwner) && rawOwner !== '' ? rawOwner : '(unknown)'
    counts[owner] = (counts[owner] ?? 0) + 1
  }
  return counts
}

/**
 * @param {unknown} probe
 * @param {{ forbidAppWindows?: boolean }} [options]
 * @returns {SessionEvaluation}
 */
export function evaluateSessionProbe(probe, options = {}) {
  const forbidAppWindows = options.forbidAppWindows === true
  /** @type {string[]} */
  const failures = []
  if (!isRecord(probe)) {
    return {
      ok: false,
      dictIsNull: true,
      onConsole: false,
      loginDone: false,
      screenLockState: 'unknown',
      uidMatched: false,
      layer0WindowCount: null,
      ownerCounts: {},
      detectedDialogs: [],
      survivingAppWindows: [],
      failures: ['session probe JSON is not an object'],
    }
  }

  const commandError = getField(probe, 'commandError')
  const commandStatus = getField(probe, 'commandStatus')
  if (commandError !== null && commandError !== undefined) {
    failures.push(
      `session probe command failed: ${isString(commandError) ? commandError : JSON.stringify(commandError)}`,
    )
  }
  if (commandStatus !== 0) {
    failures.push(`session probe exited with status ${String(commandStatus)}`)
  }

  const dictIsNull = getField(probe, 'dictIsNull') !== false
  const session = getField(probe, 'session')
  if (dictIsNull || !isRecord(session)) {
    failures.push('CGSessionCopyCurrentDictionary() returned NULL')
  }

  let onConsole = false
  let loginDone = false
  let screenLockState = 'unknown'
  let uidMatched = false
  const processUid = getField(probe, 'processUid')

  if (!dictIsNull && isRecord(session)) {
    const onConsolePresent = getField(session, 'onConsoleKeyPresent') === true
    const onConsoleVal = getField(session, 'kCGSSessionOnConsoleKey')
    onConsole = onConsolePresent && isTruthyMacFlag(onConsoleVal)
    if (!onConsole) {
      failures.push(
        `kCGSSessionOnConsoleKey is not true (present=${String(onConsolePresent)}, value=${String(onConsoleVal)})`,
      )
    }

    const loginDonePresent = getField(session, 'loginDoneKeyPresent') === true
    const loginDoneVal = getField(session, 'kCGSessionLoginDoneKey')
    loginDone = loginDonePresent && isTruthyMacFlag(loginDoneVal)
    if (!loginDone) {
      failures.push(
        `kCGSessionLoginDoneKey is not true (present=${String(loginDonePresent)}, value=${String(loginDoneVal)})`,
      )
    }

    const lockKeyPresent = getField(session, 'screenIsLockedKeyPresent') === true
    const lockVal = getField(session, 'CGSSessionScreenIsLocked')
    if (!lockKeyPresent) {
      screenLockState = 'unlocked (key absent)'
    } else if (isFalsyMacFlag(lockVal)) {
      screenLockState = `unlocked (${String(lockVal)})`
    } else if (isTruthyMacFlag(lockVal)) {
      screenLockState = `locked (${String(lockVal)})`
      failures.push(`CGSSessionScreenIsLocked is locked (${String(lockVal)})`)
    } else {
      screenLockState = `invalid (${String(lockVal)})`
      failures.push(`CGSSessionScreenIsLocked has unexpected value: ${String(lockVal)}`)
    }

    const uidKeyPresent = getField(session, 'sessionUserIdKeyPresent') === true
    const sessionUid = getField(session, 'kCGSSessionUserIDKey')
    uidMatched =
      isNumber(processUid) &&
      Number.isInteger(processUid) &&
      uidKeyPresent &&
      isNumber(sessionUid) &&
      sessionUid === processUid
    if (!uidMatched) {
      failures.push(
        `console session UID mismatch (kCGSSessionUserIDKey=${String(sessionUid)}, id -u=${String(processUid)})`,
      )
    }
  }

  const windowListIsNull = getField(probe, 'windowListIsNull') !== false
  const layer0Windows = getField(probe, 'layer0Windows')
  if (windowListIsNull || !Array.isArray(layer0Windows)) {
    failures.push('CGWindowListCopyWindowInfo() returned NULL or non-array')
  }

  const ownerCounts = countWindowOwners(layer0Windows)
  /** @type {string[]} */
  const detectedDialogs = []
  /** @type {string[]} */
  const survivingAppWindows = []
  if (Array.isArray(layer0Windows)) {
    for (const win of layer0Windows) {
      const ownerName = getField(win, 'ownerName')
      const ownerPid = getField(win, 'ownerPid')
      if (isString(ownerName) && DIALOG_WINDOW_OWNERS.has(ownerName)) {
        detectedDialogs.push(`${ownerName} (PID ${String(ownerPid)})`)
      }
      if (forbidAppWindows && isString(ownerName) && SURVIVING_APP_OWNERS.has(ownerName)) {
        survivingAppWindows.push(`${ownerName} (PID ${String(ownerPid)})`)
      }
    }
  }
  if (detectedDialogs.length > 0) {
    failures.push(`system/TCC dialog window(s) detected: ${detectedDialogs.join(', ')}`)
  }
  if (survivingAppWindows.length > 0) {
    failures.push(`surviving app window(s) after round: ${survivingAppWindows.join(', ')}`)
  }

  return {
    ok: failures.length === 0,
    dictIsNull,
    onConsole,
    loginDone,
    screenLockState,
    uidMatched,
    layer0WindowCount: Array.isArray(layer0Windows) ? layer0Windows.length : null,
    ownerCounts,
    detectedDialogs,
    survivingAppWindows,
    failures,
  }
}

/**
 * @param {string} phase
 * @param {string} outFile
 * @returns {Record<string, unknown>}
 */
export function runSessionProbe(phase, outFile) {
  const processUid = process.getuid !== undefined ? process.getuid() : null
  /** @type {number | null} */
  let devConsoleUid = null
  try {
    devConsoleUid = statSync('/dev/console').uid
  } catch {
    devConsoleUid = null
  }
  const res = spawnSync('osascript', ['-l', 'JavaScript', '-e', SESSION_PROBE_JXA], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  /** @type {unknown} */
  let parsed = null
  /** @type {string | null} */
  let parseError = null
  if (res.error === undefined && res.status === 0) {
    try {
      parsed = JSON.parse(res.stdout.trim())
    } catch (error) {
      parseError = `Failed to parse osascript JSON: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  const probe = {
    phase,
    timestamp: new Date().toISOString(),
    processUid,
    devConsoleUid,
    commandStatus: res.status,
    commandError: res.error?.message ?? parseError,
    stderr: res.stderr.trim(),
    dictIsNull: isRecord(parsed) ? getField(parsed, 'dictIsNull') !== false : true,
    session: isRecord(parsed) ? (getField(parsed, 'session') ?? null) : null,
    windowListIsNull: isRecord(parsed) ? getField(parsed, 'windowListIsNull') !== false : true,
    layer0WindowCount: isRecord(parsed) ? (getField(parsed, 'layer0WindowCount') ?? null) : null,
    layer0Windows: isRecord(parsed) ? (getField(parsed, 'layer0Windows') ?? null) : null,
  }
  const evaluation = evaluateSessionProbe(probe, { forbidAppWindows: phase === 'after' })
  const record = { ...probe, evaluation }
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, `${JSON.stringify(record, null, 2)}\n`)

  console.log(
    `[session-probe:${phase}] ok=${String(evaluation.ok)} dictIsNull=${String(evaluation.dictIsNull)} onConsole=${String(evaluation.onConsole)} loginDone=${String(evaluation.loginDone)} lock=${evaluation.screenLockState} uidMatched=${String(evaluation.uidMatched)} devConsoleUid=${String(devConsoleUid)} layer0Windows=${String(evaluation.layer0WindowCount)}`,
  )
  if (Array.isArray(probe.layer0Windows)) {
    for (const win of probe.layer0Windows) {
      console.log(
        `  layer0: owner=${JSON.stringify(getField(win, 'ownerName'))} pid=${String(getField(win, 'ownerPid'))} win=${String(getField(win, 'windowNumber'))} bounds=${JSON.stringify(getField(win, 'bounds'))}`,
      )
    }
  }
  if (evaluation.failures.length > 0) {
    console.log(`  failures: ${evaluation.failures.join('; ')}`)
  }
  return record
}

/**
 * @param {string} phase
 * @param {string} pngPath
 * @param {string} metaPath
 * @returns {Record<string, unknown>}
 */
export function runScreencapture(phase, pngPath, metaPath) {
  mkdirSync(dirname(pngPath), { recursive: true })
  mkdirSync(dirname(metaPath), { recursive: true })
  const res = spawnSync('screencapture', ['-x', pngPath], { encoding: 'utf8' })
  const fileCheck = isValidPngFile(pngPath)
  const record = {
    phase,
    timestamp: new Date().toISOString(),
    path: pngPath,
    status: res.status,
    error: res.error?.message ?? null,
    stderr: res.stderr.trim(),
    exists: fileCheck.exists,
    sizeBytes: fileCheck.sizeBytes,
    validPng: fileCheck.validPng,
    ok: res.error === undefined && res.status === 0 && fileCheck.validPng,
  }
  writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
  console.log(
    `[screencapture:${phase}] ok=${String(record.ok)} status=${String(record.status)} sizeBytes=${String(record.sizeBytes)} validPng=${String(record.validPng)}${record.stderr === '' ? '' : ` stderr=${record.stderr}`}`,
  )
  return record
}

/**
 * @param {string} appBundle
 * @param {string} expectedCommit
 * @param {string} [outFile]
 * @param {CheckBundleDeps} [deps]
 * @returns {{
 *   appBundle: string,
 *   expectedCommit: string,
 *   archs: string[],
 *   bccReleaseVersion: string | null,
 *   bccSourceCommit: string | null,
 *   bccSourceDirty: boolean | null,
 *   ok: boolean,
 *   failures: string[],
 * }}
 */
export function checkBundle(appBundle, expectedCommit, outFile, deps = {}) {
  /** @type {string[]} */
  const failures = []
  if (!/^[a-f0-9]{40}$/.test(expectedCommit)) {
    failures.push(`Expected 40-char lowercase hex commit, got ${JSON.stringify(expectedCommit)}`)
  }
  const binaryPath = join(appBundle, 'Contents/MacOS/Bitcoin Control Center')
  if (!existsSync(binaryPath)) {
    failures.push(`Missing executable at ${binaryPath}`)
  }
  /** @type {string[]} */
  let archs = []
  if (existsSync(binaryPath)) {
    const readArchs =
      deps.readArchs ??
      ((bin) => {
        const res = spawnSync('lipo', ['-archs', bin], { encoding: 'utf8' })
        if (res.error !== undefined || res.status !== 0) {
          return { ok: false, archs: [], error: res.error?.message ?? res.stderr.trim() }
        }
        return {
          ok: true,
          archs: res.stdout
            .trim()
            .split(/\s+/)
            .filter((item) => item.length > 0),
          error: null,
        }
      })
    const archResult = readArchs(binaryPath)
    if (!archResult.ok) {
      failures.push(`lipo -archs failed: ${archResult.error ?? 'unknown error'}`)
    } else {
      archs = archResult.archs
      if (!archs.includes('arm64')) {
        failures.push(`App binary is not arm64 (archs=${archs.join(',')})`)
      }
    }
  }

  const asarPath = join(appBundle, 'Contents/Resources/app.asar')
  /** @type {string | null} */
  let bccReleaseVersion = null
  /** @type {string | null} */
  let bccSourceCommit = null
  /** @type {boolean | null} */
  let bccSourceDirty = null
  if (!existsSync(asarPath)) {
    failures.push(`Missing ASAR archive at ${asarPath}`)
  } else {
    const pkgBytes = readAsarFile(asarPath, ['package.json'])
    if (pkgBytes === null) {
      failures.push(`Could not read package.json from ${asarPath}`)
    } else {
      try {
        /** @type {unknown} */
        const pkg = JSON.parse(pkgBytes.toString('utf8'))
        const rawRelease = getField(pkg, 'bccReleaseVersion')
        const rawCommit = getField(pkg, 'bccSourceCommit')
        const rawDirty = getField(pkg, 'bccSourceDirty')
        bccReleaseVersion = isString(rawRelease) ? rawRelease : null
        bccSourceCommit = isString(rawCommit) ? rawCommit : null
        bccSourceDirty = isBoolean(rawDirty) ? rawDirty : null
        if (bccSourceCommit !== expectedCommit) {
          failures.push(`Embedded bccSourceCommit (${String(bccSourceCommit)}) != expected (${expectedCommit})`)
        }
        if (bccSourceDirty !== false) {
          failures.push(`Embedded bccSourceDirty must be false (got ${String(bccSourceDirty)})`)
        }
      } catch (error) {
        failures.push(`Invalid package.json in ${asarPath}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const record = {
    appBundle,
    expectedCommit,
    archs,
    bccReleaseVersion,
    bccSourceCommit,
    bccSourceDirty,
    ok: failures.length === 0,
    failures,
  }
  if (outFile !== undefined && outFile !== '') {
    mkdirSync(dirname(outFile), { recursive: true })
    writeFileSync(outFile, `${JSON.stringify(record, null, 2)}\n`)
  }
  return record
}

/**
 * @param {string} line
 * @returns {number | null}
 */
function parseIsoTimestampFromLine(line) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s/.exec(line)
  if (match?.[1] === undefined) {
    return null
  }
  const ms = Date.parse(match[1])
  return Number.isFinite(ms) ? ms : null
}

/**
 * @param {readonly string[]} logLines
 * @param {string} phase
 * @param {string} runId
 * @returns {number | null}
 */
function extractShutdownMs(logLines, phase, runId) {
  if (phase === 'shutdown') {
    const startIdx = logLines.findIndex((line) => line.includes(`$ helpers/verify cleanup --run ${runId}`))
    if (startIdx === -1) {
      return null
    }
    const endIdx = logLines.findIndex((line, idx) => idx > startIdx && line.includes('helpers/verify cleanup exit='))
    if (endIdx === -1) {
      return null
    }
    const startMs = parseIsoTimestampFromLine(logLines[startIdx] ?? '')
    const endMs = parseIsoTimestampFromLine(logLines[endIdx] ?? '')
    return startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null
  }
  const passIdx = logLines.findIndex((line) => line.includes('desktop-shell PASS'))
  if (passIdx === -1) {
    return null
  }
  const doneIdx = logLines.findIndex(
    (line, idx) => idx > passIdx && (line.includes('Removed ') || line.includes('Logs kept in ')),
  )
  if (doneIdx === -1) {
    return null
  }
  const startMs = parseIsoTimestampFromLine(logLines[passIdx] ?? '')
  const endMs = parseIsoTimestampFromLine(logLines[doneIdx] ?? '')
  return startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null
}

/**
 * @param {number | null} ms
 * @returns {string}
 */
function formatDurationMs(ms) {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return 'n/a'
  }
  const totalSec = Math.round(ms / 100) / 10
  const mins = Math.floor(totalSec / 60)
  const secs = (totalSec - mins * 60).toFixed(1)
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
}

/**
 * @param {string} runEvidenceDir
 * @returns {boolean | null}
 */
function hasCleanVerifyShutdownLog(runEvidenceDir) {
  const logsDir = join(runEvidenceDir, 'logs')
  if (!existsSync(logsDir)) {
    return null
  }
  for (const name of readdirSync(logsDir)) {
    if (!name.endsWith('.log')) {
      continue
    }
    const content = readFileSync(join(logsDir, name), 'utf8')
    if (content.includes('verify-shutdown:clean')) {
      return true
    }
  }
  return false
}

/**
 * @param {unknown} entry
 * @param {{ prefix: string, commit: string, roundDir: string, evidenceRoot: string }} context
 * @returns {JudgedRun}
 */
function judgeRun(entry, context) {
  const { prefix, commit, roundDir, evidenceRoot } = context
  const rawRun = getField(entry, 'run')
  const rawVariant = getField(entry, 'variant')
  const rawPhase = getField(entry, 'phase')
  const rawReason = getField(entry, 'reason')
  const rawDuration = getField(entry, 'durationMs')
  const runId = isString(rawRun) ? rawRun : '(unknown)'
  const variant = isString(rawVariant) ? rawVariant : '(unknown)'
  const phase = isString(rawPhase) ? rawPhase : '(unknown)'
  const recipe = getField(entry, 'recipe')
  const lane = getField(entry, 'lane')
  const result = getField(entry, 'result')
  const reason = isString(rawReason) ? rawReason : ''
  const durationMs = isNumber(rawDuration) ? rawDuration : null

  /** @type {string[]} */
  const failures = []
  /** @type {number | null} */
  let windowsBefore = null
  /** @type {number | null} */
  let windowsAfter = null
  /** @type {number | null} */
  let windowsAfterSecond = null
  let driverOk = false
  let cleanupOk = false
  /** @type {number | null} */
  let shutdownMs = null

  const prefixPattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-w\\d+$`)
  if (!prefixPattern.test(runId)) {
    failures.push(`run ID ${runId} does not match prefix ${prefix}-w<N>`)
  }
  if (recipe !== 'desktop-shell') {
    failures.push(`expected recipe desktop-shell, got ${String(recipe)}`)
  }
  if (lane !== 'electron') {
    failures.push(`expected lane electron, got ${String(lane)}`)
  }
  if (getField(entry, 'buildTreeMatch') !== true) {
    failures.push(`buildTreeMatch is not true (${String(getField(entry, 'buildTreeMatch'))})`)
  }
  if (getField(entry, 'doctorPassed') !== true) {
    failures.push(`doctorPassed is not true (${String(getField(entry, 'doctorPassed'))})`)
  }
  if (getField(entry, 'evidenceExists') !== true) {
    failures.push(`evidenceExists is not true (${String(getField(entry, 'evidenceExists'))})`)
  }
  if (getField(entry, 'logFileExists') !== true) {
    failures.push(`logFileExists is not true (${String(getField(entry, 'logFileExists'))})`)
  }

  const runEvidenceDir = join(evidenceRoot, runId)
  const cleanShutdownMarker = hasCleanVerifyShutdownLog(runEvidenceDir)

  const evidenceFile = join(runEvidenceDir, 'evidence.json')
  const reportFile = join(runEvidenceDir, 'report.md')
  const evidenceRes = readJsonFileSafe(evidenceFile)
  if (!evidenceRes.ok) {
    failures.push(evidenceRes.error)
  }
  if (!existsSync(reportFile) || statSync(reportFile).size === 0) {
    failures.push(`missing or empty report.md at ${reportFile}`)
  }

  /** @type {string | null} */
  let attemptDir = null
  let evidenceVerified = false
  if (evidenceRes.ok && isRecord(evidenceRes.value)) {
    const ev = evidenceRes.value
    if (getField(ev, 'runId') !== runId) {
      failures.push(`evidence.json runId (${String(getField(ev, 'runId'))}) != ${runId}`)
    }
    if (getField(ev, 'commit') !== commit) {
      failures.push(`evidence.json commit (${String(getField(ev, 'commit'))}) != ${commit}`)
    }
    if (getField(ev, 'dirty') !== false) {
      failures.push(`evidence.json dirty is ${String(getField(ev, 'dirty'))}`)
    }
    if (getField(ev, 'app') !== 'electron-packaged') {
      failures.push(`evidence.json app is ${String(getField(ev, 'app'))}, expected electron-packaged`)
    }
    const bundle = getField(ev, 'bundle')
    if (!isRecord(bundle) || getField(bundle, 'commit') !== commit || getField(bundle, 'dirty') !== false) {
      failures.push(
        `evidence.json bundle provenance invalid (commit=${String(getField(bundle, 'commit'))}, dirty=${String(getField(bundle, 'dirty'))})`,
      )
    }
    const attempts = getField(ev, 'attempts')
    const desktopAttempts = Array.isArray(attempts)
      ? attempts.filter((item) => isRecord(item) && getField(item, 'recipe') === 'desktop-shell')
      : []
    /** @type {unknown} */
    const latestAttempt = desktopAttempts.at(-1)
    if (!isRecord(latestAttempt)) {
      failures.push('evidence.json has no desktop-shell attempt')
    } else {
      const outcome = getField(latestAttempt, 'outcome')
      if (!isRecord(outcome) || getField(outcome, 'status') !== 'verified') {
        failures.push(
          `latest desktop-shell attempt status is ${String(getField(outcome, 'status'))}, expected verified`,
        )
      } else {
        evidenceVerified = true
      }
      const attemptNum = getField(latestAttempt, 'number')
      if (isNumber(attemptNum) && Number.isInteger(attemptNum) && attemptNum > 0) {
        attemptDir = join(runEvidenceDir, 'desktop-shell', `attempt-${attemptNum}`)
      } else {
        failures.push(`invalid attempt number in evidence.json: ${String(attemptNum)}`)
      }
    }
  }

  let traceOk = false
  let pinHashOk = false
  let doctorAfterOk = false

  if (attemptDir === null || !existsSync(attemptDir)) {
    failures.push(`missing desktop-shell attempt directory (${String(attemptDir)})`)
  } else {
    const traceFile = join(attemptDir, 'trace.md')
    if (!existsSync(traceFile)) {
      failures.push(`missing trace.md at ${traceFile}`)
    } else {
      const traceText = readFileSync(traceFile, 'utf8')
      /** @type {string[]} */
      const traceFailures = []
      if (traceText.includes('Stopped →')) {
        traceFailures.push('trace.md recorded a driver failure (Stopped →)')
      }
      const hideMatches = [...traceText.matchAll(/^Close to hide: windowsBefore=(\d+), windowsAfter=(\d+)$/gm)]
      if (hideMatches.length !== 1) {
        traceFailures.push(`expected exactly 1 "Close to hide" line in trace.md, found ${hideMatches.length}`)
      } else {
        windowsBefore = Number(hideMatches[0]?.[1])
        windowsAfter = Number(hideMatches[0]?.[2])
        if (windowsBefore !== 1 || windowsAfter !== 0) {
          traceFailures.push(`window counts before/after hide must be 1 -> 0, got ${windowsBefore} -> ${windowsAfter}`)
        }
      }
      const restoreMatches = [...traceText.matchAll(/^Second instance restore: windowsAfterSecond=(\d+)$/gm)]
      if (restoreMatches.length !== 1) {
        traceFailures.push(
          `expected exactly 1 "Second instance restore" line in trace.md, found ${restoreMatches.length}`,
        )
      } else {
        windowsAfterSecond = Number(restoreMatches[0]?.[1])
        if (windowsAfterSecond !== 1) {
          traceFailures.push(`window count after second-instance restore must be 1, got ${windowsAfterSecond}`)
        }
      }

      const hideIdx = traceText.indexOf('Close to hide:')
      const restoreIdx = traceText.indexOf('Second instance restore:')
      const settingsIdx = traceText.indexOf('settings-security →')
      const profilesIdx = traceText.indexOf('Read-only query profiles → 1 row(s)')
      const doctorIdx = traceText.indexOf('Doctor ok=true')
      if (settingsIdx === -1) {
        traceFailures.push('trace.md missing settings-security snap line')
      }
      if (profilesIdx === -1) {
        traceFailures.push('trace.md missing post-settings profiles SQLite query line')
      }
      if (doctorIdx === -1) {
        traceFailures.push('trace.md missing "Doctor ok=true" line')
      }
      if (
        hideIdx !== -1 &&
        restoreIdx !== -1 &&
        settingsIdx !== -1 &&
        profilesIdx !== -1 &&
        doctorIdx !== -1 &&
        !(hideIdx < restoreIdx && restoreIdx < settingsIdx && settingsIdx < profilesIdx && profilesIdx < doctorIdx)
      ) {
        traceFailures.push('trace.md checkpoint ordering is invalid')
      }
      traceOk = traceFailures.length === 0
      failures.push(...traceFailures)
    }

    const storedFile = join(attemptDir, 'stored.json')
    const storedRes = readJsonFileSafe(storedFile)
    if (!storedRes.ok) {
      failures.push(storedRes.error)
    } else {
      const profiles = getField(storedRes.value, 'profiles')
      /** @type {unknown} */
      const firstRow = Array.isArray(profiles) ? profiles[0] : null
      const pinHashLen = Number(getField(firstRow, 'pin_hash_len') ?? 0)
      const failedAttempts = getField(firstRow, 'failed_attempts')
      if (!Array.isArray(profiles) || profiles.length === 0 || !(pinHashLen > 0) || failedAttempts !== 0) {
        failures.push(
          `stored.json profiles pin-hash check failed (pin_hash_len=${String(pinHashLen)}, failed_attempts=${String(failedAttempts)})`,
        )
      } else {
        pinHashOk = true
      }
    }

    const doctorFile = join(attemptDir, 'doctor-after.txt')
    if (!existsSync(doctorFile)) {
      failures.push(`missing doctor-after.txt at ${doctorFile}`)
    } else {
      const doctorLines = readFileSync(doctorFile, 'utf8')
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => line.trim() !== '')
      /** @type {string[]} */
      const doctorFailures = []
      if (doctorLines.length === 0) {
        doctorFailures.push('doctor-after.txt is empty')
      }
      for (const line of doctorLines) {
        if (!line.startsWith('PASS  ')) {
          doctorFailures.push(`doctor-after.txt has non-PASS line: ${line}`)
        }
      }
      for (const checkName of REQUIRED_DOCTOR_CHECKS) {
        const expectedPrefix = `PASS  ${checkName}`
        if (!doctorLines.some((line) => line.startsWith(expectedPrefix))) {
          doctorFailures.push(`doctor-after.txt missing "${expectedPrefix}"`)
        }
      }
      doctorAfterOk = doctorFailures.length === 0
      failures.push(...doctorFailures)
    }
  }

  driverOk = evidenceVerified && traceOk && pinHashOk && doctorAfterOk

  const rawLogFileVal = getField(entry, 'logFile')
  const rawLogFile = isString(rawLogFileVal) ? rawLogFileVal : ''
  const logFilePath = rawLogFile === '' ? '' : join(roundDir, basename(rawLogFile))
  /** @type {string[]} */
  const cleanupFailures = []
  /** @type {string | null} */
  let dockerAudit = null
  if (logFilePath === '' || !existsSync(logFilePath)) {
    cleanupFailures.push(`missing worker log at ${logFilePath === '' ? '(empty)' : logFilePath}`)
  } else {
    const logContent = readFileSync(logFilePath, 'utf8')
    const logLines = logContent.split('\n')
    shutdownMs = extractShutdownMs(logLines, phase, runId)

    if (!logLines.some((line) => line.includes('desktop-shell PASS'))) {
      cleanupFailures.push('worker log missing "desktop-shell PASS"')
    }
    if (
      logLines.some(
        (line) => line.includes('FAILURE:') || line.includes('CLEANUP EXCEPTION:') || line.includes('WORKER CRASH:'),
      )
    ) {
      cleanupFailures.push('worker log recorded a runtime failure or cleanup exception')
    }
    if (phase === 'shutdown') {
      if (!logLines.some((line) => line.includes('cleanup CLI exit=0'))) {
        cleanupFailures.push('shutdown cleanup CLI command did not exit 0')
      }
      if (!logLines.some((line) => line.includes('Removed '))) {
        cleanupFailures.push('shutdown cleanup CLI did not confirm scratch removal')
      }
    } else if (phase === 'regression') {
      if (logLines.some((line) => line.includes('cleanupRunResources errors:'))) {
        cleanupFailures.push('cleanupRunResources reported errors')
      }
      if (!logLines.some((line) => line.includes('Removed '))) {
        cleanupFailures.push('cleanupRunResources did not confirm scratch removal')
      }
    }

    const auditLines = logLines
      .map((line) =>
        /\bcleanup scratch_exists=(true|false) survivors=\[([^\]]*)\] listeners=\[([^\]]*)\] containers=\[([^\]]*)\] docker_audit=(checked|not-applicable-no-docker) errors=\[([^\]]*)\]$/.exec(
          line,
        ),
      )
      .filter((match) => match !== null)

    if (auditLines.length !== 1) {
      cleanupFailures.push(`expected 1 per-run cleanup audit line in worker log, found ${auditLines.length}`)
    } else {
      const match = auditLines[0]
      const scratchExists = match?.[1]
      const survivors = match?.[2] ?? ''
      const listeners = match?.[3] ?? ''
      const containers = match?.[4] ?? ''
      const parsedDockerAudit = match?.[5] ?? ''
      const errorsRaw = match?.[6] ?? ''
      if (scratchExists !== 'false') {
        cleanupFailures.push(`per-run audit scratch_exists=${String(scratchExists)}`)
      }
      if (survivors !== '') {
        cleanupFailures.push(`per-run audit surviving processes: [${survivors}]`)
      }
      if (listeners !== '') {
        cleanupFailures.push(`per-run audit surviving listeners: [${listeners}]`)
      }
      if (containers !== '') {
        cleanupFailures.push(`per-run audit surviving containers: [${containers}]`)
      }
      if (!VALID_DOCKER_AUDIT_VALUES.has(parsedDockerAudit)) {
        cleanupFailures.push(`per-run audit invalid docker_audit=${JSON.stringify(parsedDockerAudit)}`)
      } else {
        dockerAudit = parsedDockerAudit
      }
      const auditErrors = errorsRaw === '' ? [] : errorsRaw.split('; ')
      if (auditErrors.length > 0) {
        cleanupFailures.push(`per-run audit has errors: [${errorsRaw}]`)
      }

      if (result !== 'Verified') {
        cleanupFailures.push(`expected Verified row result, got ${String(result)} (reason=${JSON.stringify(reason)})`)
      } else if (getField(entry, 'cleanupClean') !== true || reason !== '' || auditErrors.length !== 0) {
        cleanupFailures.push(`Verified row inconsistent with cleanup state (reason=${JSON.stringify(reason)})`)
      }
    }
  }

  cleanupOk = cleanupFailures.length === 0
  failures.push(...cleanupFailures)

  return {
    runId,
    variant,
    phase,
    durationMs,
    shutdownMs,
    cleanShutdownMarker,
    windowsBefore,
    windowsAfter,
    windowsAfterSecond,
    tripleText:
      windowsBefore === null || windowsAfter === null || windowsAfterSecond === null
        ? `${windowsBefore ?? '?'} → ${windowsAfter ?? '?'} → ${windowsAfterSecond ?? '?'}`
        : `${windowsBefore} → ${windowsAfter} → ${windowsAfterSecond}`,
    exactTriple: windowsBefore === 1 && windowsAfter === 0 && windowsAfterSecond === 1,
    driverOk,
    cleanupOk,
    dockerAudit,
    ok: failures.length === 0,
    failures,
  }
}

/**
 * @param {S1JudgeReport} report
 * @returns {string}
 */
export function formatSummaryMarkdown(report) {
  const lines = [
    `## S1 Window-Count Spike — \`${report.image}\` (${report.ok ? 'PASS' : 'FAIL'})`,
    '',
    `- **Commit:** \`${report.commit}\``,
    `- **Prefix:** \`${report.prefix}\``,
    `- **Round wall time:** ${formatDurationMs(report.wallTimeMs)}`,
    `- **Verdict:** **${report.ok ? 'PASS (exact 1 → 0 → 1 on all 3 runs)' : 'FAIL'}**`,
    '',
    '### Desktop-shell runs',
    '',
    '| Run ID | Variant | Window triple (before → hide → restore) | Driver / PIN / Doctor | Cleanup & Audit | Run time | Shutdown time | Status |',
    '|---|---|---|---|---|---|---|---|',
  ]

  if (report.runs.length === 0) {
    lines.push('| (none) | — | — | FAIL | FAIL | — | — | FAIL |')
  } else {
    for (const run of report.runs) {
      const shutdownCell =
        run.shutdownMs === null
          ? 'n/a'
          : `${formatDurationMs(run.shutdownMs)}${run.cleanShutdownMarker === true ? ' (clean)' : ''}`
      lines.push(
        `| \`${run.runId}\` | \`${run.variant}\` | \`${run.tripleText}\` | ${run.driverOk ? 'PASS' : 'FAIL'} | ${run.cleanupOk ? 'PASS' : 'FAIL'} | ${formatDurationMs(run.durationMs)} | ${shutdownCell} | ${run.ok ? 'PASS' : 'FAIL'} |`,
      )
    }
  }

  lines.push('', '### Host-wide leftovers audit', '')
  if (report.leftovers === null) {
    lines.push('- Missing `round-summary.json` leftovers record.')
  } else {
    lines.push(
      `- Scratch remaining: \`${report.leftovers.scratchRemaining.length}\` | Processes: \`${report.leftovers.roundProcesses.length}\` | Listeners: \`${report.leftovers.roundListeners.length}\` | Containers: \`${report.leftovers.containers.length}\` | Checked ports/PIDs: \`${report.leftovers.checkedPorts}/${report.leftovers.checkedPids}\``,
      `- Audit errors: ${report.leftovers.auditErrors.length === 0 ? '`none`' : report.leftovers.auditErrors.map((e) => `\`${e}\``).join(', ')}`,
    )
  }

  lines.push(
    '',
    '### GUI session probes & system-wide layer-0 windows',
    '',
    '| Phase | Dict | On console | Login done | Screen lock | UID match | Layer-0 windows | Detected dialogs | Status |',
    '|---|---|---|---|---|---|---|---|---|',
  )
  for (const probe of report.sessions) {
    const dialogsText =
      probe.evaluation.detectedDialogs.length === 0 ? 'none' : probe.evaluation.detectedDialogs.join(', ')
    lines.push(
      `| \`${probe.phase}\` | ${probe.evaluation.dictIsNull ? 'NULL' : 'valid'} | ${String(probe.evaluation.onConsole)} | ${String(probe.evaluation.loginDone)} | \`${probe.evaluation.screenLockState}\` | ${String(probe.evaluation.uidMatched)} | \`${String(probe.evaluation.layer0WindowCount)}\` | ${dialogsText} | ${probe.evaluation.ok ? 'PASS' : 'FAIL'} |`,
    )
  }

  for (const probe of report.sessions) {
    const owners = Object.entries(probe.evaluation.ownerCounts)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([owner, count]) => `\`${owner}\` (${count})`)
    lines.push(`- **${probe.phase}** layer-0 owners: ${owners.length === 0 ? '_(none)_' : owners.join(', ')}`)
  }

  if (report.failures.length > 0) {
    lines.push('', '### Failures', '')
    for (const failure of report.failures) {
      lines.push(`- ${failure}`)
    }
  }

  return `${lines.join('\n')}\n`
}

/**
 * @param {JudgeS1Options} options
 * @returns {{ report: S1JudgeReport, summaryMarkdown: string }}
 */
export function judgeS1(options) {
  const { image, prefix, commit, roundDir, evidenceRoot, diagDir, summaryFile, reportOut } = options
  /** @type {string[]} */
  const failures = []

  const bundleRes = readJsonFileSafe(join(diagDir, 'bundle-check.json'))
  if (!bundleRes.ok || !isRecord(bundleRes.value)) {
    failures.push(`bundle check missing or invalid: ${bundleRes.error ?? 'not an object'}`)
  } else {
    const b = bundleRes.value
    const archs = asStringArray(getField(b, 'archs'))
    if (
      getField(b, 'ok') !== true ||
      getField(b, 'expectedCommit') !== commit ||
      getField(b, 'bccSourceCommit') !== commit ||
      getField(b, 'bccSourceDirty') !== false ||
      archs === null ||
      !archs.includes('arm64')
    ) {
      failures.push(`bundle check did not pass for commit ${commit}`)
    }
  }

  /** @type {Array<{ phase: string, evaluation: SessionEvaluation }>} */
  const sessions = []
  for (const phase of ['before', 'pre-launch', 'after']) {
    const probePath = join(diagDir, `session-${phase}.json`)
    const probeRes = readJsonFileSafe(probePath)
    if (!probeRes.ok) {
      const evaluation = evaluateSessionProbe(null, { forbidAppWindows: phase === 'after' })
      sessions.push({ phase, evaluation })
      failures.push(`session-${phase}: ${probeRes.error}`)
    } else {
      const evaluation = evaluateSessionProbe(probeRes.value, { forbidAppWindows: phase === 'after' })
      sessions.push({ phase, evaluation })
      for (const f of evaluation.failures) {
        failures.push(`session-${phase}: ${f}`)
      }
    }
  }

  for (const phase of ['before', 'after']) {
    const metaPath = join(diagDir, `screencapture-${phase}.json`)
    const pngPath = join(diagDir, `screen-${phase}.png`)
    const metaRes = readJsonFileSafe(metaPath)
    if (!metaRes.ok || !isRecord(metaRes.value)) {
      failures.push(`screencapture-${phase}: ${metaRes.error ?? 'invalid metadata'}`)
    } else if (getField(metaRes.value, 'status') !== 0 || getField(metaRes.value, 'error') !== null) {
      failures.push(
        `screencapture-${phase} failed (status=${String(getField(metaRes.value, 'status'))}, error=${String(getField(metaRes.value, 'error'))})`,
      )
    }
    const pngCheck = isValidPngFile(pngPath)
    if (!pngCheck.validPng) {
      failures.push(
        `screen-${phase}.png is missing or not a valid PNG (exists=${String(pngCheck.exists)}, size=${pngCheck.sizeBytes})`,
      )
    }
  }

  /** @type {number | null} */
  let wallTimeMs = null
  /** @type {LeftoversSnapshot | null} */
  let leftovers = null
  /** @type {string | null} */
  let summaryDockerAudit = null
  const summaryRes = readJsonFileSafe(join(roundDir, 'round-summary.json'))
  if (!summaryRes.ok || !isRecord(summaryRes.value)) {
    failures.push(`round-summary.json missing or invalid: ${summaryRes.error ?? 'not an object'}`)
  } else {
    const summary = summaryRes.value
    const rawWallTime = getField(summary, 'wallTimeMs')
    wallTimeMs = isNumber(rawWallTime) ? rawWallTime : null
    if (getField(summary, 'prefix') !== prefix) {
      failures.push(`round-summary.json prefix (${String(getField(summary, 'prefix'))}) != ${prefix}`)
    }
    const verdict = getField(summary, 'verdict')
    if (verdict !== 'PARTIAL') {
      failures.push(`round-summary.json verdict is ${String(verdict)}, expected PARTIAL`)
    }
    if (getField(summary, 'ledgerCount') !== 3) {
      failures.push(`round-summary.json ledgerCount is ${String(getField(summary, 'ledgerCount'))}, expected 3`)
    }
    if (getField(summary, 'verifiedCount') !== 3) {
      failures.push(`round-summary.json verifiedCount is ${String(getField(summary, 'verifiedCount'))}, expected 3`)
    }
    if (getField(summary, 'failedCount') !== 0) {
      failures.push(`round-summary.json failedCount is ${String(getField(summary, 'failedCount'))}, expected 0`)
    }
    const parityFailures = getField(summary, 'parityFailures')
    if (!Array.isArray(parityFailures) || parityFailures.length > 0) {
      failures.push(`round-summary.json parityFailures must be empty, got ${JSON.stringify(parityFailures)}`)
    }

    const stamps = getField(summary, 'stamps')
    if (!isRecord(stamps)) {
      failures.push('round-summary.json missing stamps')
    } else {
      if (getField(stamps, 'startCommit') !== commit || getField(stamps, 'endCommit') !== commit) {
        failures.push(
          `round-summary.json commit mismatch (start=${String(getField(stamps, 'startCommit'))}, end=${String(getField(stamps, 'endCommit'))}, expected=${commit})`,
        )
      }
      if (getField(stamps, 'startTree') !== getField(stamps, 'endTree')) {
        failures.push('round-summary.json tree changed during round')
      }
      if (getField(stamps, 'startCodeTree') !== getField(stamps, 'endCodeTree')) {
        failures.push('round-summary.json code tree changed during round')
      }
      if (getField(stamps, 'startStatus') !== '' || getField(stamps, 'endStatus') !== '') {
        failures.push('round-summary.json recorded a dirty working tree')
      }
      const mismatches = getField(stamps, 'runBuildTreeMismatches')
      if (!Array.isArray(mismatches) || mismatches.length > 0) {
        failures.push(`round-summary.json runBuildTreeMismatches non-empty: ${JSON.stringify(mismatches)}`)
      }
    }

    const rawSummaryDockerAudit = getField(summary, 'dockerAudit')
    if (!isString(rawSummaryDockerAudit) || !VALID_DOCKER_AUDIT_VALUES.has(rawSummaryDockerAudit)) {
      failures.push(`round-summary.json missing or invalid dockerAudit: ${String(rawSummaryDockerAudit)}`)
    } else {
      summaryDockerAudit = rawSummaryDockerAudit
    }

    const rawLeftovers = getField(summary, 'leftovers')
    if (!isRecord(rawLeftovers)) {
      failures.push('round-summary.json missing leftovers')
    } else {
      const scratchRemaining = asStringArray(getField(rawLeftovers, 'scratchRemaining'))
      const roundProcesses = asStringArray(getField(rawLeftovers, 'roundProcesses'))
      const containers = asStringArray(getField(rawLeftovers, 'containers'))
      const roundListeners = asStringArray(getField(rawLeftovers, 'roundListeners'))
      const auditErrors = asStringArray(getField(rawLeftovers, 'auditErrors'))
      const checkedPorts = getField(rawLeftovers, 'checkedPorts')
      const checkedPids = getField(rawLeftovers, 'checkedPids')
      const leftoversDockerAudit = getField(rawLeftovers, 'dockerAudit')

      if (
        scratchRemaining === null ||
        roundProcesses === null ||
        containers === null ||
        roundListeners === null ||
        auditErrors === null
      ) {
        failures.push('round-summary.json leftovers has malformed fields')
      } else {
        leftovers = {
          scratchRemaining,
          roundProcesses,
          containers,
          roundListeners,
          auditErrors,
          checkedPorts: isNumber(checkedPorts) ? checkedPorts : 0,
          checkedPids: isNumber(checkedPids) ? checkedPids : 0,
        }
        if (scratchRemaining.length > 0) {
          failures.push(`host-wide leftover scratch directories: ${scratchRemaining.join(', ')}`)
        }
        if (roundProcesses.length > 0) {
          failures.push(`host-wide leftover processes: ${roundProcesses.join('; ')}`)
        }
        if (containers.length > 0) {
          failures.push(`host-wide leftover containers: ${containers.join(', ')}`)
        }
        if (roundListeners.length > 0) {
          failures.push(`host-wide leftover listeners: ${roundListeners.join('; ')}`)
        }
        if (!isNumber(checkedPorts) || checkedPorts <= 0 || !isNumber(checkedPids) || checkedPids <= 0) {
          failures.push(
            `host-wide leftovers audit checked too few resources (ports=${String(checkedPorts)}, pids=${String(checkedPids)})`,
          )
        }
        if (
          !isString(leftoversDockerAudit) ||
          !VALID_DOCKER_AUDIT_VALUES.has(leftoversDockerAudit) ||
          leftoversDockerAudit !== summaryDockerAudit
        ) {
          failures.push(
            `host-wide leftovers missing or mismatched dockerAudit: ${String(leftoversDockerAudit)} (summary=${String(summaryDockerAudit)})`,
          )
        }
        if (auditErrors.length > 0) {
          failures.push(`host-wide leftovers audit errors: ${auditErrors.join('; ')}`)
        }
      }
    }
  }

  const leftoversLogPath = join(roundDir, 'leftovers.log')
  if (!existsSync(leftoversLogPath)) {
    failures.push(`missing leftovers.log at ${leftoversLogPath}`)
  } else {
    const leftoversLines = readFileSync(leftoversLogPath, 'utf8').split(/\r?\n/)
    for (const requiredLine of [
      'Scratch remaining: []',
      'Round processes remaining: []',
      'bcc-verify containers remaining: []',
      'Round listeners remaining: []',
    ]) {
      if (!leftoversLines.includes(requiredLine)) {
        failures.push(`leftovers.log missing "${requiredLine}"`)
      }
    }
    const observerErrorLines = leftoversLines.filter((line) => line.startsWith('Observer errors:'))
    if (observerErrorLines.length !== 1 || observerErrorLines[0] !== 'Observer errors: []') {
      failures.push(
        `leftovers.log expected exactly one "Observer errors: []" line, found ${JSON.stringify(observerErrorLines)}`,
      )
    }
    const dockerAuditLines = leftoversLines.filter((line) => line.startsWith('Docker audit:'))
    const dockerAuditLine = dockerAuditLines[0]
    if (dockerAuditLines.length !== 1 || dockerAuditLine === undefined) {
      failures.push(`leftovers.log expected exactly one "Docker audit:" line, found ${dockerAuditLines.length}`)
    } else if (summaryDockerAudit !== null) {
      if (dockerAuditLine !== `Docker audit: ${summaryDockerAudit}`) {
        failures.push(
          `leftovers.log "${dockerAuditLine}" disagrees with round-summary.json dockerAudit=${summaryDockerAudit}`,
        )
      }
    } else if (
      dockerAuditLine !== 'Docker audit: checked' &&
      dockerAuditLine !== 'Docker audit: not-applicable-no-docker'
    ) {
      failures.push(`leftovers.log invalid Docker audit line: ${JSON.stringify(dockerAuditLine)}`)
    }
  }

  /** @type {JudgedRun[]} */
  const runs = []
  const resultsPath = join(roundDir, 'results.jsonl')
  if (!existsSync(resultsPath)) {
    failures.push(`missing results.jsonl at ${resultsPath}`)
  } else {
    const rawLines = readFileSync(resultsPath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (rawLines.length !== 3) {
      failures.push(`expected exactly 3 rows in results.jsonl, found ${rawLines.length}`)
    }
    /** @type {Set<string>} */
    const seenRunIds = new Set()
    /** @type {string[]} */
    const seenVariantPhases = []
    for (const [idx, line] of rawLines.entries()) {
      /** @type {unknown} */
      let parsedEntry
      try {
        parsedEntry = JSON.parse(line)
      } catch (error) {
        failures.push(
          `results.jsonl line ${idx + 1} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }
      const judged = judgeRun(parsedEntry, { prefix, commit, roundDir, evidenceRoot })
      runs.push(judged)
      if (seenRunIds.has(judged.runId)) {
        failures.push(`duplicate run ID in results.jsonl: ${judged.runId}`)
      }
      seenRunIds.add(judged.runId)
      seenVariantPhases.push(`${judged.variant}:${judged.phase}`)
      for (const f of judged.failures) {
        failures.push(`${judged.runId} (${judged.variant}): ${f}`)
      }
    }
    const expectedKeys = EXPECTED_RUN_VARIANTS.map((v) => `${v.variant}:${v.phase}`).sort()
    const observedKeys = [...seenVariantPhases].sort()
    if (JSON.stringify(observedKeys) !== JSON.stringify(expectedKeys)) {
      failures.push(`expected variants ${expectedKeys.join(', ')}, observed ${observedKeys.join(', ')}`)
    }
    let sawCheckedDockerAudit = false
    /** @type {Array<{ label: string, dockerAudit: string | null }>} */
    const auditSequence = [
      ...runs.map((run) => ({ label: run.runId, dockerAudit: run.dockerAudit })),
      ...(summaryDockerAudit === null ? [] : [{ label: 'round-summary.json', dockerAudit: summaryDockerAudit }]),
    ]
    for (const step of auditSequence) {
      if (step.dockerAudit === 'checked') {
        sawCheckedDockerAudit = true
      } else if (step.dockerAudit === 'not-applicable-no-docker' && sawCheckedDockerAudit) {
        failures.push(`docker_audit regressed from checked to not-applicable-no-docker at ${step.label}`)
      }
    }
  }

  /** @type {S1JudgeReport} */
  const report = {
    image,
    prefix,
    commit,
    wallTimeMs,
    ok: failures.length === 0,
    runs,
    leftovers,
    sessions,
    failures,
  }

  const summaryMarkdown = formatSummaryMarkdown(report)
  if (reportOut !== undefined && reportOut !== '') {
    mkdirSync(dirname(reportOut), { recursive: true })
    writeFileSync(reportOut, `${JSON.stringify(report, null, 2)}\n`)
  }
  if (summaryFile !== undefined && summaryFile !== '') {
    mkdirSync(dirname(summaryFile), { recursive: true })
    writeFileSync(summaryFile, summaryMarkdown, { flag: 'a' })
  }

  return { report, summaryMarkdown }
}

/**
 * @param {readonly string[]} args
 * @returns {Map<string, string>}
 */
function parseFlagMap(args) {
  /** @type {Map<string, string>} */
  const flags = new Map()
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === undefined || !token.startsWith('--')) {
      throw new Error(`Unexpected argument: ${String(token)}`)
    }
    const value = args[i + 1]
    if (value === undefined) {
      throw new Error(`Missing value for flag ${token}`)
    }
    flags.set(token.slice(2), value)
    i += 1
  }
  return flags
}

/**
 * @param {Map<string, string>} flags
 * @param {string} name
 * @returns {string}
 */
function requireFlag(flags, name) {
  const value = flags.get(name)
  if (value === undefined || value === '') {
    throw new Error(`Missing required flag --${name}`)
  }
  return value
}

const entry = process.argv[1]
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'session-probe') {
    const [phase, outFile] = rest
    if (phase === undefined || outFile === undefined) {
      throw new Error('Usage: verify-s1.mjs session-probe <phase> <out-file>')
    }
    runSessionProbe(phase, outFile)
  } else if (command === 'screencapture') {
    const [phase, pngPath, metaPath] = rest
    if (phase === undefined || pngPath === undefined || metaPath === undefined) {
      throw new Error('Usage: verify-s1.mjs screencapture <phase> <png-path> <meta-path>')
    }
    runScreencapture(phase, pngPath, metaPath)
  } else if (command === 'check-bundle') {
    const [appBundle, expectedCommit, outFile] = rest
    if (appBundle === undefined || expectedCommit === undefined) {
      throw new Error('Usage: verify-s1.mjs check-bundle <app-bundle> <expected-commit> [out-file]')
    }
    const result = checkBundle(appBundle, expectedCommit, outFile)
    console.log(JSON.stringify(result, null, 2))
    if (!result.ok) {
      process.exitCode = 1
    }
  } else if (command === 'judge') {
    const flags = parseFlagMap(rest)
    const { report, summaryMarkdown } = judgeS1({
      image: requireFlag(flags, 'image'),
      prefix: requireFlag(flags, 'prefix'),
      commit: requireFlag(flags, 'commit'),
      roundDir: requireFlag(flags, 'round-dir'),
      evidenceRoot: requireFlag(flags, 'evidence-root'),
      diagDir: requireFlag(flags, 'diag-dir'),
      summaryFile: flags.get('summary-file'),
      reportOut: flags.get('report-out'),
    })
    console.log(summaryMarkdown)
    if (!report.ok) {
      process.exitCode = 1
    }
  } else {
    throw new Error(`Unknown command: ${String(command)}`)
  }
}
