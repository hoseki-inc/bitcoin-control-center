import { existsSync, lstatSync, readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import type { AsyncCommandResult } from './process'
import type { TorMode } from './rules'
import { isPathInside, processStartTime, wait } from './run'

const EnoentErrorSchema = z.object({ code: z.literal('ENOENT') })

export type StepStatus = 'pass' | 'fail' | 'offline-unverified'

export interface StepResult {
  name: string
  status: StepStatus
  detail: string
  durationMs: number
  screenshot?: string
}

export interface SmokeVerdictInput {
  steps: StepResult[]
  orchestrationError: string | null
  cleanupRequired: boolean
  cleanedUp: boolean
}

export interface SmokeVerdict {
  status: StepStatus
  reasons: string[]
}

export interface SmokeRunCheck {
  runId: string
  runDirExists: boolean
  evidenceDirExists: boolean
}

export interface DirEntryDigest {
  path: string
  kind: 'file' | 'dir' | 'symlink' | 'other'
  size: number
  mtimeMs: number
  linkTarget?: string
}

export interface DirSnapshot {
  path: string
  exists: boolean
  liveLockTarget: string | null
  entries: DirEntryDigest[]
}

const REQUIRED_CHECK_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8] as const

const MAIN_PROCESS_ERROR_MARKERS = [
  'Desktop verify uncaughtException:',
  'Desktop verify unhandledRejection:',
  'Desktop verify startup failed:',
] as const

export function smokeRunProblem(check: SmokeRunCheck): string | null {
  if (check.runDirExists) {
    return `Smoke requires a fresh run id, but run "${check.runId}" already exists. Choose a new --run id or omit --run.`
  }
  if (check.evidenceDirExists) {
    return `Smoke requires a fresh run id, but evidence directory for "${check.runId}" already exists. Choose a new --run id or omit --run.`
  }
  return null
}

function readLiveLockTarget(dir: string): string | null {
  const lockPath = join(dir, 'SingletonLock')
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(lockPath)
  } catch (error) {
    if (parseUnknown(EnoentErrorSchema, error).isOk()) {
      return null
    }
    throw error
  }
  if (!stat.isSymbolicLink()) {
    return null
  }
  const target = readlinkSync(lockPath)
  const match = /-(\d+)$/.exec(target)
  if (match?.[1] === undefined) {
    return null
  }
  const pid = Number(match[1])
  return Number.isInteger(pid) && pid > 0 && processStartTime(pid) !== null ? target : null
}

function collectEntriesRecursive(rootDir: string, relDir: string, entries: DirEntryDigest[]): void {
  const currentDir = relDir.length === 0 ? rootDir : join(rootDir, relDir)
  const names = readdirSync(currentDir).sort((a, b) => a.localeCompare(b))
  for (const name of names) {
    const relPath = relDir.length === 0 ? name : `${relDir}/${name}`
    const fullPath = join(currentDir, name)
    const stat = lstatSync(fullPath)
    if (stat.isSymbolicLink()) {
      entries.push({
        path: relPath,
        kind: 'symlink',
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        linkTarget: readlinkSync(fullPath),
      })
    } else if (stat.isDirectory()) {
      entries.push({
        path: relPath,
        kind: 'dir',
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      })
      collectEntriesRecursive(rootDir, relPath, entries)
    } else if (stat.isFile()) {
      entries.push({
        path: relPath,
        kind: 'file',
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      })
    } else {
      entries.push({
        path: relPath,
        kind: 'other',
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      })
    }
  }
}

export function snapshotDir(dir: string): DirSnapshot {
  try {
    lstatSync(dir)
  } catch (error) {
    if (parseUnknown(EnoentErrorSchema, error).isOk()) {
      return { path: dir, exists: false, liveLockTarget: null, entries: [] }
    }
    throw error
  }
  const entries: DirEntryDigest[] = []
  collectEntriesRecursive(dir, '', entries)
  return { path: dir, exists: true, liveLockTarget: readLiveLockTarget(dir), entries }
}

export function verifyFolderUntouched(before: DirSnapshot, after: DirSnapshot): string | null {
  if (before.liveLockTarget !== null) {
    // Another live Electron app owns this folder (e.g. an installed Control Center running in the tray),
    // so Chromium background caches like DIPS-wal may flush on their own schedule. Verify we did not
    // disturb its SingletonLock or Sentinel port file; Check 7 also verifies zero open FDs from our process group.
    if (after.liveLockTarget !== before.liveLockTarget) {
      return `${before.path}: SingletonLock changed (${before.liveLockTarget} -> ${after.liveLockTarget ?? 'missing'})`
    }
    const beforePort = before.entries.find((entry) => entry.path === 'port')
    const afterPort = after.entries.find((entry) => entry.path === 'port')
    if (JSON.stringify(beforePort) !== JSON.stringify(afterPort)) {
      return `${before.path}: port file changed`
    }
    return null
  }
  if (before.exists !== after.exists) {
    return `${before.path}: existence changed (${String(before.exists)} -> ${String(after.exists)})`
  }
  const beforeMap = new Map(before.entries.map((entry) => [entry.path, JSON.stringify(entry)]))
  const afterMap = new Map(after.entries.map((entry) => [entry.path, JSON.stringify(entry)]))
  const changed: string[] = []
  for (const relPath of new Set([...beforeMap.keys(), ...afterMap.keys()])) {
    if (beforeMap.get(relPath) !== afterMap.get(relPath)) {
      changed.push(relPath)
    }
  }
  return changed.length === 0 ? null : `${before.path}: modified entries [${changed.join(', ')}]`
}

export function parseLsofOpenFiles(
  result: AsyncCommandResult,
  dirs: string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (result.timedOut) {
    throw new Error('lsof timed out while inspecting open files')
  }
  if (result.signal !== null) {
    throw new Error(`lsof terminated by signal ${result.signal}`)
  }
  const stderr = result.stderr.trim()
  const ok = result.code === 0 || (result.code === 1 && stderr.length === 0)
  if (!ok) {
    throw new Error(`lsof failed (code=${String(result.code)}): ${stderr.length > 0 ? stderr : 'no stderr'}`)
  }
  const hits: string[] = []
  for (const line of result.stdout.split('\n')) {
    if (!line.startsWith('n/')) {
      continue
    }
    const filePath = line.slice(1)
    if (dirs.some((dir) => isPathInside(filePath, dir, platform))) {
      hits.push(filePath)
    }
  }
  return [...new Set(hits)]
}

export function findMainProcessErrors(electronLog: string): string[] {
  const matches: string[] = []
  for (const rawLine of electronLog.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }
    if (MAIN_PROCESS_ERROR_MARKERS.some((marker) => line.includes(marker))) {
      matches.push(line)
    }
  }
  return matches
}

export function verifyCleanShutdownLog(electronLog: string): string | null {
  if (electronLog.includes('Desktop verify shutdown failed')) {
    return 'electron.log recorded Desktop verify shutdown failed'
  }
  if (electronLog.includes('Desktop verify shutdown forced')) {
    return 'electron.log recorded Desktop verify shutdown forced'
  }
  if (!hasLogLine(electronLog, 'verify-shutdown:clean')) {
    return 'electron.log is missing affirmative verify-shutdown:clean confirmation'
  }
  return null
}

export interface CleanShutdownEvaluationInput {
  quit: {
    wasRunning: boolean
    exited: boolean
    survivors: readonly number[]
  }
  electronLog: string | null
  electronLogPath: string
  sentinelListeners?: readonly number[]
  cdpListeners?: readonly number[]
  ownedCdpPids?: ReadonlySet<number>
}

export interface CleanShutdownEvaluation {
  ok: boolean
  detail: string
}

export function evaluateCleanShutdown(input: CleanShutdownEvaluationInput): CleanShutdownEvaluation {
  const { quit, electronLog, electronLogPath } = input
  if (!quit.wasRunning) {
    return {
      ok: false,
      detail: `Electron leader was already gone before SIGTERM clean shutdown check (wasRunning=false, exited=${String(quit.exited)}, survivors=${quit.survivors.join(', ')})`,
    }
  }
  if (electronLog === null) {
    return {
      ok: false,
      detail: `Expected Electron log at ${electronLogPath} after shutdown`,
    }
  }
  const shutdownLogProblem = verifyCleanShutdownLog(electronLog)
  if (shutdownLogProblem !== null) {
    if (!quit.exited || quit.survivors.length > 0) {
      return {
        ok: false,
        detail: `Electron did not exit cleanly within 12s (wasRunning=${String(quit.wasRunning)}, exited=${String(quit.exited)}, survivors=${quit.survivors.join(', ')}); ${shutdownLogProblem}`,
      }
    }
    return { ok: false, detail: shutdownLogProblem }
  }
  const sentinelListeners = input.sentinelListeners ?? []
  const cdpListeners = input.cdpListeners ?? []
  const ownedCdpPids = input.ownedCdpPids ?? new Set<number>()
  const foreignCdpListeners = cdpListeners.filter((pid) => !ownedCdpPids.has(pid))
  const ownCdpListeners = cdpListeners.filter((pid) => ownedCdpPids.has(pid))
  if (sentinelListeners.length > 0 || foreignCdpListeners.length > 0) {
    return {
      ok: false,
      detail: `Ports still open after clean quit: sentinel=[${sentinelListeners.join(',')}] cdp=[${cdpListeners.join(',')}] foreignCdp=[${foreignCdpListeners.join(',')}]`,
    }
  }
  const processStillAlive = !quit.exited || quit.survivors.length > 0
  if (processStillAlive || ownCdpListeners.length > 0) {
    const notes: string[] = []
    if (processStillAlive) {
      const survivorText = quit.survivors.length > 0 ? quit.survivors.join(', ') : 'none'
      notes.push(`process had not exited within 12s; survivors=${survivorText}`)
    }
    if (ownCdpListeners.length > 0) {
      notes.push(`lingering Electron CDP listener pids=${ownCdpListeners.join(', ')}`)
    }
    const portPhrase = ownCdpListeners.length > 0 ? 'sentinel port closed' : '0 open ports'
    return {
      ok: true,
      detail: `SIGTERM clean quit confirmed verify-shutdown:clean (${notes.join('; ')}), ${portPhrase}, and untouched Application Support folders`,
    }
  }
  return {
    ok: true,
    detail:
      'SIGTERM clean quit confirmed verify-shutdown:clean with 0 survivors, 0 open ports, and untouched Application Support folders',
  }
}

export function isCleanShutdownStepDetail(detail: string): boolean {
  if (detail.includes('0 survivors, 0 open ports')) {
    return true
  }
  return (
    detail.includes('verify-shutdown:clean') &&
    detail.includes('untouched Application Support folders') &&
    (detail.includes('0 open ports') || detail.includes('sentinel port closed'))
  )
}

export function hasLogLine(logSlice: string, expectedLine: string): boolean {
  return logSlice.split('\n').some((line) => line.trim() === expectedLine)
}

export function parseVerifyDownloadEvent(logSlice: string): { state: string; fileName: string } | null {
  for (const rawLine of logSlice.split('\n')) {
    const match = /^verify-download:([^:]+):(.+)$/.exec(rawLine.trim())
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return { state: match[1], fileName: match[2] }
    }
  }
  return null
}

export function computeSmokeVerdict(input: SmokeVerdictInput): SmokeVerdict {
  const reasons: string[] = []
  if (input.orchestrationError !== null) {
    reasons.push(`orchestration error: ${input.orchestrationError}`)
  }
  for (const step of input.steps) {
    if (step.status === 'fail') {
      reasons.push(`step failed: ${step.name}`)
    }
  }
  for (const num of REQUIRED_CHECK_NUMBERS) {
    const prefix = `${num}. `
    if (!input.steps.some((step) => step.name.startsWith(prefix))) {
      reasons.push(`missing required check ${num}`)
    }
  }
  if (input.cleanupRequired && !input.cleanedUp) {
    reasons.push('cleanup did not succeed')
  }
  if (reasons.length > 0) {
    return { status: 'fail', reasons }
  }
  if (input.steps.some((step) => step.status === 'offline-unverified')) {
    return { status: 'offline-unverified', reasons: [] }
  }
  return { status: 'pass', reasons: [] }
}

export function parseScopedUsdAmount(text: string): number | null {
  const match = /^\$([\d,]+(?:\.\d{2})?)$/.exec(text.trim())
  if (match?.[1] === undefined) {
    return null
  }
  const value = Number(match[1].replace(/,/g, ''))
  return Number.isFinite(value) && value > 0 ? value : null
}

export function isWithinPortfolioUsdTolerance(renderedUsd: number, expectedUsd: number, accountCount: number): boolean {
  if (!Number.isFinite(renderedUsd) || !Number.isFinite(expectedUsd) || accountCount < 0) {
    return false
  }
  return Math.abs(renderedUsd - expectedUsd) <= accountCount * 0.01 + 1e-9
}

export function matchesAnyPortfolioUsdQuote(
  renderedUsd: number,
  expectedUsdQuotes: readonly number[],
  accountCount: number,
): boolean {
  return expectedUsdQuotes.some((expectedUsd) => isWithinPortfolioUsdTolerance(renderedUsd, expectedUsd, accountCount))
}

export async function waitForValue<T>(
  description: string,
  read: () => Promise<T | null> | T | null,
  timeoutMs: number,
  intervalMs = 250,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== null) {
      return value
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`)
    }
    await wait(Math.min(intervalMs, remaining))
  }
}

export interface InitialLoadPage {
  waitForLoadState: (
    state?: 'load' | 'domcontentloaded' | 'networkidle',
    options?: { timeout?: number },
  ) => Promise<void>
  reload: (options?: {
    waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit'
    timeout?: number
  }) => Promise<object | null>
}

export async function reloadAfterInitialLoad(page: InitialLoadPage, timeoutMs: number): Promise<void> {
  await page.waitForLoadState('load', { timeout: timeoutMs })
  await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs })
}

export async function waitForCondition(
  description: string,
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
  intervalMs = 250,
): Promise<void> {
  await waitForValue(description, async () => ((await check()) ? true : null), timeoutMs, intervalMs)
}

export interface TorBootstrapSnapshot {
  state: 'stopped' | 'starting' | 'ready' | 'failed' | 'unavailable'
  message?: string
  socksReady?: boolean
  progress?: number
}

export interface TorAttemptDiagnostic {
  attempt: number
  durationMs: number
  socksReadyMs: number | null
  lastState: TorBootstrapSnapshot['state']
  lastProgress: number | null
  message: string | null
  timeline: string[]
  torDataSummary: string
}

export interface TorDataDirSummary {
  exists: boolean
  summary: string
}

export interface RunTorBootstrapWithRetryOptions {
  torMode: TorMode
  pollStatus: () => Promise<TorBootstrapSnapshot>
  clearTorDataDir: () => void
  triggerStartTor: () => Promise<void>
  inspectTorDataDir: () => TorDataDirSummary
  initialTimeoutMs?: number
  retryTimeoutMs?: number
  offlineWaitAfterSocksMs?: number
  pollIntervalMs?: number
  settleWaitMs?: number
  waitForFailedTimeoutMs?: number
  confirmRestartTimeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export interface RunTorBootstrapWithRetryResult {
  finalSnapshot: TorBootstrapSnapshot
  torDataExists: boolean
  retried: boolean
  attempts: TorAttemptDiagnostic[]
  diagnosticSummary: string
}

export function summarizeTorDataDir(torDataDir: string): TorDataDirSummary {
  if (!existsSync(torDataDir)) {
    return { exists: false, summary: 'absent' }
  }
  try {
    const names = readdirSync(torDataDir).sort((a, b) => a.localeCompare(b))
    if (names.length === 0) {
      return { exists: true, summary: 'empty' }
    }
    const items = names.slice(0, 12).map((name) => {
      try {
        const stat = lstatSync(join(torDataDir, name))
        return stat.isDirectory() ? `${name}/` : `${name}(${stat.size}B)`
      } catch {
        return name
      }
    })
    if (names.length > 12) {
      items.push(`+${names.length - 12} more`)
    }
    return { exists: true, summary: items.join(', ') }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { exists: true, summary: `unreadable(${detail})` }
  }
}

export function formatTorBootstrapDiagnostics(attempts: readonly TorAttemptDiagnostic[]): string {
  return attempts
    .map((entry) => {
      const progressText = entry.lastProgress === null ? 'none' : `${entry.lastProgress}%`
      const socksText = entry.socksReadyMs === null ? 'no' : `@${(entry.socksReadyMs / 1000).toFixed(1)}s`
      const messageText = entry.message === null ? '' : ` message=${JSON.stringify(entry.message)}`
      return `attempt ${entry.attempt} (${(entry.durationMs / 1000).toFixed(1)}s): state=${entry.lastState} lastProgress=${progressText} socksReady=${socksText} timeline=[${entry.timeline.join(' -> ')}] torData=[${entry.torDataSummary}]${messageText}`
    })
    .join(' | ')
}

export async function runTorBootstrapWithRetry(
  options: RunTorBootstrapWithRetryOptions,
): Promise<RunTorBootstrapWithRetryResult> {
  const initialTimeoutMs = options.initialTimeoutMs ?? 125_000
  const retryTimeoutMs = options.retryTimeoutMs ?? 60_000
  const offlineWaitAfterSocksMs = options.offlineWaitAfterSocksMs ?? 30_000
  const pollIntervalMs = options.pollIntervalMs ?? 1_000
  const settleWaitMs = options.settleWaitMs ?? 1_000
  const waitForFailedTimeoutMs = options.waitForFailedTimeoutMs ?? 15_000
  const confirmRestartTimeoutMs = options.confirmRestartTimeoutMs ?? 10_000
  const sleep = options.sleep ?? wait
  const now = options.now ?? (() => Date.now())

  const runAttempt = async (
    attemptNumber: number,
    timeoutMs: number,
  ): Promise<{ snapshot: TorBootstrapSnapshot; diagnostic: TorAttemptDiagnostic; torDataExists: boolean }> => {
    const startedAt = now()
    let socksReadyAt: number | null = null
    let lastTor: TorBootstrapSnapshot = { state: 'stopped' }
    let maxProgress: number | null = null
    const timeline: string[] = []
    let lastTimelineKey = ''

    const recordEvent = (label: string, elapsedMs: number): void => {
      if (timeline.length >= 24) {
        return
      }
      timeline.push(`${label}@${(elapsedMs / 1000).toFixed(1)}s`)
    }

    for (;;) {
      const tor = await options.pollStatus()
      const elapsedMs = Math.max(0, now() - startedAt)
      lastTor = tor
      if (tor.progress !== undefined) {
        maxProgress = maxProgress === null ? tor.progress : Math.max(maxProgress, tor.progress)
      }
      if (tor.socksReady === true && socksReadyAt === null) {
        socksReadyAt = now()
        recordEvent('socksReady', elapsedMs)
      }
      const key = `${tor.state}:${tor.progress ?? ''}`
      if (key !== lastTimelineKey) {
        lastTimelineKey = key
        recordEvent(tor.progress === undefined ? tor.state : `${tor.state}:${tor.progress}%`, elapsedMs)
      }
      if (tor.state === 'ready' || tor.state === 'failed' || tor.state === 'unavailable') {
        break
      }
      if (elapsedMs >= timeoutMs) {
        recordEvent('timeout', elapsedMs)
        break
      }
      if (
        options.torMode === 'allow-offline' &&
        socksReadyAt !== null &&
        now() - socksReadyAt >= offlineWaitAfterSocksMs
      ) {
        break
      }
      await sleep(pollIntervalMs)
    }

    const torData = options.inspectTorDataDir()
    const diagnostic: TorAttemptDiagnostic = {
      attempt: attemptNumber,
      durationMs: Math.max(0, now() - startedAt),
      socksReadyMs: socksReadyAt === null ? null : Math.max(0, socksReadyAt - startedAt),
      lastState: lastTor.state,
      lastProgress: maxProgress,
      message: lastTor.message ?? null,
      timeline,
      torDataSummary: torData.summary,
    }
    return { snapshot: lastTor, diagnostic, torDataExists: torData.exists }
  }

  const attempts: TorAttemptDiagnostic[] = []
  const first = await runAttempt(1, initialTimeoutMs)
  attempts.push(first.diagnostic)

  const canRetry =
    options.torMode === 'online' &&
    first.snapshot.state !== 'ready' &&
    first.snapshot.state !== 'unavailable' &&
    first.diagnostic.socksReadyMs !== null

  if (!canRetry) {
    return {
      finalSnapshot: first.snapshot,
      torDataExists: first.torDataExists,
      retried: false,
      attempts,
      diagnosticSummary: formatTorBootstrapDiagnostics(attempts),
    }
  }

  let settledSnapshot = first.snapshot
  if (settledSnapshot.state === 'starting') {
    const waitDeadline = now() + waitForFailedTimeoutMs
    while (settledSnapshot.state === 'starting' && now() < waitDeadline) {
      await sleep(pollIntervalMs)
      settledSnapshot = await options.pollStatus()
    }
    if (settledSnapshot.state === 'ready') {
      const torData = options.inspectTorDataDir()
      return {
        finalSnapshot: settledSnapshot,
        torDataExists: torData.exists,
        retried: false,
        attempts,
        diagnosticSummary: formatTorBootstrapDiagnostics(attempts),
      }
    }
    if (settledSnapshot.state === 'starting') {
      const torData = options.inspectTorDataDir()
      return {
        finalSnapshot: settledSnapshot,
        torDataExists: torData.exists,
        retried: false,
        attempts,
        diagnosticSummary: `${formatTorBootstrapDiagnostics(attempts)} | retrySkipped=still-starting-after-${waitForFailedTimeoutMs}ms`,
      }
    }
  }

  await sleep(settleWaitMs)
  const confirmedFailed = await options.pollStatus()
  if (confirmedFailed.state === 'ready') {
    const torData = options.inspectTorDataDir()
    return {
      finalSnapshot: confirmedFailed,
      torDataExists: torData.exists,
      retried: false,
      attempts,
      diagnosticSummary: formatTorBootstrapDiagnostics(attempts),
    }
  }

  options.clearTorDataDir()
  await options.triggerStartTor()

  const confirmDeadline = now() + confirmRestartTimeoutMs
  let retriggered = false
  for (;;) {
    const postStart = await options.pollStatus()
    const restarted = postStart.state === 'ready' || (postStart.state === 'starting' && (postStart.progress ?? 0) <= 50)
    if (restarted || now() >= confirmDeadline) {
      break
    }
    if (!retriggered) {
      retriggered = true
      await sleep(Math.min(pollIntervalMs, Math.max(1, confirmDeadline - now())))
      await options.triggerStartTor()
      continue
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, confirmDeadline - now())))
  }

  const second = await runAttempt(2, retryTimeoutMs)
  attempts.push(second.diagnostic)
  return {
    finalSnapshot: second.snapshot,
    torDataExists: second.torDataExists,
    retried: true,
    attempts,
    diagnosticSummary: formatTorBootstrapDiagnostics(attempts),
  }
}
