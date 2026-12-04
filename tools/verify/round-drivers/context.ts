import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { type Browser, type BrowserContext, type Locator, type Page, chromium } from 'playwright-core'
import { z } from 'zod'
import { applyRunFault } from '../fault-apply'
import {
  type AsyncCommandResult,
  ChildEnv,
  type ChildProcess,
  PROBE_COMMAND_TIMEOUT_MS,
  runAsync,
  runCommandResult,
  verifyCliHelperEnv,
} from '../process'
import {
  EVIDENCE_ROOT,
  FAULT_MODES,
  FAULT_TARGETS,
  type FaultMode,
  type FaultTarget,
  HELPER,
  REPO_ROOT,
  type RunPaths,
  type RunState,
  readJsonOrThrow,
  readRunState,
  resolveDataDir,
  runPaths,
  wait,
} from '../run'

export const CHROME_EXECUTABLE = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export const FEATURES_DIR = join(REPO_ROOT, '.agents/skills/verify-control-center/features')
export const HELPER_BIN = join(REPO_ROOT, HELPER)

const SqlCellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])
export const SqlRowSchema = z.record(z.string(), SqlCellSchema)
export const SqlRowsSchema = z.array(SqlRowSchema)
export type SqlRow = z.infer<typeof SqlRowSchema>

export type AriaRole = Parameters<Page['getByRole']>[0]

export type StoredEvidenceValue =
  | string
  | number
  | boolean
  | null
  | readonly string[]
  | readonly SqlRow[]
  | Readonly<Record<string, string | number | boolean | null | readonly string[]>>

function isStringValue(value: string | RegExp | Locator): value is string {
  return typeof value === 'string'
}

function isStringOrRegExp(value: string | RegExp | Locator): value is string | RegExp {
  return typeof value === 'string' || value instanceof RegExp
}

export function sanitizeEvidenceText(raw: string): string {
  return raw
    .replace(/(?:xprv|tprv|xpub|tpub)[a-zA-Z0-9]{30,}/g, '[fixture key]')
    .replace(/(keystoreId=)[^&#\s]+/g, '$1[redacted]')
}

export function nyDateOffset(daysDelta = 0, now = new Date(), timeZone = 'America/New_York'): string {
  const target = new Date(now.getTime() + daysDelta * 86_400_000)
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(target)
}

interface CalendarYmd {
  year: number
  month: number
  day: number
}

function zonedYmd(date: Date, timeZone: string): CalendarYmd {
  const formatted = new Intl.DateTimeFormat('en-CA', { timeZone }).format(date)
  const [y, m, d] = formatted.split('-').map(Number)
  return { year: y ?? 2026, month: m ?? 1, day: d ?? 1 }
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function statementDefaultOpeningDate(now = new Date(), timeZone = 'America/New_York'): string {
  const { year, month, day } = zonedYmd(now, timeZone)
  const zeroBasedMonth = month - 1 - 3
  const targetYear = year + Math.floor(zeroBasedMonth / 12)
  const targetMonth = (((zeroBasedMonth % 12) + 12) % 12) + 1
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate()
  return formatYmd(targetYear, targetMonth, Math.min(day, lastDayOfTargetMonth))
}

const SEEDED_PORTFOLIO_EVENTS: ReadonlyArray<{ date: string; deltaSats: number }> = [
  { date: '2025-12-15', deltaSats: 100_000_000 },
  { date: '2026-01-10', deltaSats: 50_000_000 },
  { date: '2026-02-05', deltaSats: 25_000_000 },
  { date: '2026-02-20', deltaSats: 5_000_000 },
  { date: '2026-03-01', deltaSats: -10_001_000 },
  { date: '2026-04-15', deltaSats: 10_000_000 },
]

export function portfolioAllTimeMonthlyAvg(now = new Date(), timeZone = 'America/New_York'): string {
  const { year, month } = zonedYmd(now, timeZone)
  const months = Math.max(1, (year - 2025) * 12 + (month - 12) + 1)
  return `+${(1.79999 / months).toFixed(8)}`
}

export function portfolioOneYearChangeRegex(now = new Date(), timeZone = 'America/New_York'): RegExp {
  const cutoff = nyDateOffset(-365, now, timeZone)
  let deltaSats = 0
  for (const event of SEEDED_PORTFOLIO_EVENTS) {
    if (event.date > cutoff) {
      deltaSats += event.deltaSats
    }
  }
  const absBtc = (Math.abs(deltaSats) / 100_000_000).toFixed(8)
  if (deltaSats === 0) {
    return /(?<![+\u2212-])0\.00000000\s*BTC/
  }
  const escaped = absBtc.replace('.', '\\.')
  const sign = deltaSats < 0 ? '\\u2212' : '\\+'
  return new RegExp(`${sign}${escaped}\\s*BTC`)
}

export function nyCreatedDateRegex(): RegExp {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date())
  return new RegExp(`Created:\\s*${formatted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
}

const FAKE_PRICE_START_SEC = Date.UTC(2023, 0, 1) / 1000
const SECONDS_PER_DAY = 86_400

function fakeUsdNow(): number {
  return 1_000 + Math.floor((Math.floor(Date.now() / 1000) - FAKE_PRICE_START_SEC) / SECONDS_PER_DAY)
}

export function fakeUsdSpot(): string {
  const usd = fakeUsdNow()
  return `$${usd.toLocaleString('en-US')}`
}

export function fakeUsdPlainForBtc(btc: number): string {
  const usd = fakeUsdNow() * btc
  return usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export function fakeUsdForBtc(btc: number): string {
  return `$${fakeUsdPlainForBtc(btc)}`
}

export function fakeUsd7dChange(): string {
  const usd = fakeUsdNow()
  return `+${((7 / (usd - 7)) * 100).toFixed(2)}% · 7d`
}

/** Today in America/New_York as date-fns `PP` writes it, e.g. `Dec 3, 2026`. */
export function nyShortDate(): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date())
}

/** Today in America/New_York as the account detail page writes it, e.g. `December 3rd, 2026`. */
export function nyLongDate(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).formatToParts(new Date())
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? ''
  const day = Number(part('day'))
  const suffix =
    day % 10 === 1 && day !== 11
      ? 'st'
      : day % 10 === 2 && day !== 12
        ? 'nd'
        : day % 10 === 3 && day !== 13
          ? 'rd'
          : 'th'
  return `${part('month')} ${day}${suffix}, ${part('year')}`
}

export const HELPER_STEP_BOUNDS_MS = {
  doctor: 30_000,
  seed: 30_000,
  evidence: 30_000,
  query: 30_000,
  fault: 30_000,
  emulator: 45_000,
  emulatorPressDefault: 60_000,
  emulatorPressMargin: 30_000,
  launch: 60_000,
  cleanup: 45_000,
  smoke: 270_000,
  fallback: 60_000,
} as const

export function formatHelperStepLabel(args: readonly string[]): string {
  const cmd = args[0] ?? 'helper'
  const sub = args[1]
  if (sub !== undefined && !sub.startsWith('-') && (cmd === 'emulator' || cmd === 'evidence')) {
    return `${cmd} ${sub}`
  }
  return cmd
}

function parseEmulatorTimeoutFlagMs(args: readonly string[]): number | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (arg === '--timeout') {
      const next = Number(args[i + 1])
      if (Number.isFinite(next) && next > 0) {
        return Math.round(next * 1_000)
      }
    } else if (arg.startsWith('--timeout=')) {
      const val = Number(arg.slice('--timeout='.length))
      if (Number.isFinite(val) && val > 0) {
        return Math.round(val * 1_000)
      }
    }
  }
  return undefined
}

export function helperStepBoundMs(args: readonly string[]): number {
  const cmd = args[0] ?? ''
  if (cmd === 'doctor') {
    return HELPER_STEP_BOUNDS_MS.doctor
  }
  if (cmd === 'seed') {
    return HELPER_STEP_BOUNDS_MS.seed
  }
  if (cmd === 'evidence') {
    return HELPER_STEP_BOUNDS_MS.evidence
  }
  if (cmd === 'query') {
    return HELPER_STEP_BOUNDS_MS.query
  }
  if (cmd === 'fault') {
    return HELPER_STEP_BOUNDS_MS.fault
  }
  if (cmd === 'launch') {
    return HELPER_STEP_BOUNDS_MS.launch
  }
  if (cmd === 'cleanup') {
    return HELPER_STEP_BOUNDS_MS.cleanup
  }
  if (cmd === 'smoke') {
    return HELPER_STEP_BOUNDS_MS.smoke
  }
  if (cmd === 'emulator') {
    const sub = args[1] ?? ''
    if (sub === 'press' || sub === 'reject') {
      const deviceDeadlineMs = parseEmulatorTimeoutFlagMs(args)
      return deviceDeadlineMs !== undefined
        ? deviceDeadlineMs + HELPER_STEP_BOUNDS_MS.emulatorPressMargin
        : HELPER_STEP_BOUNDS_MS.emulatorPressDefault
    }
    return HELPER_STEP_BOUNDS_MS.emulator
  }
  return HELPER_STEP_BOUNDS_MS.fallback
}

export interface HelperBudgetTracker {
  startedAtMs: number
  budgetMs: number
}

export interface HelperCallOptions {
  timeoutMs?: number
  maxTimeoutMs?: number
  extraEnv?: Readonly<Record<string, string>>
  onSpawn?: (child: ChildProcess) => void
  log?: (line: string) => void
  logOutput?: boolean
  budgetTracker?: HelperBudgetTracker
  helperBin?: string
}

export function formatPhaseBudgetLine(step: string, startedAtMs: number, budgetMs: number, nowMs = Date.now()): string {
  const elapsedMs = Math.max(0, nowMs - startedAtMs)
  const remainingMs = Math.max(0, budgetMs - elapsedMs)
  return `[phase:${step}] elapsed=${(elapsedMs / 1_000).toFixed(1)}s remaining=${(remainingMs / 1_000).toFixed(1)}s budget=${(budgetMs / 1_000).toFixed(1)}s`
}

export async function runHelperAsync(
  args: readonly string[],
  options: HelperCallOptions = {},
): Promise<AsyncCommandResult & { stepLabel: string; timeoutMs: number; inFlightOnTimeout?: string }> {
  const rawTimeoutMs = options.timeoutMs ?? helperStepBoundMs(args)
  const timeoutMs = options.maxTimeoutMs !== undefined ? Math.min(rawTimeoutMs, options.maxTimeoutMs) : rawTimeoutMs
  const stepLabel = formatHelperStepLabel(args)
  const extraEnv = options.extraEnv ?? {}
  if (options.budgetTracker !== undefined) {
    options.log?.(formatPhaseBudgetLine(stepLabel, options.budgetTracker.startedAtMs, options.budgetTracker.budgetMs))
  }
  options.log?.(`$ helpers/verify ${args.join(' ')} (bound=${(timeoutMs / 1_000).toFixed(0)}s)`)
  let inFlightOnTimeout: string | undefined
  const result = await runAsync(options.helperBin ?? HELPER_BIN, [...args], {
    cwd: REPO_ROOT,
    env: verifyCliHelperEnv(extraEnv),
    timeoutMs,
    onSpawn: options.onSpawn,
    onBeforeTimeoutKill: (pid) => {
      const ps = runCommandResult('ps', ['-o', 'pid=,etime=,command=', '-g', String(pid)], {
        env: ChildEnv.with(),
        timeoutMs: PROBE_COMMAND_TIMEOUT_MS,
      })
      const detail = ps.stdout.trim()
      inFlightOnTimeout = detail === '' ? `PGID ${pid} (no ps rows)` : detail
      options.log?.(
        `Step "${stepLabel}" timed out after ${timeoutMs}ms; in-flight children (PGID ${pid}):\n${inFlightOnTimeout}`,
      )
    },
  })
  if (options.logOutput === true && options.log !== undefined) {
    if (result.stdout.trim() !== '') {
      for (const line of result.stdout.replace(/\r?\n$/, '').split(/\r?\n/)) {
        options.log(line)
      }
    }
    if (result.stderr.trim() !== '') {
      for (const line of result.stderr.replace(/\r?\n$/, '').split(/\r?\n/)) {
        options.log(line)
      }
    }
  }
  options.log?.(
    `helpers/verify ${args[0] ?? ''} exit=${String(result.code)} signal=${String(result.signal)}${result.timedOut ? ' timedOut=true' : ''}`,
  )
  return { ...result, stepLabel, timeoutMs, inFlightOnTimeout }
}

export async function runHelperChecked(args: readonly string[], options: HelperCallOptions = {}): Promise<string> {
  const result = await runHelperAsync(args, options)
  const combined = [result.stdout, result.stderr].filter((part) => part.length > 0).join('\n')
  if (result.timedOut) {
    const childNote =
      result.inFlightOnTimeout !== undefined
        ? `; in-flight: ${result.inFlightOnTimeout.replace(/\s+/g, ' ').slice(0, 300)}`
        : ''
    throw new Error(
      `Helper step "${result.stepLabel}" timed out after ${result.timeoutMs}ms (helpers/verify ${args.join(' ')})${childNote}${combined === '' ? '' : `: ${combined.slice(-400)}`}`,
    )
  }
  if (result.code !== 0) {
    throw new Error(`helpers/verify ${args.join(' ')} failed (code=${String(result.code)}): ${combined.slice(-600)}`)
  }
  return result.stdout
}

export async function runDuringArmedWaits(
  action: () => Promise<void>,
  armWaits: readonly (() => Promise<void>)[],
): Promise<void> {
  const waits = armWaits.map(async (arm) => arm())
  await Promise.all([...waits, action()])
}

export interface PinFillInput {
  waitFor: (options?: { state?: 'visible'; timeout?: number }) => Promise<void>
  inputValue: (options?: { timeout?: number }) => Promise<string>
  fill: (value: string, options?: { timeout?: number }) => Promise<void>
}

export interface FillPinOptions {
  timeoutMs?: number
  allowClearedOnComplete?: boolean
}

export async function fillPinInput(input: PinFillInput, pin: string, options: FillPinOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const allowClearedOnComplete = options.allowClearedOnComplete ?? false
  await input.waitFor({ state: 'visible', timeout: timeoutMs })
  await input.inputValue({ timeout: timeoutMs })
  await input.fill(pin, { timeout: timeoutMs })
  const observed = await input.inputValue({ timeout: timeoutMs })
  if (observed !== pin && !(allowClearedOnComplete && observed === '')) {
    throw new Error(`PIN input did not hold the full PIN after fill (observed ${JSON.stringify(observed)})`)
  }
}

export interface RecipeDriverApi {
  readonly runId: string
  readonly recipeId: string
  readonly paths: RunPaths
  readonly state: RunState
  readonly recipeText: string
  readonly folder: string
  readonly queries: readonly string[]
  readonly page: Page
  readonly ctx: BrowserContext
  readonly faults: Set<string>
  v: (...args: string[]) => Promise<string>
  vResult: (...args: string[]) => Promise<AsyncCommandResult>
  nav: (targetUrl: string) => Promise<void>
  reload: () => Promise<void>
  back: () => Promise<void>
  aria: () => Promise<string>
  trace: (line: string) => void
  snap: (label: string) => Promise<void>
  R: (role: AriaRole, name?: string | RegExp) => Locator
  T: (text: string | RegExp) => Locator
  B: (name: string | RegExp) => Locator
  L: (name: string | RegExp) => Locator
  I: (name: string | RegExp) => Locator
  seen: (target: string | RegExp | Locator, timeout?: number) => Promise<void>
  has: (...items: Array<string | RegExp | Locator>) => Promise<void>
  /** Waits until nothing matches: for something the step removes, check it was on screen first. */
  gone: (target: string | RegExp | Locator, timeout?: number) => Promise<void>
  /** Re-reads until the value equals `expected`, then asserts it. */
  pollEqual: <T>(read: () => Promise<T>, expected: T, timeoutMs?: number) => Promise<void>
  body: () => Promise<string>
  ck: (label: string, ...items: Array<string | RegExp | Locator>) => Promise<void>
  during: (action: () => Promise<void>, ...markers: Array<string | RegExp | Locator>) => Promise<void>
  click: (locator: Locator) => Promise<void>
  c: (name: string | RegExp) => Promise<void>
  l: (name: string | RegExp) => Promise<void>
  t: (text: string | RegExp) => Promise<void>
  url: (expected: string | RegExp) => Promise<void>
  att: (locator: Locator, key: string, expected: string) => Promise<void>
  val: (locator: Locator, expected: string) => Promise<void>
  disabled: (locator: Locator, want?: boolean) => Promise<void>
  checked: (locator: Locator, want?: boolean) => Promise<void>
  q: (index?: number, label?: string, customSql?: string) => Promise<SqlRow[]>
  store: (key: string, value: StoredEvidenceValue) => void
  fault: (target: string, mode: string) => Promise<void>
  waitText: (pattern: RegExp, timeout?: number) => Promise<void>
  sleep: (ms: number) => Promise<void>
  enterPin: (digits: string, targetPage?: Page) => Promise<void>
  recordRetry: (note: string) => void
  onSpawn?: (child: ChildProcess) => void
}

export type RecipeDriverFn = (api: RecipeDriverApi) => Promise<void>

const SKIP_INITIAL_NAV = new Set([
  'onboarding',
  'onboarding-server-public',
  'onboarding-server-own-node',
  'home-no-price',
  'accounts-no-price',
  'home-price-chart-error',
])

export function queryRunDatabase(paths: RunPaths, state: RunState, sql: string): SqlRow[] {
  if (!/^\s*(select|with)\b/i.test(sql)) {
    throw new Error(`Refusing non-SELECT SQL query: ${sql}`)
  }
  const database = new DatabaseSync(join(resolveDataDir(paths, state), 'sentinel.db'), { readOnly: true })
  try {
    const rawRows = database.prepare(sql).all()
    const parsed = parseUnknown(SqlRowsSchema, JSON.parse(JSON.stringify(rawRows)))
    if (parsed.isErr()) {
      throw new Error(`Invalid SQL query output for ${paths.runId}`)
    }
    return parsed.unwrap()
  } finally {
    database.close()
  }
}

function isFaultTarget(word: string): word is FaultTarget {
  return FAULT_TARGETS.some((target) => target === word)
}

function isFaultMode(word: string): word is FaultMode {
  return FAULT_MODES.some((mode) => mode === word)
}

export async function applyRunFaultInProcess(paths: RunPaths, target: string, mode: string): Promise<void> {
  if (!isFaultTarget(target) || !isFaultMode(mode)) {
    throw new Error(`Invalid fault target/mode: ${target} ${mode}`)
  }
  await applyRunFault(paths, target, mode)
}

export const RECIPE_TEARDOWN_TIMEOUT_MS = 30_000

export async function runBoundedTeardown(
  timeoutMs: number,
  label: string,
  teardown: () => Promise<void>,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Teardown timed out after ${timeoutMs}ms on ${label}`))
    }, timeoutMs)
  })
  try {
    await Promise.race([teardown(), timeout])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

export async function runRecipeWithContext(options: {
  runId: string
  recipeId: string
  fn: RecipeDriverFn
  sharedBrowser?: Browser
  skipInitialNav?: boolean
  skipDoctorBefore?: boolean
  doctorBeforeOutput?: string
  log?: (line: string) => void
  onSpawn?: (child: ChildProcess) => void
  onBrowser?: (browser: Browser) => void
  onBrowserClosed?: (browser: Browser) => void
  onRecipeCompleted?: () => void
  teardownTimeoutMs?: number
  budgetTracker?: HelperBudgetTracker
  maxHelperTimeoutMs?: number
}): Promise<{ attemptDir: string; doctorAfterPassed: boolean; retried: boolean; retryNote: string }> {
  const { runId, recipeId, fn, sharedBrowser } = options
  const paths = runPaths(runId)
  const state = readJsonOrThrow(readRunState(paths))
  if (state === null) {
    throw new Error(`Run ${runId} has no valid run.json`)
  }
  const recipeFile = join(FEATURES_DIR, `${recipeId}.md`)
  const recipeText = existsSync(recipeFile) ? readFileSync(recipeFile, 'utf8') : ''
  const queries = [...recipeText.matchAll(/query --sql "([^"]+)"/g)].map((match) => match[1] ?? '')

  const helperOpts: HelperCallOptions = {
    onSpawn: options.onSpawn,
    log: options.log,
    budgetTracker: options.budgetTracker,
    maxTimeoutMs: options.maxHelperTimeoutMs,
  }
  const doctorBefore =
    options.skipDoctorBefore === true
      ? ''
      : (options.doctorBeforeOutput ?? (await runHelperChecked(['doctor', '--run', runId], helperOpts)))
  await runHelperChecked(['evidence', 'begin', recipeId, '--run', runId], helperOpts)
  const recipeOutDir = resolve(EVIDENCE_ROOT, runId, recipeId)
  const attempts = readdirSync(recipeOutDir)
    .filter((entry) => entry.startsWith('attempt-'))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
  const latestAttempt = attempts[attempts.length - 1]
  if (latestAttempt === undefined) {
    throw new Error(`No attempt directory created under ${recipeOutDir}`)
  }
  const folder = join(recipeOutDir, latestAttempt)
  mkdirSync(folder, { recursive: true })
  if (doctorBefore !== '') {
    writeFileSync(join(folder, 'doctor-before.txt'), doctorBefore)
  }

  let ownBrowser: Browser | null = null
  let browser: Browser
  let ctx: BrowserContext
  let page: Page
  if (state.electron) {
    if (state.cdpPort === undefined) {
      throw new Error(`Electron run ${runId} is missing cdpPort`)
    }
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${state.cdpPort}`, { noDefaults: true })
    ownBrowser = browser
    options.onBrowser?.(browser)
    const firstCtx = browser.contexts()[0]
    if (firstCtx === undefined) {
      throw new Error(`No CDP browser context found for run ${runId}`)
    }
    ctx = firstCtx
    const firstPage = ctx.pages()[0]
    if (firstPage === undefined) {
      throw new Error(`No CDP page found for run ${runId}`)
    }
    page = firstPage
  } else {
    if (sharedBrowser !== undefined) {
      browser = sharedBrowser
    } else {
      ownBrowser = await chromium.launch({
        executablePath: CHROME_EXECUTABLE,
        headless: true,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        args: ['--disable-background-networking', '--no-first-run'],
      })
      browser = ownBrowser
      options.onBrowser?.(ownBrowser)
    }
    ctx = await browser.newContext({
      timezoneId: 'America/New_York',
      viewport: { width: 1440, height: 1000 },
    })
    await ctx.route(/^https?:\/\//, async (route) => {
      const parsed = new URL(route.request().url())
      if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
        await route.continue()
      } else {
        await route.abort()
      }
    })
    page = await ctx.newPage()
  }
  page.setDefaultTimeout(30_000)

  let shotCount = 0
  let retried = false
  let retryNote = ''
  const stored = new Map<string, StoredEvidenceValue>()
  const faults = new Set<string>()

  const v = async (...args: string[]): Promise<string> => runHelperChecked([...args, '--run', runId], helperOpts)
  const vResult = async (...args: string[]): Promise<AsyncCommandResult> =>
    runHelperAsync([...args, '--run', runId], helperOpts)
  const recordRetry = (note: string): void => {
    retried = true
    retryNote = retryNote === '' ? note : `${retryNote}; ${note}`
    options.log?.(`RETRY ${recipeId}: ${note}`)
  }
  const aria = async (): Promise<string> => sanitizeEvidenceText(await page.locator('body').ariaSnapshot())
  const trace = (line: string): void => {
    appendFileSync(join(folder, 'trace.md'), `${sanitizeEvidenceText(line)}\n`)
  }
  const snap = async (label: string): Promise<void> => {
    shotCount += 1
    const slug = `${String(shotCount).padStart(2, '0')}-${label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 54)}`
    const snapshot = await aria()
    writeFileSync(join(folder, `${slug}.aria.txt`), snapshot)
    await page.screenshot({
      path: join(folder, `${slug}.jpg`),
      type: 'jpeg',
      quality: 76,
      mask: [page.locator('input[type="password"]'), page.locator('textarea').filter({ visible: true })],
    })
    trace(`${label} → ${new URL(page.url()).pathname} · ${slug}.aria.txt`)
  }
  const nav = async (targetUrl: string): Promise<void> => {
    await page.goto(new URL(targetUrl, state.url).href, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    await aria()
  }
  const reload = async (): Promise<void> => {
    await page.reload()
    await aria()
  }
  const back = async (): Promise<void> => {
    await page.goBack()
    await aria()
  }
  const R = (role: AriaRole, name?: string | RegExp): Locator =>
    name === undefined ? page.getByRole(role) : page.getByRole(role, { name, exact: isStringValue(name) })
  const T = (text: string | RegExp): Locator => page.getByText(text, { exact: isStringValue(text) })
  const B = (name: string | RegExp): Locator => R('button', name)
  const L = (name: string | RegExp): Locator => R('link', name)
  const I = (name: string | RegExp): Locator => R('textbox', name)
  const seen = async (target: string | RegExp | Locator, timeout = 25_000): Promise<void> => {
    const loc = isStringOrRegExp(target) ? T(target) : target
    await loc.first().waitFor({ state: 'visible', timeout })
  }
  const has = async (...items: Array<string | RegExp | Locator>): Promise<void> => {
    for (const item of items) {
      await seen(item)
    }
  }
  const gone = async (target: string | RegExp | Locator, timeout = 25_000): Promise<void> => {
    const loc = isStringOrRegExp(target) ? T(target) : target
    await loc.first().waitFor({ state: 'hidden', timeout })
  }
  const body = async (): Promise<string> => page.locator('body').innerText()
  const ck = async (label: string, ...items: Array<string | RegExp | Locator>): Promise<void> => {
    await has(...items)
    await snap(label)
  }
  const during = async (action: () => Promise<void>, ...markers: Array<string | RegExp | Locator>): Promise<void> => {
    await runDuringArmedWaits(
      action,
      markers.map((marker) => async () => {
        const loc = isStringOrRegExp(marker) ? T(marker) : marker
        await loc.first().waitFor({ state: 'visible', timeout: 30_000 })
      }),
    )
  }
  const click = async (locator: Locator): Promise<void> => {
    await locator.click()
    await aria()
  }
  const c = async (name: string | RegExp): Promise<void> => click(B(name))
  const l = async (name: string | RegExp): Promise<void> => click(L(name))
  const t = async (text: string | RegExp): Promise<void> => click(T(text).first())
  const url = async (expected: string | RegExp): Promise<void> => {
    await page.waitForURL(
      (candidate) =>
        isStringValue(expected)
          ? `${candidate.pathname}${candidate.hash}` === expected
          : expected.test(`${candidate.pathname}${candidate.hash}`),
      { timeout: 30_000 },
    )
  }
  const pollEqual = async <T>(read: () => Promise<T>, expected: T, timeoutMs = 20_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    let actual = await read()
    while (actual !== expected && Date.now() < deadline) {
      await wait(50)
      actual = await read()
    }
    assert.equal(actual, expected)
  }
  const att = async (locator: Locator, key: string, expected: string): Promise<void> => {
    await pollEqual(async () => locator.getAttribute(key), expected)
  }
  const val = async (locator: Locator, expected: string): Promise<void> => {
    await pollEqual(async () => locator.inputValue(), expected)
  }
  const disabled = async (locator: Locator, want = true): Promise<void> => {
    await pollEqual(async () => locator.isDisabled(), want)
  }
  const checked = async (locator: Locator, want = true): Promise<void> => {
    await pollEqual(async () => locator.isChecked(), want)
  }
  const store = (key: string, value: StoredEvidenceValue): void => {
    stored.set(key, value)
    writeFileSync(
      join(folder, 'stored.json'),
      `${sanitizeEvidenceText(JSON.stringify(Object.fromEntries(stored), null, 2))}\n`,
    )
  }
  const q = async (index = 0, label = 'query', customSql?: string): Promise<SqlRow[]> => {
    const sql = customSql ?? queries[index]
    if (sql === undefined || sql === '') {
      throw new Error(`Missing SQL query at index ${index} for ${recipeId}`)
    }
    const rows = queryRunDatabase(paths, state, sql)
    store(label, rows)
    trace(`Read-only query ${label} → ${rows.length} row(s)`)
    return rows
  }
  const fault = async (target: string, mode: string): Promise<void> => {
    await applyRunFaultInProcess(paths, target, mode)
    if (mode === 'ok') {
      faults.delete(target)
    } else {
      faults.add(target)
    }
    trace(`Fault ${target} ${mode}`)
  }
  const waitText = async (pattern: RegExp, timeout = 25_000): Promise<void> => {
    await page.waitForFunction(
      ({ source, flags }) => new RegExp(source, flags).test(document.body.innerText),
      { source: pattern.source, flags: pattern.flags },
      { timeout },
    )
  }
  const enterPin = async (digits: string, targetPage = page): Promise<void> => {
    const rawField = targetPage.getByRole('textbox', { name: /PIN/i }).last()
    await rawField.waitFor({ state: 'visible' })
    await targetPage.waitForFunction(() => {
      const inputs = [...document.querySelectorAll('input[aria-label]')].filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && /pin/i.test(el.getAttribute('aria-label') ?? '')
      })
      const last = inputs[inputs.length - 1]
      return last instanceof HTMLInputElement && !last.disabled && last.value === ''
    })
    const ariaLabel = await rawField.getAttribute('aria-label')
    const field = ariaLabel !== null ? targetPage.locator(`input[aria-label="${ariaLabel}"]`).last() : rawField
    await fillPinInput(field, digits, { allowClearedOnComplete: true })
  }

  const api: RecipeDriverApi = {
    runId,
    recipeId,
    paths,
    state,
    recipeText,
    folder,
    queries,
    page,
    ctx,
    faults,
    v,
    vResult,
    nav,
    reload,
    back,
    aria,
    trace,
    snap,
    R,
    T,
    B,
    L,
    I,
    seen,
    has,
    gone,
    pollEqual,
    body,
    ck,
    during,
    click,
    c,
    l,
    t,
    url,
    att,
    val,
    disabled,
    checked,
    q,
    store,
    fault,
    waitText,
    sleep: wait,
    enterPin,
    recordRetry,
    onSpawn: options.onSpawn,
  }

  let doctorAfterPassed = false
  let recipeFailed = false
  try {
    if (!state.electron && options.skipInitialNav !== true && !SKIP_INITIAL_NAV.has(recipeId)) {
      await nav('/')
      if (
        state.fresh &&
        (await B('Skip')
          .waitFor({ timeout: 4_000 })
          .then(
            () => true,
            () => false,
          ))
      ) {
        await c('Skip')
      }
    }
    await fn(api)
    if (faults.size > 0) {
      throw new Error(`Fault still active at recipe end: ${[...faults].join(', ')}`)
    }
    const doctorAfter = await v('doctor')
    writeFileSync(join(folder, 'doctor-after.txt'), doctorAfter)
    doctorAfterPassed = true
    trace('Doctor ok=true')
    await v('evidence', 'record', recipeId, '--status', 'verified')
    options.onRecipeCompleted?.()
    options.log?.(`${recipeId} PASS`)
    return { attemptDir: folder, doctorAfterPassed, retried, retryNote }
  } catch (error) {
    recipeFailed = true
    const rawMsg = error instanceof Error ? error.message : String(error)
    const msg = sanitizeEvidenceText(rawMsg)
      .replace(/\x1B\[[0-9;]*m/g, '')
      .slice(0, 1_300)
    trace(`Stopped → ${msg}`)
    await snap('observed failure').catch(() => {})
    for (const activeTarget of [...faults]) {
      await fault(activeTarget, 'ok').catch(() => {})
    }
    const docAfter = await vResult('doctor')
    writeFileSync(join(folder, 'doctor-after.txt'), `${docAfter.stdout}${docAfter.stderr}`)
    await vResult('evidence', 'record', recipeId, '--status', 'failed', '--reason', msg)
    options.log?.(`${recipeId} FAIL ${msg}`)
    throw error
  } finally {
    const teardownMs = options.teardownTimeoutMs ?? RECIPE_TEARDOWN_TIMEOUT_MS
    const teardownWork = async (): Promise<void> => {
      if (!state.electron) {
        await ctx.close().catch(() => {})
      }
      if (ownBrowser !== null) {
        await ownBrowser.close().catch(() => {})
        options.onBrowserClosed?.(ownBrowser)
      }
    }
    if (recipeFailed) {
      try {
        await runBoundedTeardown(teardownMs, `${runId} ${recipeId}`, teardownWork)
      } catch (teardownErr) {
        const msg = teardownErr instanceof Error ? teardownErr.message : String(teardownErr)
        options.log?.(msg)
      }
    } else {
      await runBoundedTeardown(teardownMs, `${runId} ${recipeId}`, teardownWork)
    }
  }
}
