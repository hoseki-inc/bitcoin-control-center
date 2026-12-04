import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { type Browser, type Page, chromium } from 'playwright-core'
import { z } from 'zod'
import { VERIFY_PIN } from '../client'
import { TREZOR_WS_ROUTE } from '../emulators/connect-ws-shim'
import { TREZOR_PROXY_NONCE_ROUTE, type TrezorBridgeControl, trezorBridgeControl } from '../emulators/trezor-bridge'
import type { ChildProcess } from '../process'
import {
  BridgeRecordSchema,
  EVIDENCE_ROOT,
  readJsonFile,
  readRunState,
  runPaths,
  trezorBridgeRecordFile,
  wait,
} from '../run'
import {
  CHROME_EXECUTABLE,
  type HelperCallOptions,
  fillPinInput,
  queryRunDatabase,
  runHelperAsync,
  runHelperChecked,
} from './context'
import { type JourneyBudget, advanceToProveControlStep } from './recipes-ledger'
import { formatSentinelSignedMessage, verifyStoredSignatureOracle } from './signature-oracle'

const REFUSED_POPUP_URL = 'chrome-error://chromewebdata/'

export interface TrezorExerciseContext {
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

const TrezorMarkerSchema = z.object({
  version: z.literal(1),
  wsRoute: z.string(),
  rewritten: z.number(),
  blockedPopups: z.number(),
})

const TrezorDetailsSchema = z.object({
  label: z.string(),
  model: z.string(),
  internal_model: z.string(),
})

function helperOptsFor(ctx: Pick<TrezorExerciseContext, 'log' | 'onSpawn'>): HelperCallOptions {
  return { log: ctx.log, onSpawn: ctx.onSpawn, logOutput: true }
}

function isTrezorIoHost(urlString: string): boolean {
  try {
    const host = new URL(urlString).hostname.toLowerCase()
    return host === 'trezor.io' || host.endsWith('.trezor.io')
  } catch {
    return false
  }
}

const SECONDARY_NATIVE_SEGWIT_ADDRESS = 'bc1qannfxke2tfd4l7vhepehpvt05y83v3qsf6nfkk'
const PRIMARY_NATIVE_SEGWIT_ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'

const PRIMARY_NESTED_SEGWIT_ADDRESS = '37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf'
const SECONDARY_NESTED_SEGWIT_ADDRESS = '3L6TyTisPBmrDAj6RoKmDzNnj4eQi54gD2'
const PRIMARY_LEGACY_ADDRESS = '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA'
const SECONDARY_LEGACY_ADDRESS = '1JAd7XCBzGudGpJQSDSfpmJhiygtLQWaGL'

/**
 * The models add-trezor connects and signs with after Safe 5, each on its own funded account because the app
 * refuses a second account with the same descriptor. The photo and name come from `features.model` and the
 * stored model from `internal_model` (trezor-utils.ts), so Safe 7, which neither maps, shows the Trezor 1 photo
 * and stores no model.
 */
const ADD_TREZOR_MODELS = [
  {
    model: 'safe3',
    seed: 'primary',
    account: 'normal',
    balance: '0.20000000',
    imageAlt: 'Trezor Safe 3',
    imageFile: 'trezor-safe-3.png',
    displayName: 'Trezor Safe 3 (Verify Trezor)',
    storedModel: 'Safe 3',
    derivationPath: 'm/84h/0h/0h',
    address: PRIMARY_NATIVE_SEGWIT_ADDRESS,
    otherKeyAddress: SECONDARY_NATIVE_SEGWIT_ADDRESS,
  },
  {
    model: 'modelt',
    seed: 'primary',
    account: 'segwit',
    balance: '0.15000000',
    imageAlt: 'Trezor Model T',
    imageFile: 'trezor-model-t.png',
    displayName: 'Trezor T (Verify Trezor)',
    storedModel: 'T',
    derivationPath: 'm/49h/0h/0h',
    address: PRIMARY_NESTED_SEGWIT_ADDRESS,
    otherKeyAddress: SECONDARY_NESTED_SEGWIT_ADDRESS,
  },
  {
    model: 'safe3-t2b1',
    seed: 'primary',
    account: 'legacy',
    balance: '0.05000000',
    imageAlt: 'Trezor Safe 3',
    imageFile: 'trezor-safe-3.png',
    displayName: 'Trezor Safe 3 (Verify Trezor)',
    storedModel: 'Safe 3 (Bitcoin-only)',
    derivationPath: 'm/44h/0h/0h',
    address: PRIMARY_LEGACY_ADDRESS,
    otherKeyAddress: SECONDARY_LEGACY_ADDRESS,
  },
  {
    model: 'safe7',
    seed: 'secondary',
    account: 'segwit',
    balance: '0.07000000',
    imageAlt: 'Trezor 1',
    imageFile: 'trezor-one.png',
    displayName: 'Trezor Safe 7 (Verify Trezor)',
    storedModel: null,
    derivationPath: 'm/49h/0h/0h',
    address: SECONDARY_NESTED_SEGWIT_ADDRESS,
    otherKeyAddress: PRIMARY_NESTED_SEGWIT_ADDRESS,
  },
  {
    model: 'one',
    seed: 'secondary',
    account: 'legacy',
    balance: '0.03000000',
    imageAlt: 'Trezor 1',
    imageFile: 'trezor-one.png',
    displayName: 'Trezor 1 (Verify Trezor)',
    storedModel: 'One',
    derivationPath: 'm/44h/0h/0h',
    address: SECONDARY_LEGACY_ADDRESS,
    otherKeyAddress: PRIMARY_LEGACY_ADDRESS,
  },
] as const

async function assertTrezorMarker(page: Page, driveUrl: string): Promise<z.infer<typeof TrezorMarkerSchema>> {
  const markerJson = await page.evaluate((): string => {
    const desc = Object.getOwnPropertyDescriptor(window, '__bccVerifyTrezor')
    return JSON.stringify(desc === undefined ? null : desc.value)
  })
  const marker = parseUnknown(TrezorMarkerSchema, JSON.parse(markerJson))
  if (marker.isErr()) {
    throw new Error(`Expected window.__bccVerifyTrezor marker on drive URL ${driveUrl}: ${marker.unwrapErr().message}`)
  }
  const value = marker.unwrap()
  assert.equal(value.wsRoute, TREZOR_WS_ROUTE)
  return value
}

async function waitForAwaitingPick(control: TrezorBridgeControl, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = await control.status()
    if (status.awaitingPick) {
      return
    }
    await wait(100)
  }
  const last = await control.status()
  throw new Error(
    `Timed out waiting for Trezor bridge awaitingPick=true (inFlight=${String(last.inFlight)} mode=${last.mode})`,
  )
}

async function waitForTrezorPrompt(runId: string, opts: HelperCallOptions, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    last = await runHelperChecked(['emulator', 'status', '--device', 'trezor', '--run', runId], opts)
    if (last.includes('screen=review') || last.includes('screen=confirm')) {
      return last
    }
    await wait(150)
  }
  throw new Error(`Timed out waiting for Trezor on-device prompt; last status: ${last.trim()}`)
}

function readTrezorControl(runId: string): TrezorBridgeControl {
  const paths = runPaths(runId)
  const bridgeRecord = readJsonFile(BridgeRecordSchema, trezorBridgeRecordFile(paths))
  assert.equal(bridgeRecord.status, 'ok', `Missing Trezor bridge record for ${runId}`)
  return trezorBridgeControl(bridgeRecord.value, 15_000)
}

const TrezorClaimRowSchema = z.object({
  id: z.string(),
  status: z.string(),
  wallet: z.string(),
  model: z.string().nullable(),
  derivation_path: z.string().nullable(),
  challenge_id: z.string(),
  message_id: z.string(),
  is_satisfied: z.number(),
  address: z.string(),
  message_text: z.string(),
  signature: z.string().nullable(),
  signed_at: z.string().nullable(),
})

type TrezorClaimRow = z.infer<typeof TrezorClaimRowSchema>

function queryTrezorClaim(runId: string, claimId: string, attemptDir: string, file: string): TrezorClaimRow {
  const paths = runPaths(runId)
  const state = readRunState(paths)
  assert.equal(state.status, 'ok', `Missing run state for ${runId}`)
  const sql = `SELECT a.id, a.status, k.wallet, k.model, k.derivation_path, c.id AS challenge_id, s.id AS message_id, c.is_satisfied, s.address, s.message_text, s.signature, s.signed_at FROM accounts a JOIN keystores k ON k.account_id = a.id JOIN challenges c ON c.account_id = a.id JOIN signed_messages s ON s.challenge_id = c.id AND s.keystore_id = k.id WHERE a.id = '${claimId}' AND k.wallet = 'trezor'`
  const rows = queryRunDatabase(paths, state.value, sql)
  writeFileSync(join(attemptDir, file), `${JSON.stringify(rows, null, 2)}\n`)
  const first = rows[0]
  assert.ok(first !== undefined, `Expected Trezor claim row in ${file}`)
  const parsed = parseUnknown(TrezorClaimRowSchema, first)
  if (parsed.isErr()) {
    throw new Error(`Unexpected Trezor claim row in ${file}: ${parsed.unwrapErr().message}`)
  }
  return parsed.unwrap()
}

function parseOpenUrl(output: string): string {
  const match = /(?:open:|Open Control Center at)\s+(http:\/\/127\.0\.0\.1:\d+)/i.exec(output)
  assert.ok(match?.[1] !== undefined, `Expected drive URL in emulator start output:\n${output}`)
  return match[1]
}

async function advanceSigningToProveControl(page: Page): Promise<void> {
  const proveButton = page.getByRole('button', { name: 'Prove Control', exact: true }).first()
  const nextButton = page.getByRole('button', { name: 'Next', exact: true }).first()
  await advanceToProveControlStep({
    page: {
      isProveControlVisible: async () => proveButton.isVisible(),
      isNextVisible: async () => nextButton.isVisible(),
      clickNext: async (timeoutMs) => {
        await nextButton.click({ timeout: timeoutMs })
      },
    },
  })
}

export async function runHardwareTestPageTrezorRecipe(ctx: TrezorExerciseContext): Promise<void> {
  const { runId, driveUrl, log } = ctx
  assert.ok(driveUrl.startsWith('http://127.0.0.1:'), `Expected loopback Trezor drive URL, got ${driveUrl}`)

  const paths = runPaths(runId)
  const bridgeRecord = readJsonFile(BridgeRecordSchema, trezorBridgeRecordFile(paths))
  assert.equal(bridgeRecord.status, 'ok', `Missing Trezor bridge record for ${runId}`)
  const control = trezorBridgeControl(bridgeRecord.value, 15_000)

  const statusBefore = await control.status()
  const callsBefore = statusBefore.calls.length
  log(`Trezor bridge before click: model=${statusBefore.model} mode=${statusBefore.mode} calls=${callsBefore}`)

  const beginOut = await runHelperChecked(
    ['evidence', 'begin', 'hardware-test-page-trezor', '--run', runId],
    helperOptsFor(ctx),
  )
  const attemptFolderMatch = /verify-output\/\S+/.exec(beginOut)
  const attemptDir =
    attemptFolderMatch !== null
      ? join(EVIDENCE_ROOT, attemptFolderMatch[0].replace(/^verify-output\//, ''))
      : join(EVIDENCE_ROOT, runId, 'hardware-test-page-trezor', 'attempt-1')
  mkdirSync(attemptDir, { recursive: true })

  const ownBrowser =
    ctx.sharedBrowser === undefined
      ? await chromium.launch({
          executablePath: CHROME_EXECUTABLE,
          headless: true,
          args: [
            '--disable-background-networking',
            '--no-first-run',
            '--host-resolver-rules=MAP trezor.io ~NOTFOUND, MAP *.trezor.io ~NOTFOUND',
          ],
        })
      : null
  if (ownBrowser !== null) {
    ctx.onBrowser?.(ownBrowser)
  }
  const browser = ctx.sharedBrowser ?? ownBrowser
  assert.ok(browser !== null)

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const trezorIoRequests: string[] = []
  context.on('request', (req) => {
    if (isTrezorIoHost(req.url())) {
      trezorIoRequests.push(req.url())
    }
  })
  try {
    const page = await context.newPage()

    await page.goto(`${driveUrl}/test/hardware-wallets`, { waitUntil: 'networkidle', timeout: 30_000 })

    const markerJson = await page.evaluate((): string => {
      const desc = Object.getOwnPropertyDescriptor(window, '__bccVerifyTrezor')
      return JSON.stringify(desc === undefined ? null : desc.value)
    })
    const marker = parseUnknown(TrezorMarkerSchema, JSON.parse(markerJson))
    if (marker.isErr()) {
      throw new Error(
        `Expected window.__bccVerifyTrezor marker on drive URL ${driveUrl}: ${marker.unwrapErr().message}`,
      )
    }
    const markerValue = marker.unwrap()
    assert.equal(markerValue.wsRoute, TREZOR_WS_ROUTE)

    await page.getByText('Hardware Wallet Test Page').waitFor({ state: 'visible', timeout: 15_000 })
    const trezorBtn = page.getByRole('button', { name: 'Show Trezor Device Details', exact: true })
    await trezorBtn.waitFor({ state: 'visible', timeout: 15_000 })
    const outputBox = page.locator('textarea')
    await outputBox.waitFor({ state: 'visible', timeout: 15_000 })
    await page
      .getByRole('button', { name: 'Show Ledger Device Details', exact: true })
      .waitFor({ state: 'visible', timeout: 15_000 })
    assert.equal(await outputBox.inputValue(), '')

    const callsBeforeClick = (await control.status()).calls.length
    await trezorBtn.click()
    await page.waitForFunction(
      () => {
        const el = document.querySelector('textarea')
        return el !== null && el.value.includes('Verify Trezor') && el.value.includes('T3T1')
      },
      undefined,
      { timeout: 30_000 },
    )

    const rawJson = await outputBox.inputValue()
    const parsedDetails = parseUnknown(TrezorDetailsSchema, JSON.parse(rawJson))
    if (parsedDetails.isErr()) {
      throw new Error(`Unexpected Trezor details JSON: ${rawJson}`)
    }
    const details = parsedDetails.unwrap()
    assert.equal(details.label, 'Verify Trezor')
    assert.equal(details.internal_model, 'T3T1')
    assert.equal(details.model, 'Safe 5')

    const statusAfter = await control.status()
    const newCalls = statusAfter.calls.slice(callsBeforeClick)
    assert.ok(
      newCalls.some((entry) => entry.method === 'getFeatures' && entry.success === true),
      `Expected bridge call log to contain successful getFeatures, got ${JSON.stringify(newCalls)}`,
    )
    log(`Trezor bridge after click: calls=${statusAfter.calls.length} (+${newCalls.length})`)

    assert.deepEqual(trezorIoRequests, [], `Unexpected network requests to trezor.io: ${trezorIoRequests.join(', ')}`)

    const emuStatus = await runHelperChecked(
      ['emulator', 'status', '--device', 'trezor', '--run', runId],
      helperOptsFor(ctx),
    )
    assert.ok(emuStatus.includes('screen=idle'), `Expected Trezor screen=idle, got: ${emuStatus.trim()}`)

    const screenshotPath = join(attemptDir, 'trezor-details.png')
    await page.screenshot({ path: screenshotPath, fullPage: true })

    await runHelperChecked(
      ['emulator', 'fault', '--device', 'trezor', '--mode', 'suite-cancel', '--run', runId],
      helperOptsFor(ctx),
    )
    const docFail = await runHelperAsync(['doctor', '--run', runId], helperOptsFor(ctx))
    assert.notEqual(docFail.code, 0, 'Expected doctor to fail while Trezor fault suite-cancel is active')
    await trezorBtn.click()
    await page.waitForFunction(
      () => {
        const el = document.querySelector('textarea')
        return el?.value.includes('Unable to read Trezor device details. Please try again.') === true
      },
      undefined,
      { timeout: 20_000 },
    )
    await page.screenshot({ path: join(attemptDir, 'trezor-error.png'), fullPage: true })

    await runHelperChecked(
      ['emulator', 'fault', '--device', 'trezor', '--mode', 'ok', '--run', runId],
      helperOptsFor(ctx),
    )
    await runHelperChecked(['doctor', '--run', runId], helperOptsFor(ctx))
    await trezorBtn.click()
    await page.waitForFunction(
      () => {
        const el = document.querySelector('textarea')
        return el !== null && el.value.includes('Verify Trezor') && el.value.includes('T3T1')
      },
      undefined,
      { timeout: 30_000 },
    )

    const traceLines = [
      '# hardware-test-page-trezor',
      '',
      `- Run: \`${runId}\``,
      `- Drive URL: \`${driveUrl}/test/hardware-wallets\``,
      `- Shim marker: \`wsRoute=${markerValue.wsRoute}\``,
      `- Output JSON: \`${JSON.stringify(details)}\``,
      `- Bridge calls: ${callsBefore} -> ${statusAfter.calls.length} (\`getFeatures\` success)`,
      `- Requests to \`*.trezor.io\`: 0`,
      `- Emulator status: \`screen=idle\``,
      `- Screenshot: \`trezor-details.png\``,
      '',
    ]
    writeFileSync(join(attemptDir, 'trace.md'), traceLines.join('\n'))

    await runHelperChecked(['doctor', '--run', runId, '--save', attemptDir], helperOptsFor(ctx))

    await runHelperChecked(
      ['evidence', 'record', 'hardware-test-page-trezor', '--status', 'verified', '--run', runId],
      helperOptsFor(ctx),
    )
    ctx.onRecipeCompleted?.()
  } finally {
    await context.close().catch(() => {})
    if (ownBrowser !== null) {
      await ownBrowser.close().catch(() => {})
      ctx.onBrowserClosed?.(ownBrowser)
    }
  }
}

export async function runAddTrezorRecipe(ctx: TrezorExerciseContext): Promise<void> {
  const { runId, driveUrl, log } = ctx
  assert.ok(driveUrl.startsWith('http://127.0.0.1:'), `Expected loopback Trezor drive URL, got ${driveUrl}`)
  const helperOpts = helperOptsFor(ctx)

  const safe5Control = readTrezorControl(runId)
  const safe5CallsBefore = (await safe5Control.status()).calls.length

  const beginOut = await runHelperChecked(['evidence', 'begin', 'add-trezor', '--run', runId], helperOpts)
  const attemptFolderMatch = /verify-output\/\S+/.exec(beginOut)
  const attemptDir =
    attemptFolderMatch !== null
      ? join(EVIDENCE_ROOT, attemptFolderMatch[0].replace(/^verify-output\//, ''))
      : join(EVIDENCE_ROOT, runId, 'add-trezor', 'attempt-1')
  mkdirSync(attemptDir, { recursive: true })

  const ownBrowser =
    ctx.sharedBrowser === undefined
      ? await chromium.launch({
          executablePath: CHROME_EXECUTABLE,
          headless: true,
          args: [
            '--disable-background-networking',
            '--no-first-run',
            '--host-resolver-rules=MAP trezor.io ~NOTFOUND, MAP *.trezor.io ~NOTFOUND',
          ],
        })
      : null
  if (ownBrowser !== null) {
    ctx.onBrowser?.(ownBrowser)
  }
  const browser = ctx.sharedBrowser ?? ownBrowser
  assert.ok(browser !== null)

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const trezorIoRequests: string[] = []
  context.on('request', (req) => {
    if (isTrezorIoHost(req.url())) {
      trezorIoRequests.push(req.url())
    }
  })

  try {
    const page = await context.newPage()
    const snap = async (name: string): Promise<void> => {
      await page.screenshot({ path: join(attemptDir, `${name}.png`), fullPage: true })
    }

    await page.goto(`${driveUrl}/accounts`, { waitUntil: 'networkidle', timeout: 30_000 })
    const safe5Marker = await assertTrezorMarker(page, driveUrl)

    await page.getByRole('link', { name: 'Add Account' }).first().click()
    await page
      .getByRole('link', { name: /Trezor/i })
      .first()
      .click()
    await page
      .getByText('Verifying Ownership With Your Trezor', { exact: true })
      .waitFor({ state: 'visible', timeout: 15_000 })
    await page.getByRole('button', { name: 'Back', exact: true }).waitFor({ state: 'visible', timeout: 15_000 })

    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await page.getByText('Choose Your Trezor Account', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })

    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await waitForAwaitingPick(safe5Control)
    await runHelperChecked(
      ['emulator', 'pick', '--device', 'trezor', '--account', 'normal', '--run', runId],
      helperOpts,
    )
    await waitForTrezorPrompt(runId, helperOpts)
    await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)

    await page.getByText('Account Connected', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
    await page.getByText('0.12000000 BTC').waitFor({ state: 'visible', timeout: 15_000 })
    const safe5Img = page.locator('img[alt="Trezor Safe 5"]').first()
    await safe5Img.waitFor({ state: 'visible', timeout: 10_000 })
    const safe5ImgSrc = await safe5Img.getAttribute('src')
    assert.ok(
      safe5ImgSrc?.includes('trezor-safe-5.png') === true,
      `Expected Safe 5 image src, got ${String(safe5ImgSrc)}`,
    )
    await page.getByRole('button', { name: 'Expand wallet details', exact: true }).click()
    const safe5NameInput = page.locator('input').first()
    await safe5NameInput.waitFor({ state: 'visible', timeout: 10_000 })
    assert.equal(await safe5NameInput.isEditable(), true)
    assert.equal(await safe5NameInput.inputValue(), 'Trezor Safe 5 (Verify Trezor)')
    await snap('safe5-connected')

    await page.getByRole('button', { name: 'Yes, Continue', exact: true }).click()
    await page.waitForURL(/\/accounts\/[^/]+\/signing/, { timeout: 20_000 })
    const safe5ClaimMatch = /\/accounts\/([^/]+)\/signing/.exec(page.url())
    assert.ok(safe5ClaimMatch?.[1] !== undefined, `Expected Safe 5 claim ID in URL ${page.url()}`)
    const safe5ClaimId = safe5ClaimMatch[1]
    const retryToSigning = async (): Promise<void> => {
      await page.getByRole('button', { name: 'Retry', exact: true }).click()
      await page.waitForLoadState('load')
      await page.waitForURL(new RegExp(`/accounts/${safe5ClaimId}/signing$`), { timeout: 20_000 })
    }

    await advanceSigningToProveControl(page)
    await page
      .getByText('Proving Control With Your Trezor', { exact: true })
      .waitFor({ state: 'visible', timeout: 15_000 })
    await page.getByText(SECONDARY_NATIVE_SEGWIT_ADDRESS).waitFor({ state: 'visible', timeout: 10_000 })
    await page.getByText("m/84'/0'/0'/0/0").waitFor({ state: 'visible', timeout: 10_000 })

    const storedConnect = queryTrezorClaim(runId, safe5ClaimId, attemptDir, 'stored-safe5-connect.json')
    assert.equal(storedConnect.status, 'pending')
    assert.equal(storedConnect.model, 'Safe 5')
    assert.equal(storedConnect.derivation_path, 'm/84h/0h/0h')
    assert.equal(storedConnect.is_satisfied, 0)
    assert.equal(storedConnect.signature, null)
    assert.equal(storedConnect.signed_at, null)

    await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
    await waitForTrezorPrompt(runId, helperOpts)
    await runHelperChecked(
      [
        'emulator',
        'screenshot',
        '--device',
        'trezor',
        '--recipe',
        'add-trezor',
        '--step',
        'safe5-before-reject',
        '--run',
        runId,
      ],
      helperOpts,
    )
    await runHelperChecked(['emulator', 'reject', '--device', 'trezor', '--run', runId], helperOpts)
    await page.getByText('The user cancelled the action on the device.').waitFor({ state: 'visible', timeout: 20_000 })
    await snap('safe5-user-reject')

    const storedRejected = queryTrezorClaim(runId, safe5ClaimId, attemptDir, 'stored-safe5-rejected.json')
    assert.equal(storedRejected.id, storedConnect.id)
    assert.equal(storedRejected.challenge_id, storedConnect.challenge_id)
    assert.equal(storedRejected.message_id, storedConnect.message_id)
    assert.equal(storedRejected.status, 'pending')
    assert.equal(storedRejected.is_satisfied, 0)
    assert.equal(storedRejected.signature, null)
    assert.equal(storedRejected.signed_at, null)

    await retryToSigning()
    await assertTrezorMarker(page, driveUrl)
    await advanceSigningToProveControl(page)

    await runHelperChecked(
      ['emulator', 'fault', '--device', 'trezor', '--mode', 'suite-cancel', '--run', runId],
      helperOpts,
    )
    const docFaultCancel = await runHelperAsync(['doctor', '--run', runId], helperOpts)
    assert.notEqual(docFaultCancel.code, 0, 'Expected doctor to fail while suite-cancel fault is active')
    await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
    await page.getByText('The user cancelled the action.').waitFor({ state: 'visible', timeout: 20_000 })
    await snap('safe5-suite-cancel')
    assert.equal(queryTrezorClaim(runId, safe5ClaimId, attemptDir, 'stored-safe5-suite-cancel.json').status, 'pending')
    await runHelperChecked(['emulator', 'fault', '--device', 'trezor', '--mode', 'ok', '--run', runId], helperOpts)
    await runHelperChecked(['doctor', '--run', runId], helperOpts)

    await retryToSigning()
    await advanceSigningToProveControl(page)
    await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
    await waitForTrezorPrompt(runId, helperOpts)
    await runHelperChecked(['emulator', 'disconnect', '--device', 'trezor', '--run', runId], helperOpts)
    await page
      .getByText('Trezor error: Device disconnected', { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
    await snap('safe5-disconnect')
    assert.equal(queryTrezorClaim(runId, safe5ClaimId, attemptDir, 'stored-safe5-disconnect.json').status, 'pending')
    const docDetached = await runHelperAsync(['doctor', '--run', runId], helperOpts)
    assert.notEqual(docDetached.code, 0, 'Expected doctor to fail while Trezor is disconnected')
    await runHelperChecked(['emulator', 'fault', '--device', 'trezor', '--mode', 'ok', '--run', runId], helperOpts)
    await runHelperChecked(['doctor', '--run', runId], helperOpts)

    await retryToSigning()
    await advanceSigningToProveControl(page)
    await runHelperChecked(['emulator', 'fault', '--device', 'trezor', '--mode', 'bad-sig', '--run', runId], helperOpts)
    const docBadSig = await runHelperAsync(['doctor', '--run', runId], helperOpts)
    assert.notEqual(docBadSig.code, 0, 'Expected doctor to fail while bad-sig fault is active')
    await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
    await waitForTrezorPrompt(runId, helperOpts)
    await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)
    await page
      .getByText('Unknown error: Invalid signature', { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
    await snap('safe5-bad-sig')
    const storedBadSig = queryTrezorClaim(runId, safe5ClaimId, attemptDir, 'stored-safe5-bad-sig.json')
    assert.equal(storedBadSig.status, 'pending')
    assert.equal(storedBadSig.is_satisfied, 0)
    await runHelperChecked(['emulator', 'fault', '--device', 'trezor', '--mode', 'ok', '--run', runId], helperOpts)
    await runHelperChecked(['doctor', '--run', runId], helperOpts)

    await retryToSigning()
    await assertTrezorMarker(page, driveUrl)
    await advanceSigningToProveControl(page)
    const callsBeforeResign = (await safe5Control.status()).calls.length
    await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
    await waitForTrezorPrompt(runId, helperOpts)
    await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)

    await page.waitForURL(new RegExp(`/accounts/verify/receipt/${safe5ClaimId}`), { timeout: 30_000 })
    const resignCalls = (await safe5Control.status()).calls.slice(callsBeforeResign)
    assert.equal(
      resignCalls.some((c) => c.method === 'signMessage' && c.success === true),
      true,
      `Expected successful signMessage in bridge call log after Retry, got ${JSON.stringify(resignCalls)}`,
    )
    await page.getByText('Trezor Verified!', { exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
    await page.getByText('0.12000000').waitFor({ state: 'visible', timeout: 10_000 })
    await snap('safe5-verified')

    const storedSafe5 = queryTrezorClaim(runId, safe5ClaimId, attemptDir, 'stored-safe5-verified.json')
    assert.equal(storedSafe5.id, storedConnect.id)
    assert.equal(storedSafe5.challenge_id, storedConnect.challenge_id)
    assert.equal(storedSafe5.message_id, storedConnect.message_id)
    assert.equal(storedSafe5.status, 'verified')
    assert.equal(storedSafe5.model, 'Safe 5')
    assert.equal(storedSafe5.address, SECONDARY_NATIVE_SEGWIT_ADDRESS)
    assert.equal(storedSafe5.is_satisfied, 1)
    assert.ok(storedSafe5.signed_at !== null && storedSafe5.signed_at.length > 0)
    assert.ok(storedSafe5.signature !== null && storedSafe5.signature.length > 0)
    verifyStoredSignatureOracle({
      address: SECONDARY_NATIVE_SEGWIT_ADDRESS,
      message: formatSentinelSignedMessage(storedSafe5.message_id, storedSafe5.message_text),
      signature: storedSafe5.signature,
      otherKeyAddress: PRIMARY_NATIVE_SEGWIT_ADDRESS,
    })

    await page.reload({ waitUntil: 'networkidle', timeout: 30_000 })
    await page.getByText('Trezor Verified!', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    await page.getByText('0.12000000').waitFor({ state: 'visible', timeout: 10_000 })

    const safe5CallsAfter = (await safe5Control.status()).calls.slice(safe5CallsBefore)
    assert.equal(
      safe5CallsAfter.some((c) => c.method === 'getFeatures' && c.success === true),
      true,
    )
    assert.equal(
      safe5CallsAfter.some((c) => c.method === 'selectAccount' && c.success === true),
      true,
    )
    assert.equal(
      safe5CallsAfter.some((c) => c.method === 'signMessage' && c.success === false),
      true,
    )
    assert.equal(
      safe5CallsAfter.some((c) => c.method === 'signMessage' && c.success === true),
      true,
    )
    log(`Safe 5 add-trezor complete: claim=${safe5ClaimId} calls=+${safe5CallsAfter.length}`)

    const added: string[] = []
    for (const spec of ADD_TREZOR_MODELS) {
      await runHelperChecked(['emulator', 'stop', '--device', 'trezor', '--run', runId], helperOpts)
      const startOut = await runHelperChecked(
        [
          'emulator',
          'start',
          '--device',
          'trezor',
          '--model',
          spec.model,
          '--seed',
          spec.seed,
          '--bridge',
          '--run',
          runId,
        ],
        helperOpts,
      )
      const modelDriveUrl = parseOpenUrl(startOut)
      const control = readTrezorControl(runId)

      await page.goto(`${modelDriveUrl}/accounts/verify/trezor`, { waitUntil: 'networkidle', timeout: 30_000 })
      const marker = await assertTrezorMarker(page, modelDriveUrl)
      await page
        .getByText('Verifying Ownership With Your Trezor', { exact: true })
        .waitFor({ state: 'visible', timeout: 15_000 })

      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await page.getByText('Choose Your Trezor Account', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })

      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await waitForAwaitingPick(control)
      await runHelperChecked(
        ['emulator', 'pick', '--device', 'trezor', '--account', spec.account, '--run', runId],
        helperOpts,
      )
      await waitForTrezorPrompt(runId, helperOpts)
      await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)

      await page.getByText('Account Connected', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
      await page.getByText(`${spec.balance} BTC`).waitFor({ state: 'visible', timeout: 15_000 })
      const img = page.locator(`img[alt="${spec.imageAlt}"]`).first()
      await img.waitFor({ state: 'visible', timeout: 10_000 })
      const imgSrc = await img.getAttribute('src')
      assert.ok(
        imgSrc?.includes(spec.imageFile) === true,
        `Expected ${spec.model} image ${spec.imageFile}, got ${String(imgSrc)}`,
      )
      await page.getByRole('button', { name: 'Expand wallet details', exact: true }).click()
      const nameInput = page.locator('input').first()
      await nameInput.waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(await nameInput.inputValue(), spec.displayName)
      await snap(`${spec.model}-connected`)

      await page.getByRole('button', { name: 'Yes, Continue', exact: true }).click()
      await page.waitForURL(/\/accounts\/[^/]+\/signing/, { timeout: 20_000 })
      const claimMatch = /\/accounts\/([^/]+)\/signing/.exec(page.url())
      assert.ok(claimMatch?.[1] !== undefined, `Expected ${spec.model} claim ID in URL ${page.url()}`)
      const claimId = claimMatch[1]
      assert.notEqual(claimId, safe5ClaimId)

      await advanceSigningToProveControl(page)
      await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
      await waitForTrezorPrompt(runId, helperOpts)
      await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)

      await page.waitForURL(new RegExp(`/accounts/verify/receipt/${claimId}`), { timeout: 30_000 })
      await page.getByText('Trezor Verified!', { exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
      await page.getByText(spec.balance).waitFor({ state: 'visible', timeout: 10_000 })
      await snap(`${spec.model}-verified`)

      const stored = queryTrezorClaim(runId, claimId, attemptDir, `stored-${spec.model}-verified.json`)
      assert.equal(stored.status, 'verified')
      assert.equal(stored.model, spec.storedModel)
      assert.equal(stored.derivation_path, spec.derivationPath)
      assert.equal(stored.address, spec.address)
      assert.equal(stored.is_satisfied, 1)
      assert.ok(stored.signed_at !== null && stored.signed_at.length > 0)
      assert.ok(stored.signature !== null && stored.signature.length > 0)
      verifyStoredSignatureOracle({
        address: spec.address,
        message: formatSentinelSignedMessage(stored.message_id, stored.message_text),
        signature: stored.signature,
        otherKeyAddress: spec.otherKeyAddress,
      })

      await page.reload({ waitUntil: 'networkidle', timeout: 30_000 })
      await page.getByText('Trezor Verified!', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      await page.getByText(spec.balance).waitFor({ state: 'visible', timeout: 10_000 })

      const calls = (await control.status()).calls
      for (const method of ['getFeatures', 'selectAccount', 'signMessage']) {
        assert.equal(
          calls.some((c) => c.method === method && c.success === true),
          true,
          `${spec.model}: no successful ${method}`,
        )
      }
      log(`${spec.model} add-trezor complete: claim=${claimId}`)
      added.push(
        `- ${spec.model} drive URL: \`${modelDriveUrl}\` (marker \`wsRoute=${marker.wsRoute}\`), claim \`${claimId}\` (stored model \`${String(stored.model)}\`, name \`${spec.displayName}\`, image \`${imgSrc}\`, path \`${spec.derivationPath}\`, balance \`${spec.balance} BTC\`, oracle + reload verified)`,
      )
    }
    assert.deepEqual(trezorIoRequests, [], `Unexpected network requests to trezor.io: ${trezorIoRequests.join(', ')}`)

    const traceLines = [
      '# add-trezor',
      '',
      `- Run: \`${runId}\``,
      `- Safe 5 drive URL: \`${driveUrl}\` (marker \`wsRoute=${safe5Marker.wsRoute}\`)`,
      `- Safe 5 claim: \`${safe5ClaimId}\` (model \`Safe 5\`, image \`${safe5ImgSrc}\`, balance \`0.12000000 BTC\`, user-reject verified, re-sign + oracle + reload verified)`,
      ...added,
      `- Requests to \`*.trezor.io\`: 0`,
      '',
    ]
    writeFileSync(join(attemptDir, 'trace.md'), traceLines.join('\n'))

    await runHelperChecked(['doctor', '--run', runId, '--save', attemptDir], helperOpts)
    await runHelperChecked(['evidence', 'record', 'add-trezor', '--status', 'verified', '--run', runId], helperOpts)
    ctx.onRecipeCompleted?.()
  } finally {
    await context.close().catch(() => {})
    if (ownBrowser !== null) {
      await ownBrowser.close().catch(() => {})
      ctx.onBrowserClosed?.(ownBrowser)
    }
  }
}

export async function runPackagedSignTrezorRecipe(ctx: TrezorExerciseContext): Promise<void> {
  const { runId, log } = ctx
  const helperOpts = helperOptsFor(ctx)
  const paths = runPaths(runId)
  const stateResult = readRunState(paths)
  if (stateResult.status !== 'ok' || !stateResult.value.electron || stateResult.value.cdpPort === undefined) {
    throw new Error(`Run ${runId} is not a running packaged Electron run`)
  }
  const { url, cdpPort } = stateResult.value
  const bridgeRecord = readJsonFile(BridgeRecordSchema, trezorBridgeRecordFile(paths))
  if (bridgeRecord.status !== 'ok' || bridgeRecord.value.proxyNonce === undefined) {
    throw new Error(`Run ${runId} is missing its Trezor proxy bridge record`)
  }
  const expectedNonce = bridgeRecord.value.proxyNonce
  const control = trezorBridgeControl(bridgeRecord.value, 15_000)

  const beginOut = await runHelperChecked(['evidence', 'begin', 'packaged-sign-trezor', '--run', runId], helperOpts)
  const attemptFolderMatch = /verify-output\/\S+/.exec(beginOut)
  const attemptDir =
    attemptFolderMatch !== null
      ? join(EVIDENCE_ROOT, attemptFolderMatch[0].replace(/^verify-output\//, ''))
      : join(EVIDENCE_ROOT, runId, 'packaged-sign-trezor', 'attempt-1')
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

  const succeededTrezorIo: string[] = []
  const observedPopups: string[] = []
  const extraPages: Page[] = []

  try {
    const context = browser.contexts()[0]
    if (context === undefined) {
      throw new Error(`Packaged Electron CDP on port ${cdpPort} has no browser context`)
    }
    const page = context.pages()[0]
    if (page === undefined) {
      throw new Error(`Packaged Electron CDP on port ${cdpPort} has no page`)
    }

    context.on('response', (res) => {
      if (isTrezorIoHost(res.url())) {
        succeededTrezorIo.push(`${res.status()} ${res.url()}`)
      }
    })
    context.on('page', (popup) => {
      extraPages.push(popup)
      observedPopups.push(popup.url())
      popup.on('framenavigated', (frame) => {
        if (frame === popup.mainFrame()) {
          observedPopups.push(frame.url())
        }
      })
    })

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
        await enterPin.waitFor({ state: 'hidden', timeout: 15_000 })
      }
    }

    await unlockPinIfVisible()
    await page.getByRole('link', { name: 'Home', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })

    const rendererNonceRaw = await page.evaluate(async (probeRoute: string): Promise<string> => {
      const response = await fetch(`http://127.0.0.1:21335${probeRoute}`)
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      return response.text()
    }, TREZOR_PROXY_NONCE_ROUTE)
    const rendererNonce = parseUnknown(z.object({ nonce: z.string() }), JSON.parse(rendererNonceRaw))
    assert.ok(rendererNonce.isOk(), `Invalid renderer nonce payload: ${rendererNonceRaw}`)
    assert.equal(
      rendererNonce.unwrap().nonce,
      expectedNonce,
      'Electron renderer SOCKS5 probe did not reach this run bridge nonce',
    )

    const callsBefore = (await control.status()).calls.length
    await page.goto(`${url}/test/hardware-wallets`, { waitUntil: 'networkidle', timeout: 30_000 })
    await unlockPinIfVisible()
    await page.getByText('Hardware Wallet Test Page').waitFor({ state: 'visible', timeout: 15_000 })
    const trezorDetailsBtn = page.getByRole('button', { name: 'Show Trezor Device Details', exact: true })
    await trezorDetailsBtn.waitFor({ state: 'visible', timeout: 15_000 })
    const detailsBox = page.locator('textarea')
    await trezorDetailsBtn.click()
    await page.waitForFunction(
      () => {
        const el = document.querySelector('textarea')
        return el !== null && el.value.includes('Verify Trezor') && el.value.includes('T3T1')
      },
      undefined,
      { timeout: 30_000 },
    )
    const rawDetails = await detailsBox.inputValue()
    const parsedDetails = parseUnknown(TrezorDetailsSchema, JSON.parse(rawDetails))
    assert.ok(parsedDetails.isOk(), `Unexpected packaged Trezor details payload: ${rawDetails}`)
    assert.equal(parsedDetails.unwrap().internal_model, 'T3T1')
    assert.equal(parsedDetails.unwrap().label, 'Verify Trezor')
    assert.equal(parsedDetails.unwrap().model, 'Safe 5')
    await snap(page, 'packaged-trezor-details')

    await page.goto(`${url}/accounts/verify/trezor`, { waitUntil: 'networkidle', timeout: 30_000 })
    await unlockPinIfVisible()
    await page
      .getByText('Verifying Ownership With Your Trezor', { exact: true })
      .waitFor({ state: 'visible', timeout: 15_000 })
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await page.getByText('Choose Your Trezor Account', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
    await page.getByRole('button', { name: 'Next', exact: true }).click()

    await waitForAwaitingPick(control)
    await runHelperChecked(
      ['emulator', 'pick', '--device', 'trezor', '--account', 'normal', '--run', runId],
      helperOpts,
    )
    await waitForTrezorPrompt(runId, helperOpts)
    await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)

    await page.getByText('Account Connected', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
    await page.getByText('0.12000000 BTC').waitFor({ state: 'visible', timeout: 15_000 })
    await snap(page, 'packaged-trezor-connected')

    await page.getByRole('button', { name: 'Yes, Continue', exact: true }).click()
    await page.waitForURL(/\/accounts\/[^/]+\/signing/, { timeout: 20_000 })
    const claimMatch = /\/accounts\/([^/]+)\/signing/.exec(page.url())
    assert.ok(claimMatch?.[1] !== undefined, `Expected claim ID in packaged URL ${page.url()}`)
    const claimId = claimMatch[1]

    await advanceSigningToProveControl(page)
    await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
    await waitForTrezorPrompt(runId, helperOpts)
    await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)

    await page.waitForURL(new RegExp(`/accounts/verify/receipt/${claimId}`), { timeout: 30_000 })
    await page.getByText('Trezor Verified!', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    await page.getByText('0.12000000').waitFor({ state: 'visible', timeout: 10_000 })
    await snap(page, 'packaged-trezor-receipt')

    const stored = queryTrezorClaim(runId, claimId, attemptDir, 'packaged-claim.json')
    assert.equal(stored.status, 'verified')
    assert.equal(stored.model, 'Safe 5')
    assert.equal(stored.address, SECONDARY_NATIVE_SEGWIT_ADDRESS)
    assert.equal(stored.is_satisfied, 1)
    assert.ok(stored.signature !== null && stored.signature.length > 0)
    verifyStoredSignatureOracle({
      address: SECONDARY_NATIVE_SEGWIT_ADDRESS,
      message: formatSentinelSignedMessage(stored.message_id, stored.message_text),
      signature: stored.signature,
      otherKeyAddress: PRIMARY_NATIVE_SEGWIT_ADDRESS,
    })

    const callsAfter = (await control.status()).calls.slice(callsBefore)
    assert.equal(
      callsAfter.some((c) => c.method === 'getFeatures' && c.success === true),
      true,
    )
    assert.equal(
      callsAfter.some((c) => c.method === 'selectAccount' && c.success === true),
      true,
    )
    assert.equal(
      callsAfter.some((c) => c.method === 'signMessage' && c.success === true),
      true,
    )

    await page.reload({ waitUntil: 'networkidle', timeout: 30_000 })
    await unlockPinIfVisible()
    await page.getByText('Trezor Verified!', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    assert.deepEqual(
      succeededTrezorIo,
      [],
      `Unexpected trezor.io responses before fallback: ${succeededTrezorIo.join(', ')}`,
    )

    await page.goto(`${url}/test/hardware-wallets`, { waitUntil: 'networkidle', timeout: 30_000 })
    await unlockPinIfVisible()
    await page.getByText('Hardware Wallet Test Page').waitFor({ state: 'visible', timeout: 15_000 })

    const callsBeforeFallback = (await control.status()).calls.length
    const startDecoy21335 = async (): Promise<{ connections: () => number; close: () => Promise<void> } | null> =>
      new Promise((resolveDecoy) => {
        let count = 0
        const candidate = createNetServer((socket) => {
          count += 1
          socket.destroy()
        })
        candidate.once('error', () => {
          resolveDecoy(null)
        })
        candidate.listen(21335, '127.0.0.1', () => {
          resolveDecoy({
            connections: () => count,
            close: async () =>
              new Promise<void>((resolveClose) => {
                candidate.close(() => {
                  resolveClose()
                })
              }),
          })
        })
      })
    const decoy = await startDecoy21335()
    let openFallbackPopupsBeforeTeardown = 0
    try {
      await control.disableProxy()
      await page.getByRole('button', { name: 'Show Trezor Device Details', exact: true }).click()

      const expectedFallbackError = 'Unable to read Trezor device details. Please try again.'
      const fallbackDeadline = Date.now() + 35_000
      let sawFallbackError = false
      while (Date.now() < fallbackDeadline) {
        const textareaValue = await page
          .locator('textarea')
          .inputValue()
          .catch(() => '')
        if (textareaValue.includes(expectedFallbackError)) {
          sawFallbackError = true
          break
        }
        await wait(250)
      }
      assert.equal(sawFallbackError, true, `Expected test-page error "${expectedFallbackError}" after disabling proxy`)
      assert.equal(
        (await control.status()).calls.length,
        callsBeforeFallback,
        'No new call may reach the fake Suite after disabling the 21335 proxy path',
      )
      if (decoy !== null) {
        assert.equal(
          decoy.connections(),
          0,
          `Expected 0 direct retries to 127.0.0.1:21335 decoy, got ${decoy.connections()}`,
        )
      }
      for (const popupUrl of observedPopups) {
        assert.equal(
          popupUrl === '' ||
            popupUrl === 'about:blank' ||
            popupUrl === REFUSED_POPUP_URL ||
            popupUrl.startsWith('https://suite.trezor.io/web/connect-popup/'),
          true,
          `Unexpected fallback popup URL: ${popupUrl}`,
        )
      }
      for (const popup of extraPages) {
        const settleDeadline = Date.now() + 10_000
        while (!popup.isClosed() && popup.url() !== REFUSED_POPUP_URL && Date.now() < settleDeadline) {
          await wait(250)
        }
        if (!popup.isClosed()) {
          openFallbackPopupsBeforeTeardown += 1
          assert.equal(popup.url(), REFUSED_POPUP_URL, `Expected open fallback popup to be refused, got ${popup.url()}`)
        }
      }
      assert.deepEqual(
        succeededTrezorIo,
        [],
        `Forced-fallback popup must not reach trezor.io: ${succeededTrezorIo.join(', ')}`,
      )
      await snap(page, 'packaged-trezor-forced-fallback')
    } finally {
      for (const popup of extraPages) {
        if (!popup.isClosed()) {
          await popup.close().catch(() => undefined)
        }
      }
      await control.enableProxy().catch(() => undefined)
      if (decoy !== null) {
        await decoy.close()
      }
    }

    const traceLines = [
      '# packaged-sign-trezor',
      '',
      `- Run: \`${runId}\``,
      `- Renderer SOCKS5 nonce probe: matched \`${expectedNonce}\``,
      `- Test-page details: \`T3T1\` / \`Verify Trezor\``,
      `- Signed claim: \`${claimId}\` (model \`Safe 5\`, balance \`0.12000000 BTC\`, BIP-322 oracle + negatives + reload verified)`,
      `- Forced fallback after disabling proxy: exact error shown, decoy connections=${decoy !== null ? String(decoy.connections()) : 'n/a'}, bridge calls unchanged (${callsBeforeFallback}), observed popups=${observedPopups.length} (${observedPopups.map((u) => `\`${u === '' ? '(empty)' : u}\``).join(', ')}; refused; ${openFallbackPopupsBeforeTeardown} still open before driver teardown), succeeded trezor.io responses=0`,
      '',
    ]
    writeFileSync(join(attemptDir, 'trace.md'), traceLines.join('\n'))

    await runHelperChecked(['doctor', '--run', runId, '--save', attemptDir], helperOpts)
    await runHelperChecked(
      ['evidence', 'record', 'packaged-sign-trezor', '--status', 'verified', '--run', runId],
      helperOpts,
    )
    log(`Packaged Trezor sign + forced-fallback complete: claim=${claimId}`)
    ctx.onRecipeCompleted?.()
  } finally {
    await browser.close().catch(() => {})
    ctx.onBrowserClosed?.(browser)
  }
}

const EMULATOR_MULTISIG_2OF3_DESCRIPTOR =
  'wsh(sortedmulti(2,[73c5da0a/48h/0h/0h/2h]xpub6DkFAXWQ2dHxq2vatrt9qyA3bXYU4ToWQwCHbf5XB2mSTexcHZCeKS1VZYcPoBd5X8yVcbXFHJR9R8UCVpt82VX1VhR28mCyxUFL4r6KFrf/<0;1>/*,[3f635a63/48h/0h/0h/2h]xpub6FHZCoNb3tg3o1GAJQxSwgFNF8mLRtTk2GgkF7n5rwzoxBhUEdFWa8cyZRHqytAzKZWsKz8627cQEMCCfR5GDSv6yXegqirpgDUX41Pxybr/<0;1>/*,[5c9e228d/48h/0h/0h/2h]xpub6EgGHjcvovyN3nK921zAGPfuB41cJXkYRdt3tLGmiMyvbgHpss4X1eRZwShbEBb1znz2e2bCkCED87QZpin3sSYKbmCzQ9Sc7LaV98ngdeX/<0;1>/*))#7c9zyw95'

const PRIMARY_MULTISIG_P2PKH_ADDRESS = '19UR2SuvBxrYgTodozcD7hhxwekkskMQGc'
const SECONDARY_MULTISIG_P2PKH_ADDRESS = '125TC4YqueRPQjrN9qtrJgNNdo38PQr4AZ'

const MultisigSignedRowSchema = z.object({
  claim_id: z.string(),
  status: z.string(),
  is_satisfied: z.number(),
  keystore_id: z.string(),
  wallet: z.string().nullable(),
  address: z.string().nullable(),
  message_id: z.string(),
  message_text: z.string(),
  signature: z.string().nullable(),
  signed_at: z.string().nullable(),
})

export async function runMultisigVerifyTrezorRecipe(ctx: TrezorExerciseContext): Promise<void> {
  const { runId, driveUrl, log } = ctx
  const helperOpts = helperOptsFor(ctx)
  const paths = runPaths(runId)
  const beginOut = await runHelperChecked(['evidence', 'begin', 'multisig-verify-trezor', '--run', runId], helperOpts)
  const attemptFolderMatch = /verify-output\/\S+/.exec(beginOut)
  const attemptDir =
    attemptFolderMatch !== null
      ? join(EVIDENCE_ROOT, attemptFolderMatch[0].replace(/^verify-output\//, ''))
      : join(EVIDENCE_ROOT, runId, 'multisig-verify-trezor', 'attempt-1')
  mkdirSync(attemptDir, { recursive: true })

  const ownBrowser =
    ctx.sharedBrowser === undefined
      ? await chromium.launch({
          executablePath: CHROME_EXECUTABLE,
          headless: true,
          args: [
            '--disable-background-networking',
            '--no-first-run',
            '--host-resolver-rules=MAP trezor.io ~NOTFOUND, MAP *.trezor.io ~NOTFOUND',
          ],
        })
      : null
  if (ownBrowser !== null) {
    ctx.onBrowser?.(ownBrowser)
  }
  const browser = ctx.sharedBrowser ?? ownBrowser
  assert.ok(browser !== null)

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const trezorIoRequests: string[] = []
  context.on('request', (req) => {
    if (isTrezorIoHost(req.url())) {
      trezorIoRequests.push(req.url())
    }
  })

  const queryMultisigSigned = (claimId: string, file: string): Array<z.infer<typeof MultisigSignedRowSchema>> => {
    const state = readRunState(paths)
    assert.equal(state.status, 'ok', `Missing run state for ${runId}`)
    const sql = `SELECT a.id AS claim_id, a.status, c.is_satisfied, k.id AS keystore_id, k.wallet, s.address, s.id AS message_id, s.message_text, s.signature, s.signed_at FROM accounts a JOIN keystores k ON k.account_id = a.id JOIN challenges c ON c.account_id = a.id JOIN signed_messages s ON s.challenge_id = c.id AND s.keystore_id = k.id WHERE a.id = '${claimId}' ORDER BY s.signed_at ASC`
    const rows = queryRunDatabase(paths, state.value, sql)
    writeFileSync(join(attemptDir, file), `${JSON.stringify(rows, null, 2)}\n`)
    return rows.map((row) => {
      const parsed = parseUnknown(MultisigSignedRowSchema, row)
      if (parsed.isErr()) {
        throw new Error(`Invalid multisig signed row in ${file}: ${parsed.unwrapErr().message}`)
      }
      return parsed.unwrap()
    })
  }

  const queryMultisigSnapshot = (claimId: string, file: string): string => {
    const state = readRunState(paths)
    assert.equal(state.status, 'ok', `Missing run state for ${runId}`)
    const keystores = queryRunDatabase(
      paths,
      state.value,
      `SELECT * FROM keystores WHERE account_id = '${claimId}' ORDER BY id ASC`,
    )
    const messages = queryRunDatabase(
      paths,
      state.value,
      `SELECT s.id, s.challenge_id, s.keystore_id, s.address, s.message_text, s.signature, s.signed_at FROM challenges c LEFT JOIN signed_messages s ON s.challenge_id = c.id WHERE c.account_id = '${claimId}' ORDER BY c.id ASC, s.id ASC`,
    )
    const serialized = `${JSON.stringify({ keystores, messages }, null, 2)}\n`
    writeFileSync(join(attemptDir, file), serialized)
    return serialized
  }

  let shotIndex = 0
  const page = await context.newPage()
  const snap = async (label: string): Promise<string> => {
    shotIndex += 1
    const file = join(attemptDir, `${String(shotIndex).padStart(2, '0')}-${label}.png`)
    await page.screenshot({ path: file })
    return file
  }

  try {
    await page.goto(`${driveUrl}/multisig/create`, { waitUntil: 'networkidle', timeout: 30_000 })
    await assertTrezorMarker(page, driveUrl)
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await page
      .getByText(/Paste Your Multisig Descriptor/i)
      .first()
      .click()
    await page.getByRole('textbox').first().fill(EMULATOR_MULTISIG_2OF3_DESCRIPTOR)
    await page.getByRole('button', { name: 'Verify Descriptor', exact: true }).click()
    await page.getByText(/detected a 2 of 3 Multisig Wallet/i).waitFor({ state: 'visible', timeout: 20_000 })
    await page.getByPlaceholder('Multisig claim name').fill('Verify Multisig Trezor')
    await page.getByRole('button', { name: 'Next', exact: true }).click()

    await page.waitForURL(/\/multisig\/(?!create$)[^/]+$/, { timeout: 20_000 })
    const claimMatch = /\/multisig\/([^/]+)$/.exec(page.url())
    assert.ok(
      claimMatch?.[1] !== undefined && claimMatch[1] !== 'create',
      `Expected multisig claim ID in URL ${page.url()}`,
    )
    const claimId = claimMatch[1]
    await snap('multisig-hub')

    await page.getByText('Trezor', { exact: true }).first().click()
    await page.waitForURL(/\/multisig\/[^/]+\/connect\/trezor/, { timeout: 20_000 })
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await page.getByRole('button', { name: 'Check Now', exact: true }).click()
    await page.getByText('Wallet Identified', { exact: false }).first().waitFor({ state: 'visible', timeout: 30_000 })
    await snap('multisig-key2-identified')
    await page.getByPlaceholder('Multisig keystore name').fill('Trezor Key 2')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()

    await page.waitForURL(/\/multisig\/[^/]+\/signing\/trezor\//, { timeout: 20_000 })
    await advanceSigningToProveControl(page)
    await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
    await waitForTrezorPrompt(runId, helperOpts)
    const key2PressOut = await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)
    assert.match(key2PressOut, /review \(Frame\) -> next/)
    assert.match(key2PressOut, /confirm \(Frame\) -> yes/)
    assert.match(key2PressOut, /approved the prompt/)

    await page.waitForURL(/\/multisig\/verify\/receipt\//, { timeout: 30_000 })
    await page.getByText('First Key Verified!', { exact: true }).first().waitFor({ state: 'visible', timeout: 20_000 })
    await snap('multisig-key2-verified')

    const afterKey2 = queryMultisigSigned(claimId, 'multisig-after-key2.json')
    const key2Signed = afterKey2.filter((row) => row.signature !== null && row.signature.length > 0)
    assert.equal(key2Signed.length, 1, `Expected 1 signed keystore after Key 2, got ${key2Signed.length}`)
    const key2Row = key2Signed[0]
    assert.ok(key2Row !== undefined && key2Row.address !== null && key2Row.signature !== null)
    assert.equal(
      key2Row.address,
      SECONDARY_MULTISIG_P2PKH_ADDRESS,
      `Expected Key 2 stored P2PKH cosigner address ${SECONDARY_MULTISIG_P2PKH_ADDRESS}, got ${key2Row.address}`,
    )
    assert.equal(key2Row.status, 'pending')
    assert.equal(key2Row.is_satisfied, 0)
    verifyStoredSignatureOracle({
      address: SECONDARY_MULTISIG_P2PKH_ADDRESS,
      message: formatSentinelSignedMessage(key2Row.message_id, key2Row.message_text),
      signature: key2Row.signature,
      otherKeyAddress: PRIMARY_MULTISIG_P2PKH_ADDRESS,
    })

    const beforeEmptySnapshot = queryMultisigSnapshot(claimId, 'multisig-before-empty-snapshot.json')

    await runHelperChecked(['emulator', 'stop', '--device', 'trezor', '--run', runId], helperOpts)
    const emptyStartOut = await runHelperChecked(
      ['emulator', 'start', '--device', 'trezor', '--model', 'safe5', '--seed', 'empty', '--bridge', '--run', runId],
      helperOpts,
    )
    const emptyDriveUrl = parseOpenUrl(emptyStartOut)
    await page.goto(`${emptyDriveUrl}/multisig/${claimId}`, { waitUntil: 'networkidle', timeout: 30_000 })
    await assertTrezorMarker(page, emptyDriveUrl)
    await page.getByText('Trezor', { exact: true }).first().click()
    await page.waitForURL(/\/multisig\/[^/]+\/connect\/trezor/, { timeout: 20_000 })
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await page.getByRole('button', { name: 'Check Now', exact: true }).click()
    await page
      .getByText('No trezor account found matching any keystore xpub', { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 })
    await snap('multisig-empty-mismatch')

    const afterEmptySnapshot = queryMultisigSnapshot(claimId, 'multisig-after-empty-snapshot.json')
    assert.deepEqual(
      afterEmptySnapshot,
      beforeEmptySnapshot,
      'Empty seed mismatch must leave all keystore rows and signing records unchanged',
    )

    await runHelperChecked(['emulator', 'stop', '--device', 'trezor', '--run', runId], helperOpts)
    const primaryStartOut = await runHelperChecked(
      ['emulator', 'start', '--device', 'trezor', '--model', 'safe5', '--seed', 'primary', '--bridge', '--run', runId],
      helperOpts,
    )
    const primaryDriveUrl = parseOpenUrl(primaryStartOut)
    await page.goto(`${primaryDriveUrl}/multisig/${claimId}`, { waitUntil: 'networkidle', timeout: 30_000 })
    await assertTrezorMarker(page, primaryDriveUrl)
    await page.getByText('Trezor', { exact: true }).first().click()
    await page.waitForURL(/\/multisig\/[^/]+\/connect\/trezor/, { timeout: 20_000 })
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await page.getByRole('button', { name: 'Check Now', exact: true }).click()
    await page.getByText('Wallet Identified', { exact: false }).first().waitFor({ state: 'visible', timeout: 30_000 })
    await page.getByPlaceholder('Multisig keystore name').fill('Trezor Key 1')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()

    await page.waitForURL(/\/multisig\/[^/]+\/signing\/trezor\//, { timeout: 20_000 })
    await advanceSigningToProveControl(page)
    await page.getByRole('button', { name: 'Prove Control', exact: true }).click()
    await waitForTrezorPrompt(runId, helperOpts)
    await runHelperChecked(['emulator', 'press', '--device', 'trezor', '--run', runId], helperOpts)

    await page.waitForURL(new RegExp(`/accounts/verify/receipt/${claimId}$`), { timeout: 30_000 })
    await page.getByText('Multisig Verified!', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 })
    await snap('multisig-final-verified')

    await page.reload({ waitUntil: 'networkidle', timeout: 30_000 })
    await page.getByText('Multisig Verified!', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 })

    const afterKey1 = queryMultisigSigned(claimId, 'multisig-after-key1.json')
    const allSigned = afterKey1.filter((row) => row.signature !== null && row.signature.length > 0)
    assert.equal(allSigned.length, 2, `Expected 2 signed keystores after Key 1, got ${allSigned.length}`)
    const signedByAddress = new Map(allSigned.map((row) => [row.address, row]))
    const primaryRow = signedByAddress.get(PRIMARY_MULTISIG_P2PKH_ADDRESS)
    const secondaryRow = signedByAddress.get(SECONDARY_MULTISIG_P2PKH_ADDRESS)
    assert.ok(
      primaryRow !== undefined && primaryRow.signature !== null,
      `Expected primary P2PKH cosigner ${PRIMARY_MULTISIG_P2PKH_ADDRESS} in signed rows`,
    )
    assert.ok(
      secondaryRow !== undefined && secondaryRow.signature !== null,
      `Expected secondary P2PKH cosigner ${SECONDARY_MULTISIG_P2PKH_ADDRESS} in signed rows`,
    )
    assert.notEqual(
      primaryRow.keystore_id,
      secondaryRow.keystore_id,
      'Primary and secondary must bind distinct keystores',
    )
    for (const [row, expectedAddress, otherAddress] of [
      [primaryRow, PRIMARY_MULTISIG_P2PKH_ADDRESS, SECONDARY_MULTISIG_P2PKH_ADDRESS],
      [secondaryRow, SECONDARY_MULTISIG_P2PKH_ADDRESS, PRIMARY_MULTISIG_P2PKH_ADDRESS],
    ] as const) {
      assert.equal(row.status, 'verified')
      assert.equal(row.is_satisfied, 1)
      assert.equal(row.address, expectedAddress)
      assert.ok(row.signature !== null)
      verifyStoredSignatureOracle({
        address: expectedAddress,
        message: formatSentinelSignedMessage(row.message_id, row.message_text),
        signature: row.signature,
        otherKeyAddress: otherAddress,
      })
    }

    assert.deepEqual(trezorIoRequests, [], `Unexpected trezor.io requests: ${trezorIoRequests.join(', ')}`)
    const traceLines = [
      '# multisig-verify-trezor',
      '',
      `- Run: \`${runId}\``,
      `- Claim: \`${claimId}\` (2-of-3 Native SegWit descriptor)`,
      `- Key 2 (secondary): Wallet Identified, signature oracle verified (${key2Row.address}), Key Verified! (pending)`,
      `- Empty seed: "No trezor account found matching any keystore xpub", keystores unchanged`,
      `- Key 1 (primary): Wallet Identified, signature oracle verified, Multisig Verified!`,
      `- Requests to \`*.trezor.io\`: 0`,
      '',
    ]
    writeFileSync(join(attemptDir, 'trace.md'), traceLines.join('\n'))

    await runHelperChecked(['doctor', '--run', runId, '--save', attemptDir], helperOpts)
    await runHelperChecked(
      ['evidence', 'record', 'multisig-verify-trezor', '--status', 'verified', '--run', runId],
      helperOpts,
    )
    log(`Multisig Trezor 2-of-3 verify complete: claim=${claimId}`)
    ctx.onRecipeCompleted?.()
  } finally {
    await context.close().catch(() => {})
    if (ownBrowser !== null) {
      await ownBrowser.close().catch(() => {})
      ctx.onBrowserClosed?.(ownBrowser)
    }
  }
}
