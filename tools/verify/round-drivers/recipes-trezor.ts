import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { type Browser, chromium } from 'playwright-core'
import { z } from 'zod'
import { TREZOR_WS_ROUTE } from '../emulators/connect-ws-shim'
import { trezorBridgeControl } from '../emulators/trezor-bridge'
import type { ChildProcess } from '../process'
import { BridgeRecordSchema, EVIDENCE_ROOT, readJsonFile, runPaths, trezorBridgeRecordFile } from '../run'
import { CHROME_EXECUTABLE, type HelperCallOptions, runHelperChecked } from './context'
import type { JourneyBudget } from './recipes-ledger'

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
    const newCalls = statusAfter.calls.slice(callsBefore)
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
