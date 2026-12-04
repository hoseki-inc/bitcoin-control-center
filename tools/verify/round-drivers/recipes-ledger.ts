import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { encodeHwAppBtcSignature } from '@hoseki/packages/ui/wallet-ui/ledger/ledger-utils'
import LedgerBtcApp from '@ledgerhq/hw-app-btc'
import TransportWebHID from '@ledgerhq/hw-transport-webhid'
import { Verifier } from 'bip322-js'
import { type Browser, type Page, chromium } from 'playwright-core'
import { z } from 'zod'
import { VERIFY_PIN } from '../client'
import { bridgeControl } from '../emulators/ledger-bridge'
import { LEDGER_VENDOR_ID, installWebHidShim } from '../emulators/webhid-shim'
import { ChildEnv, type ChildProcess, runCommandResult, spawnDetached, verifyCliHelperEnv } from '../process'
import {
  BridgeRecordSchema,
  EVIDENCE_ROOT,
  REPO_ROOT,
  type RecordedProcess,
  bridgeRecordFile,
  isOurProcess,
  listeningPidsByPort,
  processGroups,
  processStartTime,
  readJsonFile,
  readJsonOrThrow,
  readProcessesFile,
  readRunState,
  runPaths,
  stopProcess,
  stopRecordedGroups,
  wait,
} from '../run'
import {
  CHROME_EXECUTABLE,
  HELPER_BIN,
  type HelperCallOptions,
  RECIPE_TEARDOWN_TIMEOUT_MS,
  type SqlRow,
  fillPinInput,
  queryRunDatabase,
  runBoundedTeardown,
  runHelperAsync,
  runHelperChecked,
} from './context'
import { formatSentinelSignedMessage, verifyStoredSignatureOracle } from './signature-oracle'

const APP_MESSAGE =
  'I, the owner, affirm sole control of this account. No other third-party claims/access permitted. Ownership revocable solely by me. ID=9nQurUa5DFGSQVgVEYE9Y'
const PRIMARY_NATIVE_SEGWIT_ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'

const SpeculosEventsSchema = z.object({
  events: z.array(z.object({ text: z.string().optional() })),
})

export interface JourneyBudget {
  startedAtMs: number
  timeoutMs: number
}

export function formatJourneyPhaseBudget(phase: string, budget: JourneyBudget, nowMs = Date.now()): string {
  const elapsedMs = Math.max(0, nowMs - budget.startedAtMs)
  const remainingMs = Math.max(0, budget.timeoutMs - elapsedMs)
  return `[phase:${phase}] elapsed=${(elapsedMs / 1000).toFixed(1)}s remaining=${(remainingMs / 1000).toFixed(1)}s budget=${(budget.timeoutMs / 1000).toFixed(1)}s`
}

export interface LedgerExerciseContext {
  runId: string
  driveUrl: string
  log: (line: string) => void
  sharedBrowser?: Browser
  onSpawn?: (child: ChildProcess) => void
  onBrowser?: (browser: Browser) => void
  onBrowserClosed?: (browser: Browser) => void
  onTrackRunState?: () => void
  onRecipeCompleted?: () => void
  journeyBudget?: JourneyBudget
}

function helperOptsFor(ctx: Pick<LedgerExerciseContext, 'log' | 'onSpawn'>): HelperCallOptions {
  return { log: ctx.log, onSpawn: ctx.onSpawn, logOutput: true }
}

function captureSpawnedGroup(child: ChildProcess, name: string): RecordedProcess | null {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return null
  }
  const startedAt = processStartTime(child.pid)
  if (startedAt === null) {
    return null
  }
  return { name, pid: child.pid, startedAt }
}

function signalVerifiedGroup(child: ChildProcess, recorded: RecordedProcess | null, signal: NodeJS.Signals): boolean {
  if (child.exitCode !== null || child.signalCode !== null || recorded === null || !isOurProcess(recorded)) {
    return false
  }
  try {
    process.kill(-recorded.pid, signal)
    return true
  } catch {
    return false
  }
}

interface ChildCloseOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
}

async function waitChildClose(
  child: ChildProcess,
  recorded: RecordedProcess | null,
  timeoutMs = 30_000,
): Promise<ChildCloseOutcome> {
  return new Promise((done) => {
    let settled = false
    const finish = (code: number | null, signal: NodeJS.Signals | null, timedOut: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      done({ code, signal, timedOut })
    }
    const timer = setTimeout(() => {
      void (async (): Promise<void> => {
        if (child.exitCode === null && child.signalCode === null && recorded !== null && isOurProcess(recorded)) {
          await stopRecordedGroups([recorded], stopProcess, { confirmMs: 1_500 }).catch(() => {})
        }
        finish(child.exitCode, child.signalCode, true)
      })()
    }, timeoutMs)
    child.on('close', (code, signal) => {
      finish(code, signal, false)
    })
  })
}

async function waitForBridgeDriveIdle(runId: string): Promise<void> {
  const paths = runPaths(runId)
  const record = readJsonFile(BridgeRecordSchema, bridgeRecordFile(paths))
  if (record.status !== 'ok') {
    throw new Error(`Missing bridge record for ${runId}`)
  }
  await bridgeControl(record.value, 30_000).screenshot()
}

async function readBridgeStatusMode(runId: string, log: (line: string) => void): Promise<string> {
  const paths = runPaths(runId)
  const record = readJsonFile(BridgeRecordSchema, bridgeRecordFile(paths))
  if (record.status !== 'ok') {
    throw new Error(`Missing bridge record for ${runId}`)
  }
  const status = await bridgeControl(record.value, 5_000).status()
  log(
    `GET /status mode=${status.mode} fault=${status.fault} attached=${String(status.attached)} inFlight=${String(status.inFlight !== null)} quarantine=${status.quarantine?.reason ?? 'none'}`,
  )
  return status.mode
}

async function readSpeculosScreen(healthUrl: string): Promise<string[]> {
  const response = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) })
  const parsed = parseUnknown(SpeculosEventsSchema, await response.json())
  if (parsed.isErr()) {
    return []
  }
  return parsed.unwrap().events.map((event) => event.text ?? '')
}

async function openShimBtc(driveUrl: string): Promise<LedgerBtcApp> {
  const hid = installWebHidShim({
    navigator: {},
    fetch: async (input, init) => fetch(`${driveUrl}${input instanceof Request ? input.url : input.toString()}`, init),
  })
  assert.ok(hid !== null)
  const [device] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
  assert.ok(device !== undefined)
  await device.open()
  return new LedgerBtcApp({ transport: new TransportWebHID(device) })
}

const StatusCodeErrorSchema = z.object({ statusCode: z.number() })

async function signChallengeOnce(btc: LedgerBtcApp): Promise<{ ok: true } | { ok: false; statusCode: number }> {
  try {
    const res = await btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex'))
    const verified = Verifier.verifySignature(
      PRIMARY_NATIVE_SEGWIT_ADDRESS,
      APP_MESSAGE,
      encodeHwAppBtcSignature(res),
      false,
    )
    assert.equal(verified, true)
    return { ok: true }
  } catch (error) {
    const parsed = parseUnknown(StatusCodeErrorSchema, error)
    return { ok: false, statusCode: parsed.isOk() ? parsed.unwrap().statusCode : -1 }
  }
}

export interface DeviceStateObservation {
  stdout: string
  stderr: string
  code: number | null
  signal?: NodeJS.Signals | null
  timedOut?: boolean
}

export interface WaitForDeviceStateOptions {
  runId: string
  label: string
  predicate: (statusText: string) => boolean
  timeoutMs?: number
  helperOpts?: HelperCallOptions
  probe?: () => Promise<DeviceStateObservation>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const DEVICE_STATE_BACKOFF_MS: readonly number[] = [100, 200, 400, 500]

function logStatusObservation(runId: string, obs: DeviceStateObservation, log?: (line: string) => void): void {
  if (log === undefined) {
    return
  }
  log(`$ helpers/verify emulator status --device ledger --run ${runId}`)
  if (obs.stdout.trim() !== '') {
    for (const line of obs.stdout.replace(/\r?\n$/, '').split(/\r?\n/)) {
      log(line)
    }
  }
  if (obs.stderr.trim() !== '') {
    for (const line of obs.stderr.replace(/\r?\n$/, '').split(/\r?\n/)) {
      log(line)
    }
  }
  log(
    `helpers/verify emulator exit=${String(obs.code)} signal=${String(obs.signal ?? null)}${obs.timedOut === true ? ' timedOut=true' : ''}`,
  )
}

export async function waitForDeviceState(options: WaitForDeviceStateOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const sleep = options.sleep ?? wait
  const now = options.now ?? Date.now
  const statusArgs = ['emulator', 'status', '--device', 'ledger', '--run', options.runId] as const
  const silentOpts: HelperCallOptions = {
    timeoutMs: options.helperOpts?.timeoutMs,
    extraEnv: options.helperOpts?.extraEnv,
    onSpawn: options.helperOpts?.onSpawn,
  }
  const probe =
    options.probe ??
    (async (): Promise<DeviceStateObservation> => {
      const res = await runHelperAsync(statusArgs, silentOpts)
      return {
        stdout: res.stdout,
        stderr: res.stderr,
        code: res.code,
        signal: res.signal,
        timedOut: res.timedOut,
      }
    })

  const deadline = now() + timeoutMs
  let attempt = 0
  let last: DeviceStateObservation = { stdout: '', stderr: '', code: null, signal: null, timedOut: false }

  for (;;) {
    last = await probe()
    attempt += 1
    if (last.code === 0 && options.predicate(last.stdout)) {
      logStatusObservation(options.runId, last, options.helperOpts?.log)
      return last.stdout
    }
    const remaining = deadline - now()
    if (remaining <= 0) {
      logStatusObservation(options.runId, last, options.helperOpts?.log)
      const combined = [last.stdout.trim(), last.stderr.trim()].filter((part) => part !== '').join(' | ')
      throw new Error(
        `Device state never matched ${options.label} within ${timeoutMs}ms (${attempt} polls); last status (exit=${String(last.code)}): ${combined}`,
      )
    }
    const stepDelay = DEVICE_STATE_BACKOFF_MS[Math.min(attempt - 1, DEVICE_STATE_BACKOFF_MS.length - 1)] ?? 500
    await sleep(Math.min(stepDelay, remaining))
  }
}

export interface ProveControlPage {
  isProveControlVisible: () => Promise<boolean>
  isNextVisible: () => Promise<boolean>
  clickNext: (timeoutMs: number) => Promise<void>
}

export interface AdvanceToProveControlOptions {
  page: ProveControlPage
  timeoutMs?: number
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  onNextClick?: () => void
}

function createProveControlPage(page: Page): ProveControlPage {
  const proveButton = page.getByRole('button', { name: 'Prove Control', exact: true }).first()
  const nextButton = page.getByRole('button', { name: 'Next', exact: true }).first()
  return {
    isProveControlVisible: async () => proveButton.isVisible(),
    isNextVisible: async () => nextButton.isVisible(),
    clickNext: async (timeoutMs: number) => {
      await nextButton.click({ timeout: timeoutMs })
    },
  }
}

export async function advanceToProveControlStep(options: AdvanceToProveControlOptions): Promise<number> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const pollMs = options.pollMs ?? 150
  const sleep = options.sleep ?? wait
  const now = options.now ?? Date.now
  const deadline = now() + timeoutMs
  let nextClicks = 0
  let lastClickErrorMessage: string | null = null

  const timeoutError = (): Error => {
    const detail = lastClickErrorMessage !== null ? ` (last Next click error: ${lastClickErrorMessage})` : ''
    return new Error(
      `Timed out waiting for Prove Control button within ${timeoutMs}ms after ${nextClicks} Next clicks${detail}`,
    )
  }

  for (;;) {
    if (await options.page.isProveControlVisible()) {
      return nextClicks
    }
    const remaining = deadline - now()
    if (remaining <= 0) {
      throw timeoutError()
    }
    if (await options.page.isNextVisible()) {
      try {
        await options.page.clickNext(Math.min(5_000, remaining))
        nextClicks += 1
        lastClickErrorMessage = null
        options.onNextClick?.()
      } catch (error) {
        lastClickErrorMessage = error instanceof Error ? error.message : String(error)
      }
      if (await options.page.isProveControlVisible()) {
        return nextClicks
      }
    }
    const afterRemaining = deadline - now()
    if (afterRemaining <= 0) {
      throw timeoutError()
    }
    await sleep(Math.min(pollMs, afterRemaining))
  }
}

function runQuerySql(runId: string, sql: string): SqlRow[] {
  const paths = runPaths(runId)
  const state = readJsonOrThrow(readRunState(paths))
  if (state === null) {
    throw new Error(`Run ${runId} has no valid run.json`)
  }
  return queryRunDatabase(paths, state, sql)
}

export async function runAddLedgerRecipe(ctx: LedgerExerciseContext): Promise<void> {
  const { runId, log, sharedBrowser } = ctx
  const helperOpts = helperOptsFor(ctx)
  await runHelperChecked(['evidence', 'begin', 'add-ledger', '--run', runId], helperOpts)
  const recipeOutDir = resolve(EVIDENCE_ROOT, runId, 'add-ledger')
  const attempts = readdirSync(recipeOutDir)
    .filter((entry) => entry.startsWith('attempt-'))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
  const attemptDir = join(recipeOutDir, attempts[attempts.length - 1] ?? 'attempt-1')
  mkdirSync(attemptDir, { recursive: true })

  let shot = 0
  const traceLines: string[] = ['# Trace: add-ledger (Playwright with Chrome)']
  const journeyBudget: JourneyBudget = ctx.journeyBudget ?? { startedAtMs: Date.now(), timeoutMs: 360_000 }
  const logPhase = (phase: string): void => {
    const line = formatJourneyPhaseBudget(phase, journeyBudget)
    log(line)
    traceLines.push(`- ${line}`)
  }
  const ownBrowser =
    sharedBrowser === undefined
      ? await chromium.launch({
          executablePath: CHROME_EXECUTABLE,
          headless: true,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          args: ['--disable-background-networking', '--no-first-run'],
        })
      : null
  if (ownBrowser !== null) {
    ctx.onBrowser?.(ownBrowser)
  }
  const browser = sharedBrowser ?? ownBrowser
  assert.ok(browser !== null)
  const browserCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await browserCtx.newPage()

  const snap = async (name: string): Promise<void> => {
    shot += 1
    const file = join(attemptDir, `${String(shot).padStart(2, '0')}-${name}.png`)
    await page.screenshot({ path: file })
    traceLines.push(`- screenshot ${name}`)
  }
  const seeText = async (text: string, timeout = 30_000): Promise<void> => {
    await page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout })
    traceLines.push(`- saw: ${text}`)
  }
  const click = async (role: 'button' | 'link', name: string): Promise<void> => {
    await page.getByRole(role, { name, exact: true }).first().click({ timeout: 30_000 })
    traceLines.push(`- clicked ${role} ${name}`)
  }
  const seeButton = async (name: string): Promise<void> => {
    await page.getByRole('button', { name, exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
    traceLines.push(`- saw: button ${name}`)
  }
  const doctorExpect = async (expectPass: boolean): Promise<void> => {
    const res = await runHelperAsync(['doctor', '--run', runId, '--save', attemptDir], helperOpts)
    if ((res.code === 0) !== expectPass) {
      throw new Error(
        `doctor expected ${expectPass ? 'PASS' : 'FAIL'}, got code ${String(res.code)}: ${res.stdout}${res.stderr}`,
      )
    }
  }
  const proveFlow = async (beforeProve?: () => Promise<void>): Promise<void> => {
    await advanceToProveControlStep({
      page: createProveControlPage(page),
      onNextClick: () => {
        traceLines.push('- clicked button Next')
      },
    })
    traceLines.push('- saw: button Prove Control')
    await beforeProve?.()
    await click('button', 'Prove Control')
    await waitForDeviceState({
      runId,
      label: 'review prompt',
      predicate: (statusText) => /screen=review\b/.test(statusText),
      helperOpts,
    })
  }
  const retryThen = async (): Promise<void> => {
    const toast = page
      .locator('[role=status], [role=alert]')
      .filter({ hasText: 'Ledger device disconnected' })
      .getByRole('button', { name: 'Retry' })
    if ((await toast.count()) > 0) {
      await toast.first().click()
    } else {
      await click('button', 'Retry')
    }
    await page.waitForLoadState('load')
    await page.getByRole('button', { name: 'Next', exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
  }
  const buildSql = (id: string, withAddress: boolean): string =>
    `SELECT a.id, a.status, k.derivation_path, c.id AS challenge_id, s.id AS message_id, c.is_satisfied, length(s.signature) AS signature_length, s.signed_at${withAddress ? ', s.address' : ''} FROM accounts a JOIN keystores k ON k.account_id = a.id JOIN challenges c ON c.account_id = a.id JOIN signed_messages s ON s.challenge_id = c.id AND s.keystore_id = k.id WHERE a.id = '${id}' AND k.wallet = 'ledger'`
  const queryClaim = (id: string, file: string, withAddress = false): SqlRow => {
    const rows = runQuerySql(runId, buildSql(id, withAddress))
    writeFileSync(join(attemptDir, file), `${JSON.stringify(rows, null, 2)}\n`)
    assert.equal(rows.length, 1, `Expected one claim row in ${file}`)
    const first = rows[0]
    assert.ok(first !== undefined, `Expected claim row in ${file}`)
    return first
  }

  let recipeFailed = false
  try {
    logPhase('start')
    let url = ctx.driveUrl
    await page.goto(`${url}/accounts`)
    await click('link', 'Add Account')
    await page.getByText('Ledger', { exact: true }).first().click()
    await seeText('Verifying Ownership With Your Ledger')
    await seeButton('Back')
    await seeButton('Next')

    logPhase('fault-locked')
    await runHelperChecked(['emulator', 'fault', '--device', 'ledger', '--mode', 'locked', '--run', runId], helperOpts)
    await click('button', 'Next')
    await seeText('Locked device. Unlock the device and click retry.')
    await seeButton('Retry')
    await snap('locked')
    await waitForDeviceState({
      runId,
      label: 'idle with fault=locked',
      predicate: (statusText) => /screen=idle\b/.test(statusText) && /fault=locked\b/.test(statusText),
      helperOpts,
    })
    await doctorExpect(false)

    logPhase('fault-wrong-app')
    await runHelperChecked(
      ['emulator', 'fault', '--device', 'ledger', '--mode', 'wrong-app', '--run', runId],
      helperOpts,
    )
    await click('button', 'Retry')
    await Promise.race([
      page.getByRole('button', { name: 'Next', exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 }),
      page
        .getByText('Wrong app open. Please open the Bitcoin app on your device and click retry.', { exact: true })
        .first()
        .waitFor({ state: 'visible', timeout: 30_000 }),
    ])
    if ((await page.getByRole('button', { name: 'Next', exact: true }).count()) > 0) {
      await click('button', 'Next')
    }
    await seeText('Wrong app open. Please open the Bitcoin app on your device and click retry.')
    await seeButton('Retry')
    await snap('wrong-app')
    await doctorExpect(false)
    await waitForDeviceState({
      runId,
      label: 'fault=wrong-app',
      predicate: (statusText) => /fault=wrong-app\b/.test(statusText),
      helperOpts,
    })

    logPhase('scan-and-connect')
    await runHelperChecked(['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId], helperOpts)
    await doctorExpect(true)
    await click('button', 'Retry')
    await Promise.race([
      page.getByRole('button', { name: 'Next', exact: true }).first().waitFor({ state: 'visible', timeout: 60_000 }),
      page.getByText('Scan complete!', { exact: true }).first().waitFor({ state: 'visible', timeout: 60_000 }),
    ])
    if ((await page.getByRole('button', { name: 'Next', exact: true }).count()) > 0) {
      await click('button', 'Next')
    }
    await seeText('Scan complete!', 60_000)
    await seeText('0.05000000 BTC')
    await seeText('0.15000000 BTC')
    assert.equal(await page.getByRole('button', { name: 'Select Bitcoin 1', exact: true }).count(), 3)
    await snap('scan-complete')
    const card = page
      .locator('div')
      .filter({ hasText: '0.20000000 BTC' })
      .filter({ has: page.getByRole('button', { name: 'Select Bitcoin 1' }) })
      .last()
    await card.getByRole('button', { name: 'Select Bitcoin 1' }).click()
    await seeText('Continue verification with the selected account?')
    await seeButton('No, Cancel')
    await click('button', 'Yes, Continue')
    await page.waitForURL(/\/accounts\/[^/]+\/signing/, { timeout: 30_000 })
    const claimId = new URL(page.url()).pathname.split('/')[2] ?? ''
    const onSigning = async (): Promise<void> => {
      await page.waitForURL(new RegExp(`/accounts/${claimId}/signing$`), { timeout: 30_000 })
    }
    let before: SqlRow | undefined
    await proveFlow(async () => {
      await seeText('Proving Control With Your Ledger')
      await seeText(PRIMARY_NATIVE_SEGWIT_ADDRESS)
      await seeText("m/84'/0'/0'/0/0")
      before = queryClaim(claimId, 'stored-connect.json')
    })
    assert.ok(before !== undefined)
    assert.equal(before['derivation_path'], 'm/84h/0h/0h')
    const triple = (row: SqlRow): string =>
      `${String(row['id'])}|${String(row['challenge_id'])}|${String(row['message_id'])}`
    const expectedTriple = triple(before)
    await snap('before-unplug')
    await runHelperChecked(
      [
        'emulator',
        'screenshot',
        '--device',
        'ledger',
        '--recipe',
        'add-ledger',
        '--step',
        'before-unplug',
        '--run',
        runId,
      ],
      helperOpts,
    )

    logPhase('disconnect-recovery')
    await runHelperChecked(['emulator', 'disconnect', '--device', 'ledger', '--run', runId], helperOpts)
    await seeText('Ledger device disconnected', 30_000)
    await seeText('An unknown error occurred when connecting to your Ledger. Please try again.', 30_000)
    await seeText('Plug in your device and click in retry.')
    await seeButton('Retry')
    await snap('disconnect-toast-and-error')
    await waitForDeviceState({
      runId,
      label: 'idle, detached, quarantine=none',
      predicate: (statusText) =>
        /screen=idle\b/.test(statusText) && /attached=no\b/.test(statusText) && /quarantine=none\b/.test(statusText),
      helperOpts,
    })
    await runHelperChecked(
      [
        'emulator',
        'screenshot',
        '--device',
        'ledger',
        '--recipe',
        'add-ledger',
        '--step',
        'idle-after-disconnect',
        '--run',
        runId,
      ],
      helperOpts,
    )
    await doctorExpect(false)
    const disc = queryClaim(claimId, 'stored-disconnected.json')

    logPhase('reject-recovery')
    await runHelperChecked(['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId], helperOpts)
    await waitForDeviceState({
      runId,
      label: 'attached after replug',
      predicate: (statusText) => /attached=yes\b/.test(statusText),
      helperOpts,
    })
    await doctorExpect(true)
    await retryThen()
    await onSigning()
    await proveFlow()
    await runHelperChecked(['emulator', 'reject', '--device', 'ledger', '--run', runId], helperOpts)
    await seeText('The user rejected the the action on the device.')
    await seeButton('Retry')
    await snap('user-reject')
    const rej = queryClaim(claimId, 'stored-rejected.json')

    logPhase('bad-sig-recovery')
    await runHelperChecked(['emulator', 'fault', '--device', 'ledger', '--mode', 'bad-sig', '--run', runId], helperOpts)
    await doctorExpect(false)
    await click('button', 'Retry')
    await page.getByRole('button', { name: 'Next', exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
    await onSigning()
    await proveFlow()
    await runHelperChecked(['emulator', 'press', '--device', 'ledger', '--run', runId], helperOpts)
    await seeText('Unknown error: Invalid signature')
    await seeButton('Retry')
    await snap('bad-sig')
    const bad = queryClaim(claimId, 'stored-bad-signature.json')

    logPhase('flex-verify-and-details')
    await runHelperChecked(['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId], helperOpts)
    await waitForDeviceState({
      runId,
      label: 'idle before sign',
      predicate: (statusText) => /screen=idle\b/.test(statusText),
      timeoutMs: 30_000,
      helperOpts,
    }).catch(async () => {
      await runHelperAsync(
        ['emulator', 'press', '--device', 'ledger', '--button', 'dismiss', '--run', runId],
        helperOpts,
      )
    })
    await doctorExpect(true)
    await click('button', 'Retry')
    await page.getByRole('button', { name: 'Next', exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
    await onSigning()
    await proveFlow()
    await runHelperChecked(['emulator', 'press', '--device', 'ledger', '--run', runId], helperOpts)
    await page.waitForURL(new RegExp(`/accounts/verify/receipt/${claimId}$`), { timeout: 30_000 })
    await seeText('Ledger Verified!')
    await seeText('0.20000000')
    await page
      .getByText(/^verified$/i)
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 })
    await page.getByText('Generate Statement', { exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
    await seeButton('View Ledger')
    await page.waitForTimeout(1_000)
    await snap('verified-receipt')
    const okRow = queryClaim(claimId, 'stored-verified.json', true)
    for (const [label, row] of [
      ['connect', before],
      ['disconnected', disc],
      ['rejected', rej],
      ['bad-signature', bad],
    ] as const) {
      assert.equal(triple(row), expectedTriple, `${label} triple mismatch`)
      assert.equal(row['status'], 'pending', `${label} status`)
      assert.equal(row['is_satisfied'], 0, `${label} is_satisfied`)
      assert.equal(row['signature_length'], null, `${label} signature_length`)
      assert.equal(row['signed_at'], null, `${label} signed_at`)
    }
    assert.equal(triple(okRow), expectedTriple)
    assert.equal(okRow['status'], 'verified')
    assert.equal(okRow['is_satisfied'], 1)
    assert.equal(okRow['signature_length'], 88)
    assert.notEqual(okRow['signed_at'], null)
    assert.equal(okRow['address'], PRIMARY_NATIVE_SEGWIT_ADDRESS)
    await click('button', 'View Ledger')
    await seeText('Bitcoin Native Segwit 1')
    await seeText('0.20000000 BTC')
    await page
      .getByText(/^verified$/i)
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 })
    await seeText('Native SegWit (P2WPKH)')
    await snap('account-details')

    logPhase('empty-seed-scan')
    ctx.onTrackRunState?.()
    await runHelperChecked(['emulator', 'stop', '--device', 'ledger', '--run', runId], helperOpts)
    const emptyStart = await runHelperChecked(
      ['emulator', 'start', '--device', 'ledger', '--seed', 'empty', '--bridge', '--run', runId],
      helperOpts,
    )
    ctx.onTrackRunState?.()
    const emptyUrlMatch = /Open Control Center at (\S+)/.exec(emptyStart)
    assert.ok(emptyUrlMatch?.[1] !== undefined)
    url = emptyUrlMatch[1]
    await page.goto(`${url}/accounts/verify/ledger`)
    await click('button', 'Next')
    await seeText('No wallets found', 60_000)
    await seeButton('Back')
    assert.equal(
      runQuerySql(
        runId,
        "SELECT a.id FROM accounts a JOIN keystores k ON k.account_id = a.id WHERE k.wallet = 'ledger'",
      ).length,
      1,
    )
    await snap('no-wallets')

    logPhase('nanosp-start-and-scan')
    ctx.onTrackRunState?.()
    await runHelperChecked(['emulator', 'stop', '--device', 'ledger', '--run', runId], helperOpts)
    const nanoStart = await runHelperChecked(
      ['emulator', 'start', '--device', 'ledger', '--model', 'nanosp', '--bridge', '--run', runId],
      helperOpts,
    )
    ctx.onTrackRunState?.()
    const nanoUrlMatch = /Open Control Center at (\S+)/.exec(nanoStart)
    assert.ok(nanoUrlMatch?.[1] !== undefined)
    url = nanoUrlMatch[1]
    await page.goto(`${url}/accounts/verify/ledger`)
    await click('button', 'Next')
    await seeText('Scan complete!', 60_000)
    const nanoCard = page
      .locator('div')
      .filter({ hasText: '0.15000000 BTC' })
      .filter({ has: page.getByRole('button', { name: 'Select Bitcoin 1' }) })
      .last()
    await nanoCard.getByRole('button', { name: 'Select Bitcoin 1' }).click()
    await click('button', 'Yes, Continue')
    await page.waitForURL(/\/accounts\/[^/]+\/signing/, { timeout: 30_000 })
    logPhase('nanosp-prove-and-press')
    await proveFlow()
    await runHelperChecked(['emulator', 'press', '--device', 'ledger', '--run', runId], helperOpts)
    logPhase('nanosp-verify-and-db')
    await page.waitForURL(/\/accounts\/verify\/receipt\//, { timeout: 60_000 })
    await seeText('Ledger Verified!')
    await seeText('0.15000000')
    await page.waitForTimeout(1_000)
    await snap('nanosp-verified')
    const finalRows = runQuerySql(
      runId,
      "SELECT a.status, k.derivation_path FROM accounts a JOIN keystores k ON k.account_id = a.id WHERE k.wallet = 'ledger' ORDER BY k.derivation_path",
    )
    writeFileSync(join(attemptDir, 'stored-final.json'), `${JSON.stringify(finalRows, null, 2)}\n`)
    assert.deepEqual(
      finalRows.map((row) => [row['status'], row['derivation_path']]),
      [
        ['verified', 'm/49h/0h/0h'],
        ['verified', 'm/84h/0h/0h'],
      ],
    )
    await doctorExpect(true)
    logPhase('complete')
    writeFileSync(join(attemptDir, 'trace.md'), `${traceLines.join('\n')}\n`)
    await runHelperChecked(['evidence', 'record', 'add-ledger', '--status', 'verified', '--run', runId], helperOpts)
    ctx.onRecipeCompleted?.()
    log('add-ledger verified')
  } catch (error) {
    recipeFailed = true
    await snap('failure').catch(() => {})
    await runHelperAsync(
      [
        'evidence',
        'record',
        'add-ledger',
        '--status',
        'failed',
        '--reason',
        error instanceof Error ? error.message.slice(0, 500) : String(error),
        '--run',
        runId,
      ],
      helperOpts,
    )
    throw error
  } finally {
    const teardownWork = async (): Promise<void> => {
      await browserCtx.close().catch(() => {})
      if (ownBrowser !== null) {
        await ownBrowser.close().catch(() => {})
        ctx.onBrowserClosed?.(ownBrowser)
      }
    }
    if (recipeFailed) {
      try {
        await runBoundedTeardown(RECIPE_TEARDOWN_TIMEOUT_MS, `${runId} add-ledger`, teardownWork)
      } catch (teardownErr) {
        log(teardownErr instanceof Error ? teardownErr.message : String(teardownErr))
      }
    } else {
      await runBoundedTeardown(RECIPE_TEARDOWN_TIMEOUT_MS, `${runId} add-ledger`, teardownWork)
    }
  }
}

export async function runHardwareTestPageRecipe(ctx: LedgerExerciseContext): Promise<void> {
  const { runId, driveUrl, log, sharedBrowser } = ctx
  const helperOpts = helperOptsFor(ctx)
  await runHelperChecked(['evidence', 'begin', 'hardware-test-page', '--run', runId], helperOpts)
  const recipeOutDir = resolve(EVIDENCE_ROOT, runId, 'hardware-test-page')
  const attempts = readdirSync(recipeOutDir)
    .filter((entry) => entry.startsWith('attempt-'))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
  const attemptDir = join(recipeOutDir, attempts[attempts.length - 1] ?? 'attempt-1')
  mkdirSync(attemptDir, { recursive: true })

  let shot = 0
  const traceLines: string[] = ['# Trace: hardware-test-page (Playwright with Chrome)']
  const ownBrowser =
    sharedBrowser === undefined
      ? await chromium.launch({
          executablePath: CHROME_EXECUTABLE,
          headless: true,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          args: ['--disable-background-networking', '--no-first-run'],
        })
      : null
  if (ownBrowser !== null) {
    ctx.onBrowser?.(ownBrowser)
  }
  const browser = sharedBrowser ?? ownBrowser
  assert.ok(browser !== null)
  const browserCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await browserCtx.newPage()

  const snap = async (name: string): Promise<void> => {
    shot += 1
    await page.screenshot({ path: join(attemptDir, `${String(shot).padStart(2, '0')}-${name}.png`) })
    traceLines.push(`- screenshot ${name}`)
  }
  const doctorExpect = async (expectPass: boolean): Promise<void> => {
    const res = await runHelperAsync(['doctor', '--run', runId, '--save', attemptDir], helperOpts)
    if ((res.code === 0) !== expectPass) {
      throw new Error(`doctor expected ${expectPass ? 'PASS' : 'FAIL'}, got ${String(res.code)}`)
    }
  }
  const box = page.locator('textarea').first()
  const BoxValuesSchema = z.array(z.string())
  /** Records every value the box shows, so a click that clears it and prints the same model still counts. */
  const watchBox = async (): Promise<void> => {
    await box.evaluate((el) => {
      const seen: string[] = []
      el.dataset['verifySeen'] = '[]'
      new MutationObserver(() => {
        if (el instanceof HTMLTextAreaElement) {
          seen.push(el.value)
          el.dataset['verifySeen'] = JSON.stringify(seen)
        }
      }).observe(el, { childList: true, characterData: true, subtree: true })
    })
  }
  const boxValues = async (): Promise<string[]> =>
    parseUnknown(BoxValuesSchema, JSON.parse((await box.getAttribute('data-verify-seen')) ?? '[]')).expect('box values')
  const freshPage = async (): Promise<void> => {
    await page.getByText('Hardware Wallet Test Page').first().waitFor({ state: 'visible', timeout: 30_000 })
    await page
      .getByRole('button', { name: 'Show Trezor Device Details', exact: true })
      .waitFor({ state: 'visible', timeout: 30_000 })
    await page.waitForTimeout(800)
    assert.equal(await box.inputValue(), '')
  }
  const clickDetails = async (expected: RegExp): Promise<void> => {
    const prev = await box.inputValue()
    await page
      .getByRole('button', { name: 'Show Ledger Device Details', exact: true })
      .first()
      .click({ timeout: 30_000 })
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const value = await box.inputValue()
      if (value !== prev && value.trim() !== '') {
        break
      }
      await wait(150)
    }
    const finalVal = await box.inputValue()
    traceLines.push(`- box: ${finalVal.replace(/\s+/g, ' ')}`)
    assert.match(finalVal, expected)
  }

  try {
    await page.goto(`${driveUrl}/test/hardware-wallets`)
    await freshPage()
    await clickDetails(/"model": "Unknown"/)
    await snap('first-click-unknown')
    await clickDetails(/"model": "Ledger\sFlex"/)
    await snap('second-click-flex')
    await waitForDeviceState({
      runId,
      label: 'idle screen after hardware-test-page',
      predicate: (statusText) => /screen=idle\b/.test(statusText),
      helperOpts,
    })

    await runHelperChecked(['emulator', 'disconnect', '--device', 'ledger', '--run', runId], helperOpts)
    await page.waitForTimeout(500)
    await watchBox()
    await page.getByRole('button', { name: 'Show Ledger Device Details', exact: true }).first().click()
    const cachedDeadline = Date.now() + 10_000
    let values = await boxValues()
    while (Date.now() < cachedDeadline && !(values.includes('') && /Ledger\sFlex/.test(values.at(-1) ?? ''))) {
      await wait(50)
      values = await boxValues()
    }
    assert.equal(values.includes(''), true, `Expected the click to clear the box first, saw ${JSON.stringify(values)}`)
    assert.match(await box.inputValue(), /"model": "Ledger\sFlex"/)
    await snap('same-page-disconnect')

    await page.reload()
    await freshPage()
    await waitForDeviceState({
      runId,
      label: 'detached after disconnect',
      predicate: (statusText) => /attached=no\b/.test(statusText),
      helperOpts,
    })
    await doctorExpect(false)
    await clickDetails(/"error": "Error, try one more time"/)
    await snap('ledger-error')

    await runHelperChecked(['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId], helperOpts)
    await page.reload()
    await freshPage()
    await clickDetails(/"model": "Unknown"/)
    await clickDetails(/"model": "Ledger\sFlex"/)
    await snap('replug-recovered')
    await doctorExpect(true)
    writeFileSync(join(attemptDir, 'trace.md'), `${traceLines.join('\n')}\n`)
    await runHelperChecked(
      ['evidence', 'record', 'hardware-test-page', '--status', 'verified', '--run', runId],
      helperOpts,
    )
    log('hardware-test-page verified')
  } catch (error) {
    await snap('failure').catch(() => {})
    await runHelperAsync(
      [
        'evidence',
        'record',
        'hardware-test-page',
        '--status',
        'failed',
        '--reason',
        error instanceof Error ? error.message.slice(0, 500) : String(error),
        '--run',
        runId,
      ],
      helperOpts,
    )
    throw error
  } finally {
    await browserCtx.close().catch(() => {})
    if (ownBrowser !== null) {
      await ownBrowser.close().catch(() => {})
      ctx.onBrowserClosed?.(ownBrowser)
    }
  }
}

async function runLifecycleBrowserStep(
  ctx: LedgerExerciseContext,
  url: string,
  action: 'before' | 'after',
): Promise<void> {
  const { runId, sharedBrowser } = ctx
  const outDir = resolve(EVIDENCE_ROOT, runId)
  mkdirSync(outDir, { recursive: true })
  const ownBrowser =
    sharedBrowser === undefined
      ? await chromium.launch({
          executablePath: CHROME_EXECUTABLE,
          headless: true,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          args: ['--disable-background-networking', '--no-first-run'],
        })
      : null
  if (ownBrowser !== null) {
    ctx.onBrowser?.(ownBrowser)
  }
  const browser = sharedBrowser ?? ownBrowser
  assert.ok(browser !== null)
  const browserCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await browserCtx.newPage()
  try {
    await page.goto(`${url}/test/hardware-wallets`)
    const button = page.getByRole('button', { name: 'Show Ledger Device Details' })
    await button.waitFor()
    await page.waitForTimeout(600)
    const clickExpect = async (pattern: string): Promise<void> => {
      await button.click()
      await page.waitForFunction((source) => {
        const area = document.querySelector('textarea')
        return area instanceof HTMLTextAreaElement && new RegExp(source).test(area.value)
      }, pattern)
    }
    await clickExpect('Unknown')
    await clickExpect('Ledger\\sFlex')
    await page.screenshot({ path: join(outDir, `${action}-hardware.png`) })
    if (action === 'before') {
      const sessRes = await fetch(`${url}/__bcc_verify/ledger/session`, { method: 'POST' })
      assert.equal(sessRes.status, 200)
      const session = new URLSearchParams(await sessRes.text()).get('session') ?? ''
      const rootPayload = `e11000003605800000548000000080000000000000000000000010${'00'.repeat(32)}`
      const rootRes = await fetch(`${url}/__bcc_verify/ledger/apdu`, {
        method: 'POST',
        body: new URLSearchParams({ session, channel: '257', apdu: rootPayload }),
      })
      assert.equal(rootRes.status, 200)
      const rootText = await rootRes.text()
      assert.equal(rootText.slice(-4).toLowerCase(), 'e000')
      const nextRes = await fetch(`${url}/__bcc_verify/ledger/session`, { method: 'POST' })
      assert.equal(nextRes.status, 409)
      assert.match(await nextRes.text(), /continuation-lost/)
    }
  } finally {
    await browserCtx.close().catch(() => {})
    if (ownBrowser !== null) {
      await ownBrowser.close().catch(() => {})
      ctx.onBrowserClosed?.(ownBrowser)
    }
  }
}

export async function runQuarantineExercise(ctx: LedgerExerciseContext, restart: boolean): Promise<void> {
  const { runId, driveUrl } = ctx
  const helperOpts = helperOptsFor(ctx)
  await runHelperChecked(['emulator', 'disconnect', '--device', 'ledger', '--run', runId], helperOpts)
  const pressDisc = await runHelperAsync(['emulator', 'press', '--device', 'ledger', '--run', runId], helperOpts)
  assert.equal(pressDisc.code, 1)
  await runHelperChecked(['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId], helperOpts)
  await runHelperChecked(['doctor', '--run', runId], helperOpts)
  await runLifecycleBrowserStep(ctx, driveUrl, 'before')
  await runHelperChecked(['emulator', 'status', '--device', 'ledger', '--run', runId], helperOpts)
  const resetFail = await runHelperAsync(
    ['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId],
    helperOpts,
  )
  assert.equal(resetFail.code, 1)
  const docFail = await runHelperAsync(['doctor', '--run', runId], helperOpts)
  assert.equal(docFail.code, 1)
  if (restart) {
    ctx.onTrackRunState?.()
    await runHelperChecked(['emulator', 'stop', '--device', 'ledger', '--run', runId], helperOpts)
    await runHelperChecked(['emulator', 'start', '--device', 'ledger', '--bridge', '--run', runId], helperOpts)
    ctx.onTrackRunState?.()
    await runHelperChecked(['doctor', '--run', runId], helperOpts)
    const state = readJsonOrThrow(readRunState(runPaths(runId)))
    const newUrl = state?.emulators?.[0]?.bridge?.url
    assert.ok(newUrl !== undefined)
    await runLifecycleBrowserStep(ctx, newUrl, 'after')
  }
}

const PRESS_RECEIVED_LINE = 'control /press received, reply pending'

function countPressReceived(logFile: string): number {
  if (!existsSync(logFile)) {
    return 0
  }
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.endsWith(` ${PRESS_RECEIVED_LINE}`)).length
}

/**
 * Waits until the bridge logs that it has a new press whose reply is still pending. A TCP connection on the control
 * port is not enough: under load the press can still be checking port ownership when one shows up.
 */
async function waitForPressReceived(
  logFile: string,
  before: number,
  isDone: () => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (countPressReceived(logFile) > before) {
      return
    }
    if (isDone()) {
      throw new Error(`emulator press finished before the bridge logged "${PRESS_RECEIVED_LINE}" in ${logFile}`)
    }
    await wait(50)
  }
  throw new Error(`The bridge did not log "${PRESS_RECEIVED_LINE}" in ${logFile} within ${timeoutMs} ms`)
}

async function waitForControlConnection(runId: string, isDone?: () => boolean, timeoutMs = 30_000): Promise<void> {
  const state = readJsonOrThrow(readRunState(runPaths(runId)))
  const controlPort = state?.emulators?.[0]?.bridge?.controlPort
  assert.ok(controlPort !== undefined, `Missing bridge controlPort for ${runId}`)
  const ignored = new Set<number>([process.pid, ...(listeningPidsByPort().get(controlPort) ?? [])])
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isDone?.() === true) {
      return
    }
    const conn = runCommandResult('lsof', ['-nP', `-iTCP:${controlPort}`, '-sTCP:ESTABLISHED', '-t'], {
      env: ChildEnv.with(),
      timeoutMs: 30_000,
    })
    const externalPids = conn.stdout
      .split(/\s+/)
      .map((item) => Number(item.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && !ignored.has(pid))
    if (externalPids.length > 0) {
      await wait(100)
      return
    }
    await wait(50)
  }
  throw new Error(`No client connected to bridge control port ${controlPort} within ${timeoutMs} ms`)
}

export async function runManualExercise(ctx: LedgerExerciseContext, model: 'flex' | 'nanosp'): Promise<void> {
  const { runId, driveUrl, log } = ctx
  const opts = helperOptsFor(ctx)
  assert.equal(await readBridgeStatusMode(runId, log), 'auto')

  const invalidPresses: ReadonlyArray<readonly string[]> = [
    [],
    ['--button', model === 'flex' ? 'left' : 'next'],
    ['--button', model === 'flex' ? 'approve' : 'both'],
  ]
  for (const args of invalidPresses) {
    const res = await runHelperAsync(['emulator', 'press', '--device', 'ledger', ...args, '--run', runId], opts)
    const combined = `${res.stdout}${res.stderr}`
    assert.equal(res.code, 1, `Expected exit 1 for idle/bad press ${args.join(' ')}: ${combined}`)
    assert.match(combined, /no prompt appeared|takes --button/, combined)
    assert.equal(await readBridgeStatusMode(runId, log), 'auto')
  }

  const btcAuto = await openShimBtc(driveUrl)
  const autoRes = await signChallengeOnce(btcAuto)
  assert.equal(autoRes.ok, true)
  await waitForDeviceState({
    runId,
    label: `${model} idle after auto`,
    predicate: (statusText) => /screen=idle\b/.test(statusText) && /\bauto\b/.test(statusText),
    helperOpts: opts,
  })
  assert.equal(await readBridgeStatusMode(runId, log), 'auto')

  if (model === 'flex') {
    const btcWrong = await openShimBtc(driveUrl)
    let pressDone = false
    const pressPromise = runHelperAsync(
      ['emulator', 'press', '--device', 'ledger', '--button', 'approve', '--run', runId],
      opts,
    ).finally(() => {
      pressDone = true
    })
    await waitForControlConnection(runId, () => pressDone)
    const signPromise = signChallengeOnce(btcWrong)
    const [pressOut, signOut] = await Promise.all([pressPromise, signPromise])
    assert.equal(pressOut.code, 1, `${pressOut.stdout}${pressOut.stderr}`)
    assert.match(`${pressOut.stdout}${pressOut.stderr}`, /doesn't fit/)
    assert.equal(signOut.ok, true)
    await waitForDeviceState({
      runId,
      label: `${model} idle after wrong-button auto`,
      predicate: (statusText) => /screen=idle\b/.test(statusText) && /\bauto\b/.test(statusText),
      helperOpts: opts,
    })
    assert.equal(await readBridgeStatusMode(runId, log), 'auto')
  }

  const btcRej = await openShimBtc(driveUrl)
  let rejectDone = false
  const rejectPromise = runHelperAsync(['emulator', 'reject', '--device', 'ledger', '--run', runId], opts).finally(
    () => {
      rejectDone = true
    },
  )
  await waitForControlConnection(runId, () => rejectDone)
  const rejSign = signChallengeOnce(btcRej)
  const [rejectOut, rejSignOut] = await Promise.all([rejectPromise, rejSign])
  const rejectCombined = `${rejectOut.stdout}${rejectOut.stderr}`
  assert.equal(rejectOut.code, 0, rejectCombined)
  assert.match(rejectOut.stdout, /^\s*idle$/m, rejectCombined)
  assert.match(rejectOut.stdout, /Ledger: rejected the prompt\. It now shows its idle screen\./, rejectCombined)
  assert.equal(rejSignOut.ok, false)
  assert.equal(rejSignOut.statusCode, 0x6985)
  assert.equal(await readBridgeStatusMode(runId, log), 'manual')

  const modelPattern = new RegExp(`model=${model}\\b`)
  const btcManual = await openShimBtc(driveUrl)
  let manualSettled = false
  const manualSignP = signChallengeOnce(btcManual).finally(() => {
    manualSettled = true
  })
  const cliWaitingStatus = await waitForDeviceState({
    runId,
    label: `${model} review prompt with APDU waiting in manual mode`,
    predicate: (statusText) =>
      modelPattern.test(statusText) && /screen=review\b/.test(statusText) && statusText.includes('APDU waiting'),
    helperOpts: opts,
  })
  assert.match(cliWaitingStatus, modelPattern, cliWaitingStatus)
  assert.match(cliWaitingStatus, /screen=review\b/, cliWaitingStatus)
  assert.match(cliWaitingStatus, /APDU waiting/, cliWaitingStatus)
  assert.equal(manualSettled, false)
  const manualPressOut = await runHelperChecked(['emulator', 'press', '--device', 'ledger', '--run', runId], opts)
  assert.match(manualPressOut, /^\s*idle$/m, manualPressOut)
  assert.match(manualPressOut, /Ledger: approved the prompt\. It now shows its idle screen\./, manualPressOut)
  const manualSignRes = await manualSignP
  assert.equal(manualSignRes.ok, true)
  assert.equal(await readBridgeStatusMode(runId, log), 'manual')

  log(`$ helpers/verify emulator press --device ledger --run ${runId}`)
  const waitPress = spawnDetached(HELPER_BIN, ['emulator', 'press', '--device', 'ledger', '--run', runId], {
    cwd: REPO_ROOT,
    env: verifyCliHelperEnv(),
  })
  ctx.onSpawn?.(waitPress)
  const waitPressRecorded = captureSpawnedGroup(waitPress, `${runId}-wait-press`)
  const waitPressExit = waitChildClose(waitPress, waitPressRecorded, 30_000)
  await waitForControlConnection(runId)
  assert.equal(signalVerifiedGroup(waitPress, waitPressRecorded, 'SIGINT'), true)
  const intOutcome = await waitPressExit
  log(
    `helpers/verify emulator exit=${String(intOutcome.code)} signal=${String(intOutcome.signal)} timedOut=${String(intOutcome.timedOut)}`,
  )
  assert.equal(intOutcome.timedOut, false)
  assert.equal(intOutcome.code === 130 || intOutcome.signal === 'SIGINT', true)

  const btcAfterCtrlC = await openShimBtc(driveUrl)
  let afterCtrlCSettled = false
  const afterCtrlCP = signChallengeOnce(btcAfterCtrlC).finally(() => {
    afterCtrlCSettled = true
  })
  const cliReviewStatus = await waitForDeviceState({
    runId,
    label: `${model} review prompt after Ctrl-C`,
    predicate: (statusText) =>
      modelPattern.test(statusText) && /screen=review\b/.test(statusText) && statusText.includes('APDU waiting'),
    helperOpts: opts,
  })
  assert.match(cliReviewStatus, /screen=review\b/, cliReviewStatus)
  await wait(2_000)
  assert.equal(afterCtrlCSettled, false)
  const afterCtrlCPressOut = await runHelperChecked(['emulator', 'press', '--device', 'ledger', '--run', runId], opts)
  assert.match(afterCtrlCPressOut, /^\s*idle$/m, afterCtrlCPressOut)
  assert.match(afterCtrlCPressOut, /Ledger: approved the prompt\. It now shows its idle screen\./, afterCtrlCPressOut)
  assert.equal((await afterCtrlCP).ok, true)

  const state = readJsonOrThrow(readRunState(runPaths(runId)))
  const healthUrl = state?.emulators?.[0]?.healthUrl
  assert.ok(healthUrl !== undefined)
  const btcNav = await openShimBtc(driveUrl)
  let navSettled = false
  const navSignP = signChallengeOnce(btcNav).finally(() => {
    navSettled = true
  })
  await waitForDeviceState({
    runId,
    label: `${model} review prompt before nav Ctrl-C`,
    predicate: (statusText) =>
      modelPattern.test(statusText) && /screen=review\b/.test(statusText) && statusText.includes('APDU waiting'),
    helperOpts: opts,
  })
  const initialScreen = JSON.stringify(await readSpeculosScreen(healthUrl))
  log(`$ helpers/verify emulator press --device ledger --run ${runId}`)
  const navDriver = spawnDetached(HELPER_BIN, ['emulator', 'press', '--device', 'ledger', '--run', runId], {
    cwd: REPO_ROOT,
    env: verifyCliHelperEnv(),
  })
  ctx.onSpawn?.(navDriver)
  const navDriverRecorded = captureSpawnedGroup(navDriver, `${runId}-nav-press`)
  const navExit = waitChildClose(navDriver, navDriverRecorded, 30_000)
  let changedScreen = initialScreen
  for (let i = 0; i < 600; i += 1) {
    const current = JSON.stringify(await readSpeculosScreen(healthUrl))
    if (current !== initialScreen && current !== '[]') {
      changedScreen = current
      break
    }
    if (navDriver.exitCode !== null || navDriver.signalCode !== null) {
      break
    }
    await wait(15)
  }
  assert.equal(signalVerifiedGroup(navDriver, navDriverRecorded, 'SIGINT'), true)
  const navOutcome = await navExit
  log(
    `helpers/verify emulator exit=${String(navOutcome.code)} signal=${String(navOutcome.signal)} timedOut=${String(navOutcome.timedOut)}`,
  )
  assert.equal(navOutcome.timedOut, false)
  assert.equal(navOutcome.code === 130 || navOutcome.signal === 'SIGINT', true)
  assert.notEqual(changedScreen, initialScreen)
  await waitForBridgeDriveIdle(runId)
  const stoppedScreen = JSON.stringify(await readSpeculosScreen(healthUrl))
  assert.notEqual(stoppedScreen, '[]')
  await wait(2_000)
  const laterScreen = JSON.stringify(await readSpeculosScreen(healthUrl))
  assert.equal(stoppedScreen, laterScreen)
  assert.equal(navSettled, false)
  const navPressOut = await runHelperChecked(['emulator', 'press', '--device', 'ledger', '--run', runId], opts)
  assert.match(navPressOut, /^\s*idle$/m, navPressOut)
  assert.match(navPressOut, /Ledger: approved the prompt\. It now shows its idle screen\./, navPressOut)
  assert.equal((await navSignP).ok, true)

  const faultLockedOut = await runHelperChecked(
    ['emulator', 'fault', '--device', 'ledger', '--mode', 'locked', '--run', runId],
    opts,
  )
  assert.match(faultLockedOut, /Ledger fault=locked, attached=yes/, faultLockedOut)
  const faultDoc = await runHelperAsync(['doctor', '--run', runId], opts)
  const faultDocCombined = `${faultDoc.stdout}${faultDoc.stderr}`
  assert.equal(faultDoc.code, 1, faultDocCombined)
  assert.match(faultDocCombined, /FAIL\s+emulators.*fault locked/, faultDocCombined)
  const faultOk1 = await runHelperChecked(
    ['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId],
    opts,
  )
  assert.match(faultOk1, /Ledger fault=ok, attached=yes/, faultOk1)
  const disconnectOut = await runHelperChecked(['emulator', 'disconnect', '--device', 'ledger', '--run', runId], opts)
  assert.match(disconnectOut, /Ledger disconnected: fault=ok, attached=no/, disconnectOut)
  const faultOk2 = await runHelperChecked(
    ['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId],
    opts,
  )
  assert.match(faultOk2, /Ledger fault=ok, attached=yes/, faultOk2)
  ctx.onTrackRunState?.()
  await runHelperChecked(['emulator', 'stop', '--device', 'ledger', '--run', runId], opts)
  await runHelperChecked(
    ['emulator', 'start', '--device', 'ledger', '--model', model, '--bridge', '--auto-approve', '--run', runId],
    opts,
  )
  ctx.onTrackRunState?.()
  assert.equal(await readBridgeStatusMode(runId, log), 'auto')
}

export async function runAcknowledgedUncertainExercise(ctx: LedgerExerciseContext): Promise<void> {
  const { runId, driveUrl, log } = ctx
  const opts = helperOptsFor(ctx)
  const state = readJsonOrThrow(readRunState(runPaths(runId)))
  const healthUrl = state?.emulators?.[0]?.healthUrl
  assert.ok(healthUrl !== undefined)
  const btc = await openShimBtc(driveUrl)
  const signPromise = signChallengeOnce(btc)
  await waitForDeviceState({
    runId,
    label: 'review prompt for takeover',
    predicate: (statusText) => /screen=review\b/.test(statusText) && statusText.includes('APDU waiting'),
    helperOpts: opts,
  })
  const initialScreen = JSON.stringify(await readSpeculosScreen(healthUrl))
  const pressPromise = runHelperAsync(['emulator', 'press', '--device', 'ledger', '--run', runId], opts)
  let advanced = false
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    const current = JSON.stringify(await readSpeculosScreen(healthUrl))
    if (current !== '[]' && current !== initialScreen) {
      advanced = true
      break
    }
    await wait(15)
  }
  assert.equal(advanced, true, 'Review screen never advanced during press')
  const takeoverRes = await fetch(`${driveUrl}/__bcc_verify/ledger/session`, { method: 'POST' })
  log(`New session takeover HTTP ${takeoverRes.status}`)
  const [pressOut] = await Promise.all([pressPromise, signPromise])
  const combined = `${pressOut.stdout}${pressOut.stderr}`
  log(`Acknowledged uncertain press exit=${String(pressOut.code)} ${combined.trim()}`)
  assert.equal(pressOut.code, 3, combined)
  assert.match(combined, /acknowledged/)
  ctx.onTrackRunState?.()
  await runHelperChecked(['emulator', 'stop', '--device', 'ledger', '--run', runId], opts)
  await runHelperChecked(
    ['emulator', 'start', '--device', 'ledger', '--model', 'flex', '--bridge', '--run', runId],
    opts,
  )
  ctx.onTrackRunState?.()
  await runHelperChecked(['doctor', '--run', runId], opts)
}

function verifyBridgeListenerIdentity(
  bridge: { name: string; pid: number; startedAt: string; controlPort: number },
  targetPid: number,
  runId: string,
): void {
  assert.equal(isOurProcess(bridge), true, `Bridge leader PID ${bridge.pid} identity mismatch`)
  const targetPgid = processGroups([targetPid]).get(targetPid)
  assert.equal(targetPgid, bridge.pid, `Control listener PID ${targetPid} PGID ${String(targetPgid)} !== ${bridge.pid}`)
  const cmdCheck = runCommandResult('ps', ['-p', String(targetPid), '-o', 'command='], {
    env: ChildEnv.with(),
    timeoutMs: 30_000,
  })
  assert.equal(cmdCheck.error, null, `ps failed for listener PID ${targetPid}`)
  assert.equal(cmdCheck.status, 0, `ps exited ${String(cmdCheck.status)} for listener PID ${targetPid}`)
  assert.equal(
    cmdCheck.stdout.includes('ledger-bridge-daemon') && cmdCheck.stdout.includes(runId),
    true,
    `Control listener PID ${targetPid} argv did not match ledger-bridge-daemon + ${runId}: ${cmdCheck.stdout.trim()}`,
  )
}

export async function runKilledBridgeExercise(ctx: LedgerExerciseContext): Promise<void> {
  const { runId, log } = ctx
  const opts = helperOptsFor(ctx)
  const state = readJsonOrThrow(readRunState(runPaths(runId)))
  const bridge = state?.emulators?.[0]?.bridge
  assert.ok(bridge !== undefined)
  const preKillStatus = await waitForDeviceState({
    runId,
    label: 'pre-kill idle manual status',
    predicate: (statusText) => /screen=idle\b/.test(statusText) && /\bmanual\b/.test(statusText),
    helperOpts: opts,
  })
  assert.match(preKillStatus, /screen=idle\b/, preKillStatus)
  assert.match(preKillStatus, /\bmanual\b/, preKillStatus)
  const psCheck = runCommandResult('ps', ['-p', String(bridge.pid), '-o', 'lstart=,command='], {
    env: ChildEnv.with({ TZ: 'UTC', LC_ALL: 'C' }),
    timeoutMs: 30_000,
  })
  assert.equal(psCheck.error === null && psCheck.status === 0, true)
  assert.equal(psCheck.stdout.includes(bridge.startedAt) && psCheck.stdout.includes('ledger-bridge-daemon'), true)
  const listenersByPort = listeningPidsByPort()
  const holders = listenersByPort.get(bridge.controlPort) ?? []
  assert.equal(holders.length, 1, `Expected 1 listener on control port ${bridge.controlPort}`)
  const targetPid = holders[0]
  assert.ok(targetPid !== undefined)
  verifyBridgeListenerIdentity(bridge, targetPid, runId)
  log(`Verified control listener PID ${targetPid} (PGID ${bridge.pid}) for run ${runId}`)
  const bridgeLog = join(runPaths(runId).logsDir, 'ledger-bridge.log')
  const receivedBefore = countPressReceived(bridgeLog)
  let pressDone = false
  const pressPromise = runHelperAsync(['emulator', 'press', '--device', 'ledger', '--run', runId], opts).finally(() => {
    pressDone = true
  })
  await waitForPressReceived(bridgeLog, receivedBefore, () => pressDone)
  verifyBridgeListenerIdentity(bridge, targetPid, runId)
  process.kill(targetPid, 'SIGKILL')
  const pressOut = await pressPromise
  const pressCombined = `${pressOut.stdout}${pressOut.stderr}`
  assert.equal(pressOut.code, 3, pressCombined)
  assert.match(pressCombined, /Ledger approve uncertain:\s*control API reply lost/, pressCombined)
  assert.match(pressCombined, /cannot tell whether an input was sent/, pressCombined)
  const stRes = await runHelperAsync(['emulator', 'status', '--device', 'ledger', '--run', runId], opts)
  const stCombined = `${stRes.stdout}${stRes.stderr}`
  assert.equal(stRes.code === 0 || stRes.code === 1, true, stCombined)
  assert.match(stCombined, /not answering|not held by the bridge|not running/, stCombined)
  const docRes = await runHelperAsync(['doctor', '--run', runId], opts)
  const docCombined = `${docRes.stdout}${docRes.stderr}`
  assert.equal(docRes.code, 1, docCombined)
  assert.match(docCombined, /FAIL\s+emulators/, docCombined)
}

export async function runDuplicateLaunchExercise(ctx: LedgerExerciseContext): Promise<void> {
  const { runId } = ctx
  const opts = helperOptsFor(ctx)
  const paths = runPaths(runId)
  const before = readFileSync(paths.stateFile, 'utf8')
  await runHelperChecked(['launch', '--emulator', 'ledger', '--run', runId], opts)
  const after = readFileSync(paths.stateFile, 'utf8')
  assert.equal(after, before)
  await runHelperChecked(['emulator', 'status', '--device', 'ledger', '--run', runId], opts)
}

export async function runStaleProcessExercise(ctx: LedgerExerciseContext): Promise<void> {
  const { runId, log } = ctx
  const opts = helperOptsFor(ctx)
  const paths = runPaths(runId)
  ctx.onTrackRunState?.()
  const existing = readProcessesFile(paths)
  assert.equal(existing.status, 'ok')
  const sleeper = spawnDetached('sleep', ['100'], { env: ChildEnv.with(), stdio: 'ignore' })
  ctx.onSpawn?.(sleeper)
  const sleeperRecorded = captureSpawnedGroup(sleeper, `${runId}-stale-sleeper`)
  assert.ok(sleeper.pid !== undefined && sleeperRecorded !== null)
  try {
    const updated = [
      ...existing.value,
      { name: 'stale-fixture', pid: sleeper.pid, startedAt: 'Thu Jan  1 00:00:00 1970' },
    ]
    writeFileSync(paths.processesFile, `${JSON.stringify(updated, null, 2)}\n`)
    await runHelperChecked(['cleanup', '--run', runId], opts)
    assert.equal(sleeper.exitCode, null)
    assert.equal(sleeper.signalCode, null)
    assert.equal(isOurProcess(sleeperRecorded), true)
    log(`Unrelated fixture PID ${sleeper.pid} survived cleanup`)
  } finally {
    await stopRecordedGroups([sleeperRecorded], stopProcess, { confirmMs: 1_500 }).catch(() => {})
  }
}

export async function runUnconfirmedStopExercise(ctx: LedgerExerciseContext): Promise<void> {
  const { runId, log } = ctx
  const opts = helperOptsFor(ctx)
  const paths = runPaths(runId)
  const saved = readFileSync(paths.containersFile)
  try {
    writeFileSync(paths.containersFile, '{')
    const res = await runHelperAsync(['cleanup', '--run', runId], opts)
    assert.equal(res.code, 1)
    assert.equal(existsSync(paths.containersFile), true)
    assert.equal(existsSync(paths.runDir), true)
    log('Unconfirmed cleanup preserved tracking file and scratch dir')
  } finally {
    writeFileSync(paths.containersFile, saved)
  }
}

export async function runInterruptLaunchExercise(
  runId: string,
  log: (line: string) => void,
  onSpawn?: (child: ChildProcess) => void,
): Promise<void> {
  const paths = runPaths(runId)
  log(`$ helpers/verify launch --emulator ledger --run ${runId}`)
  const child = spawnDetached(HELPER_BIN, ['launch', '--emulator', 'ledger', '--run', runId], {
    cwd: REPO_ROOT,
    env: verifyCliHelperEnv(),
  })
  onSpawn?.(child)
  const childRecorded = captureSpawnedGroup(child, `${runId}-interrupt-launch`)
  let output = ''
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    output += chunk
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    output += chunk
  })
  const exited = waitChildClose(child, childRecorded, 30_000)
  let observedProcesses = false
  for (let i = 0; i < 600; i += 1) {
    if (existsSync(paths.processesFile)) {
      observedProcesses = true
      break
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      break
    }
    await wait(50)
  }
  assert.equal(observedProcesses, true, `launch exited before creating processes.json: ${output}`)
  const sentInterrupt = signalVerifiedGroup(child, childRecorded, 'SIGINT')
  assert.equal(sentInterrupt, true, `Failed to deliver SIGINT to launch: ${output}`)
  const outcome = await exited
  log(
    `Interrupted launch exit=${String(outcome.code)} signal=${String(outcome.signal)} timedOut=${String(outcome.timedOut)}`,
  )
  const evidenceDir = resolve(EVIDENCE_ROOT, runId)
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(
    join(evidenceDir, 'interrupt-launch.log'),
    `exit=${String(outcome.code)} signal=${String(outcome.signal)} timedOut=${String(outcome.timedOut)}\n${output}`,
  )
  assert.equal(outcome.timedOut, false)
  assert.equal(outcome.code === 1 || outcome.code === 130 || outcome.signal === 'SIGINT', true, output)
  assert.match(output, /Launch was interrupted/, output)
}

const LedgerClaimRowSchema = z.object({
  id: z.string(),
  status: z.string(),
  is_satisfied: z.number(),
  address: z.string().nullable(),
  message_id: z.string(),
  message_text: z.string(),
  signature: z.string().nullable(),
  signed_at: z.string().nullable(),
})

const SECONDARY_NATIVE_SEGWIT_ADDRESS = 'bc1qannfxke2tfd4l7vhepehpvt05y83v3qsf6nfkk'

export async function runPackagedSignLedgerRecipe(ctx: LedgerExerciseContext): Promise<void> {
  const { runId, log } = ctx
  const helperOpts = helperOptsFor(ctx)
  const paths = runPaths(runId)
  const stateResult = readRunState(paths)
  if (stateResult.status !== 'ok' || !stateResult.value.electron || stateResult.value.cdpPort === undefined) {
    throw new Error(`Run ${runId} is not a running packaged Electron run`)
  }
  const { cdpPort } = stateResult.value

  const beginOut = await runHelperChecked(['evidence', 'begin', 'packaged-sign-ledger', '--run', runId], helperOpts)
  const attemptFolderMatch = /verify-output\/\S+/.exec(beginOut)
  const attemptDir =
    attemptFolderMatch !== null
      ? join(EVIDENCE_ROOT, attemptFolderMatch[0].replace(/^verify-output\//, ''))
      : join(EVIDENCE_ROOT, runId, 'packaged-sign-ledger', 'attempt-1')
  mkdirSync(attemptDir, { recursive: true })

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 30_000 })
  ctx.onBrowser?.(browser)
  let shotIndex = 0
  const snap = async (page: Page, label: string): Promise<string> => {
    shotIndex += 1
    const file = join(attemptDir, `${String(shotIndex).padStart(2, '0')}-${label}.png`)
    await page.screenshot({ path: file })
    return file
  }

  const queryLedgerClaim = (claimId: string, file: string): z.infer<typeof LedgerClaimRowSchema> => {
    const sql = `SELECT a.id, a.status, c.is_satisfied, s.address, s.id AS message_id, s.message_text, s.signature, s.signed_at FROM accounts a JOIN keystores k ON k.account_id = a.id JOIN challenges c ON c.account_id = a.id JOIN signed_messages s ON s.challenge_id = c.id AND s.keystore_id = k.id WHERE a.id = '${claimId}' AND k.wallet = 'ledger'`
    const rows = runQuerySql(runId, sql)
    writeFileSync(join(attemptDir, file), `${JSON.stringify(rows, null, 2)}\n`)
    const parsed = parseUnknown(LedgerClaimRowSchema, rows[0])
    if (parsed.isErr()) {
      throw new Error(`Expected Ledger claim row in ${file}: ${parsed.unwrapErr().message}`)
    }
    return parsed.unwrap()
  }

  try {
    const context = browser.contexts()[0]
    if (context === undefined) {
      throw new Error(`Packaged Electron CDP on port ${cdpPort} has no browser context`)
    }
    const page = context.pages()[0]
    if (page === undefined) {
      throw new Error(`Packaged Electron CDP on port ${cdpPort} has no page`)
    }

    const unlockPinIfVisible = async (): Promise<void> => {
      if (
        await page
          .getByText('Set up your PIN', { exact: true })
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        await page.reload({ waitUntil: 'networkidle', timeout: 30_000 })
      }
      const pinInput = page.locator('input[aria-label="PIN, 6 digits"]')
      const enterPin = page.getByText('Enter your PIN', { exact: true })
      const showedPin = await enterPin.isVisible().catch(() => false)
      if (!showedPin) {
        await Promise.race([enterPin.waitFor({ state: 'visible', timeout: 3_000 }).catch(() => undefined), wait(500)])
      }
      if (await enterPin.isVisible().catch(() => false)) {
        await fillPinInput(pinInput, VERIFY_PIN)
        await enterPin.waitFor({ state: 'hidden', timeout: 30_000 })
      }
    }

    const shimActive = await page.evaluate((): boolean => {
      const hasDesktop = Object.getOwnPropertyDescriptor(window, 'desktop') !== undefined
      const hasShim = Symbol.for('bcc-verify.webhid-shim') in navigator
      return hasDesktop && hasShim
    })
    assert.equal(shimActive, true, 'Expected first packaged Electron window to have desktop preload and WebHID shim')
    await unlockPinIfVisible()

    const addAccountLink = page.getByRole('link', { name: 'Add Account', exact: true }).first()
    if (!(await addAccountLink.isVisible().catch(() => false))) {
      await page.getByRole('link', { name: 'Accounts', exact: true }).first().click({ timeout: 30_000 })
    }
    await addAccountLink.click({ timeout: 30_000 })
    await page.getByText('Ledger', { exact: true }).first().click({ timeout: 30_000 })
    await page.getByText('Connect your Ledger', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 })
    await page.getByRole('button', { name: 'Connect Ledger', exact: true }).first().click({ timeout: 30_000 })
    await page.getByText('is connected', { exact: false }).first().waitFor({ state: 'visible', timeout: 30_000 })
    await page.getByRole('button', { name: 'Continue', exact: true }).first().click({ timeout: 30_000 })
    await page.getByText('Scan complete!', { exact: false }).first().waitFor({ state: 'visible', timeout: 60_000 })
    await snap(page, 'packaged-ledger-scan')

    const card = page
      .locator('div')
      .filter({ hasText: '0.20000000 BTC' })
      .filter({ has: page.getByRole('button', { name: 'Select Bitcoin 1' }) })
      .last()
    await card.getByRole('button', { name: 'Select Bitcoin 1' }).click({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Yes, Continue', exact: true }).first().click({ timeout: 30_000 })
    await page.waitForURL(/\/accounts\/[^/]+\/signing/, { timeout: 20_000 })
    const claimMatch = /\/accounts\/([^/]+)\/signing/.exec(page.url())
    assert.ok(claimMatch?.[1] !== undefined, `Expected claim ID in packaged Ledger URL ${page.url()}`)
    const claimId = claimMatch[1]

    await advanceToProveControlStep({ page: createProveControlPage(page) })
    await page.getByRole('button', { name: 'Prove Control', exact: true }).first().click({ timeout: 30_000 })
    await waitForDeviceState({
      runId,
      label: 'review prompt for reject',
      predicate: (statusText) => /screen=review\b/.test(statusText),
      helperOpts,
    })
    await runHelperChecked(['emulator', 'reject', '--device', 'ledger', '--run', runId], helperOpts)
    await page
      .getByText('The user rejected the the action on the device.', { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
    await snap(page, 'packaged-ledger-reject')

    const afterReject = queryLedgerClaim(claimId, 'packaged-ledger-after-reject.json')
    assert.equal(afterReject.status, 'pending')
    assert.equal(afterReject.is_satisfied, 0)
    assert.equal(afterReject.signature, null)

    await page.getByRole('button', { name: 'Retry', exact: true }).first().click({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Next', exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
    await advanceToProveControlStep({ page: createProveControlPage(page) })
    await page.getByRole('button', { name: 'Prove Control', exact: true }).first().click({ timeout: 30_000 })
    await waitForDeviceState({
      runId,
      label: 'review prompt for sign',
      predicate: (statusText) => /screen=review\b/.test(statusText),
      helperOpts,
    })
    await runHelperChecked(['emulator', 'press', '--device', 'ledger', '--run', runId], helperOpts)

    await page.waitForURL(new RegExp(`/accounts/verify/receipt/${claimId}`), { timeout: 30_000 })
    await page.getByText('Ledger Verified!', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 })
    await snap(page, 'packaged-ledger-receipt')

    const verified = queryLedgerClaim(claimId, 'packaged-ledger-verified.json')
    assert.equal(verified.status, 'verified')
    assert.equal(verified.is_satisfied, 1)
    assert.equal(verified.address, PRIMARY_NATIVE_SEGWIT_ADDRESS)
    assert.ok(verified.signature !== null && verified.signature.length > 0)
    verifyStoredSignatureOracle({
      address: PRIMARY_NATIVE_SEGWIT_ADDRESS,
      message: formatSentinelSignedMessage(verified.message_id, verified.message_text),
      signature: verified.signature,
      otherKeyAddress: SECONDARY_NATIVE_SEGWIT_ADDRESS,
    })

    await page.reload({ waitUntil: 'networkidle', timeout: 30_000 })
    await unlockPinIfVisible()
    await page.getByText('Ledger Verified!', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 })

    const traceLines = [
      '# packaged-sign-ledger',
      '',
      `- Run: \`${runId}\``,
      `- Route: preferred no-product-change SOCKS5 proxy -> Ledger bridge page proxy + WebHID shim`,
      `- Claim: \`${claimId}\` (Flex, \`0.20000000 BTC\`, on-device reject kept pending, re-sign + BIP-322 oracle + reload verified)`,
      '',
    ]
    writeFileSync(join(attemptDir, 'trace.md'), traceLines.join('\n'))

    await runHelperChecked(['doctor', '--run', runId, '--save', attemptDir], helperOpts)
    await runHelperChecked(
      ['evidence', 'record', 'packaged-sign-ledger', '--status', 'verified', '--run', runId],
      helperOpts,
    )
    log(`Packaged Ledger reject + sign complete: claim=${claimId}`)
    ctx.onRecipeCompleted?.()
  } finally {
    await browser.close().catch(() => {})
    ctx.onBrowserClosed?.(browser)
  }
}
