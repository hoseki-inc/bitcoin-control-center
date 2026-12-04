import assert from 'node:assert/strict'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { VERIFY_PIN } from '../client'
import { extractPdfText } from '../pdf-text'
import { ChildEnv, runAsync } from '../process'
import { REPO_ROOT, isMacScreenLocked } from '../run'
import { type PinFillInput, type RecipeDriverApi, type RecipeDriverFn, fillPinInput } from './context'
import { detailStatus } from './recipes-statements'

const CdpTargetSchema = z.array(z.object({ type: z.string() }))
const PUBLIC_STRIP = /^Want more privacy\? Look up your wallets on your own node\./

/** Absence checks wait for the page's requests to settle first, so a strip that draws late still counts. */
async function assertNoStrip(a: RecipeDriverApi): Promise<void> {
  await a.page.waitForLoadState('networkidle')
  assert.equal(await a.T(PUBLIC_STRIP).count(), 0)
}
const TorElectrumStatusSchema = z.object({
  result: z
    .object({
      data: z
        .object({
          json: z
            .object({
              tor: z.object({ state: z.string(), socksReady: z.boolean() }).optional(),
            })
            .optional(),
          tor: z.object({ state: z.string(), socksReady: z.boolean() }).optional(),
        })
        .optional(),
    })
    .optional(),
})

export const DESKTOP_PIN_ENTRY_TIMEOUT_MS = 30_000
export const DESKTOP_WINDOW_POLL_TIMEOUT_MS = 30_000
export const DESKTOP_WINDOW_PROBE_TIMEOUT_MS = 10_000
export const DESKTOP_WINDOW_FINAL_PROBE_TIMEOUT_MS = 15_000
export const DESKTOP_WINDOW_FINAL_CONFIRM_ALLOWANCE_MS = 2_000

export type DesktopPinInput = PinFillInput

export async function enterDesktopPin(
  input: DesktopPinInput,
  pin: string,
  timeoutMs = DESKTOP_PIN_ENTRY_TIMEOUT_MS,
): Promise<void> {
  await fillPinInput(input, pin, { timeoutMs })
}

export interface DesktopPinStep {
  waitFor: (options?: { state?: 'visible'; timeout?: number }) => Promise<void>
}

/**
 * Enters the first PIN of desktop setup. Six digits complete the step, so the app may move to "Confirm your PIN" and
 * rename the field before a readback can run. Reaching that screen is the proof the PIN landed; an entry that never
 * gets there fails and reports what the field still held.
 */
export async function enterFirstSetupPin(
  input: PinFillInput,
  pin: string,
  confirmScreen: DesktopPinStep,
  timeoutMs = DESKTOP_PIN_ENTRY_TIMEOUT_MS,
  advanceTimeoutMs = 30_000,
): Promise<void> {
  await input.waitFor({ state: 'visible', timeout: timeoutMs })
  await input.fill(pin, { timeout: timeoutMs })
  try {
    await confirmScreen.waitFor({ state: 'visible', timeout: advanceTimeoutMs })
  } catch (error) {
    const observed = await input.inputValue({ timeout: 1_000 }).then(
      (value) => `the field held ${JSON.stringify(value)}`,
      () => 'the field was gone',
    )
    throw new Error(
      `The first PIN entry never reached "Confirm your PIN" (${observed}): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function desktopIntro(a: RecipeDriverApi): Promise<void> {
  if (a.state.electron) {
    if (await a.T('Set up your PIN').first().isVisible()) {
      await a.reload()
    }
    await Promise.race([a.I('PIN, 6 digits').waitFor(), a.T('Step 1 of 6').waitFor()])
    if (await a.I('PIN, 6 digits').isVisible()) {
      await enterDesktopPin(a.I('PIN, 6 digits'), VERIFY_PIN)
    }
  } else {
    await a.nav('/')
    await a.url('/home')
  }
  for (let i = 1; i <= 5; i += 1) {
    await a.ck(`Read desktop onboarding step ${i}`, `Step ${i} of 6`)
    if (i < 5) {
      await a.c('Continue')
    }
  }
  await a.seen('Choose your Electrum server')
}

async function fillDraftConnection(a: RecipeDriverApi, name: string, port: number, host = '127.0.0.1'): Promise<void> {
  await a.c('New connection')
  await a.I('Name').fill(name)
  await a.I('Host').fill(host)
  await a.R('combobox', 'Protocol').selectOption('tcp')
  await a.R('spinbutton', 'Port').fill(String(port))
}

async function unlockElectronIfNeeded(a: RecipeDriverApi): Promise<boolean> {
  if (
    await a
      .T('Set up your PIN')
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    await a.reload()
  }
  const pinInput = a.page.locator('input[aria-label="PIN, 6 digits"]')
  const homeLink = a.page.getByRole('link', { name: 'Home', exact: true })
  await Promise.race([
    homeLink.waitFor({ state: 'visible', timeout: 30_000 }),
    pinInput.waitFor({ state: 'visible', timeout: 30_000 }),
  ])
  const enter = a.page.getByText('Enter your PIN', { exact: true })
  if (await enter.isVisible().catch(() => false)) {
    await enterDesktopPin(pinInput, VERIFY_PIN)
    await enter.waitFor({ state: 'hidden', timeout: 30_000 })
    return true
  }
  return false
}

async function countOnScreenWindows(
  pid: number,
  options: { timeoutMs?: number; onSpawn?: RecipeDriverApi['onSpawn'] } = {},
): Promise<number> {
  const script = `ObjC.import("CoreGraphics"); ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0))).filter(w => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowLayer === 0).length`
  const result = await runAsync('osascript', ['-l', 'JavaScript', '-e', script], {
    env: ChildEnv.with(),
    timeoutMs: Math.max(5_000, options.timeoutMs ?? DESKTOP_WINDOW_PROBE_TIMEOUT_MS),
    onSpawn: options.onSpawn,
  })
  const trimmed = result.stdout.trim()
  if (result.timedOut || result.code !== 0 || !/^\d+$/.test(trimmed)) {
    throw new Error(
      `Failed to query macOS on-screen windows for PID ${pid}: code=${String(result.code)} signal=${String(result.signal)} timedOut=${String(result.timedOut)} stdout=${JSON.stringify(trimmed)} stderr=${JSON.stringify(result.stderr.trim())}`,
    )
  }
  return Number(trimmed)
}

function lockHintSuffix(): string {
  return isMacScreenLocked()
    ? ' (macOS screen is locked — CGSSessionScreenIsLocked=true; unlock the GUI session to verify desktop-shell window hide/restore)'
    : ''
}

export interface PollOnScreenWindowsResult {
  count: number
  attempts: number
  elapsedMs: number
  ceilingMs: number
  counts: number[]
  probeErrors: string[]
}

export interface PollOnScreenWindowsOptions {
  timeoutMs?: number
  probeTimeoutMs?: number
  finalProbeTimeoutMs?: number
  intervalMs?: number
  finalConfirmAllowanceMs?: number
  queryCount?: (pid: number, probeTimeoutMs: number) => Promise<number>
  confirmShown?: (remainingMs: number) => Promise<void>
  now?: () => number
}

export async function pollOnScreenWindows(
  pid: number,
  predicate: (count: number) => boolean,
  sleep: (ms: number) => Promise<void>,
  options: PollOnScreenWindowsOptions = {},
): Promise<PollOnScreenWindowsResult> {
  const pollWindowMs = options.timeoutMs ?? DESKTOP_WINDOW_POLL_TIMEOUT_MS
  const probeTimeoutMs = options.probeTimeoutMs ?? DESKTOP_WINDOW_PROBE_TIMEOUT_MS
  const finalProbeTimeoutMs = options.finalProbeTimeoutMs ?? DESKTOP_WINDOW_FINAL_PROBE_TIMEOUT_MS
  const finalConfirmAllowanceMs =
    options.confirmShown === undefined
      ? 0
      : (options.finalConfirmAllowanceMs ?? DESKTOP_WINDOW_FINAL_CONFIRM_ALLOWANCE_MS)
  const ceilingMs =
    options.confirmShown === undefined
      ? pollWindowMs + probeTimeoutMs
      : pollWindowMs + finalConfirmAllowanceMs + finalProbeTimeoutMs
  const baseIntervalMs = options.intervalMs ?? 250
  const queryCount =
    options.queryCount ??
    (async (targetPid: number, probeTimeout: number) => countOnScreenWindows(targetPid, { timeoutMs: probeTimeout }))
  const now = options.now ?? (() => Date.now())

  const startedAt = now()
  const pollWindowDeadline = startedAt + pollWindowMs
  const ceilingDeadline = startedAt + ceilingMs
  const counts: number[] = []
  const probeErrors: string[] = []

  const runConfirmShown = async (phase: 'initial' | 'final', budgetMs: number): Promise<void> => {
    if (options.confirmShown === undefined) {
      return
    }
    try {
      await options.confirmShown(Math.max(1, budgetMs))
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const elapsedMs = Math.max(0, now() - startedAt)
      const errSuffix = probeErrors.length === 0 ? '' : ` probeErrors=[${probeErrors.slice(-3).join('; ')}]`
      throw new Error(
        `confirmShown (${phase}) failed after ${counts.length} check(s) in ${elapsedMs}ms (counts=[${counts.join(',')}]${errSuffix}): ${detail}`,
        { cause: error },
      )
    }
  }

  const runProbe = async (timeoutMs: number): Promise<number> => {
    try {
      return await queryCount(pid, timeoutMs)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      probeErrors.push(detail)
      return -1
    }
  }

  const canStartOrdinaryProbe = (): boolean => now() < pollWindowDeadline && now() + probeTimeoutMs <= ceilingDeadline

  if (options.confirmShown !== undefined) {
    const initialBudget = pollWindowDeadline - now()
    if (initialBudget > 0) {
      await runConfirmShown('initial', initialBudget)
    }
  }

  let count = -1
  if (canStartOrdinaryProbe()) {
    count = await runProbe(probeTimeoutMs)
    counts.push(count)
    while (!predicate(count)) {
      const delayMs = counts.length >= 10 ? Math.max(baseIntervalMs, 500) : baseIntervalMs
      if (now() + delayMs >= pollWindowDeadline || now() + delayMs + probeTimeoutMs > ceilingDeadline) {
        break
      }
      await sleep(delayMs)
      if (!canStartOrdinaryProbe()) {
        break
      }
      count = await runProbe(probeTimeoutMs)
      counts.push(count)
    }
  }
  if (!predicate(count) && options.confirmShown !== undefined) {
    const finalConfirmBudget = ceilingDeadline - finalProbeTimeoutMs - now()
    if (finalConfirmBudget > 0) {
      await runConfirmShown('final', finalConfirmBudget)
    }
    if (now() + finalProbeTimeoutMs <= ceilingDeadline) {
      count = await runProbe(finalProbeTimeoutMs)
      counts.push(count)
    }
  }
  return {
    count,
    attempts: counts.length,
    elapsedMs: Math.max(0, now() - startedAt),
    ceilingMs,
    counts,
    probeErrors,
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function countCdpPages(cdpPort: number): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
  const parsed = parseUnknown(CdpTargetSchema, await response.json())
  if (parsed.isErr()) {
    return -1
  }
  return parsed.unwrap().filter((target) => target.type === 'page').length
}

export const DESKTOP_RECIPES = {
  'onboarding-server-public': async (a) => {
    await desktopIntro(a)
    let pub = a.R('radio', /Blockstream|public/i)
    let own = a.R('radio', /My own node|own/i)
    if ((await pub.count()) === 0) {
      pub = a.page.locator('input[value="public"]')
    }
    if ((await own.count()) === 0) {
      own = a.page.locator('input[value="own"]')
    }
    const tor = a.R('checkbox', 'Connect via Tor')
    await a.checked(pub, true)
    await a.checked(own, false)
    await a.checked(tor, false)
    await a.has('Works right away, with nothing to set up.', 'Umbrel, Start9, or another Electrum server you run.')
    await a.seen('Hides your IP address from Blockstream.')
    await a.t('My own node')
    await a.ck('Choose own node', 'Only your node sees your wallets. You’ll enter its address next.')
    await a.checked(own, true)
    await a.checked(pub, false)
    await a.gone(tor)
    await a.t(/Blockstream.s public server/)
    await a.ck('Restore public choice', 'Hides your IP address from Blockstream.')
    await a.checked(pub, true)
    await a.checked(tor, false)
    await a.c('Continue')
    await a.ck('Public choice advances', 'Step 6 of 6', 'Start with one account')
    const settings = await a.q()
    assert.equal(
      settings.some((row) => row['key'] === 'electrum_host' || row['key'] === 'statement_tx_source'),
      false,
    )
    const profiles = await a.q(1, 'profiles')
    assert.deepEqual(
      profiles.map((row) => [row['nickname'], row['host'], row['port'], row['protocol'], row['tor_enabled']]),
      [['Current connection', '127.0.0.1', a.state.fakes.electrumPort, 'tcp', 0]],
    )
    await a.c('Not Now')
    await a.gone(a.R('dialog'))
    await a.ck(
      'Dismiss to empty Home',
      a.R('heading', 'Your Bitcoin, in one place'),
      '0 tracked',
      PUBLIC_STRIP,
      a.L('Connect your node'),
    )
  },

  'onboarding-server-own-node': async (a) => {
    await desktopIntro(a)
    await a.t('My own node')
    await a.c('Continue')
    const form = a.R('dialog', 'Connect your node')
    await a.ck('Open own-node form', form, a.I('Address'), a.B('Back'), a.B('Skip'), a.B('Connect'))
    const host = a.I('Address')
    const port = a.R('spinbutton', 'Port')
    const proto = a.R('combobox', 'Protocol')
    await a.att(host, 'placeholder', 'umbrel.local or 192.168.1.20')
    await a.val(port, '50002')
    await a.val(proto, 'ssl')
    await a.checked(a.R('checkbox', 'Connect via Tor'), false)
    await a.c('Connect')
    await a.ck('Connect without address', /Enter your node.s address/)
    const badInputs: ReadonlyArray<readonly [string, string, RegExp]> = [
      ['127.0.0.1', '70000', /Enter a port from 1 to 65535/],
      ['verifyexampleaddress.onion', '50001', /Onion addresses need Tor/],
      ['127.0.0.1', '1', /connect ECONNREFUSED 127\.0\.0\.1:1/],
    ]
    for (const [h, p, expected] of badInputs) {
      await host.fill(h)
      await port.fill(p)
      if (p === '1') {
        await proto.selectOption('tcp')
      }
      await a.c('Connect')
      await a.ck(`Reject node details on port ${p}`, expected)
      if (h.includes('.onion')) {
        const torDialog = a.R('dialog', 'Turn on Tor to connect')
        await a.seen(torDialog.getByText(/^Tor must be on to connect to an onion address\./))
        await a.seen(form)
        await a.c('OK')
        await a.gone(torDialog)
      }
    }
    await a.seen(
      a
        .R('alert')
        .filter({ hasText: /^Couldn’t connect to 127\.0\.0\.1:1\. Check these details and that your node is on\./ }),
    )
    await a.seen('Step 5 of 6')
    const failedSettings = await a.q(0, 'failed settings')
    assert.equal(
      failedSettings.some((row) => row['key'] === 'electrum_host'),
      false,
    )
    assert.deepEqual(
      (await a.q(1, 'failed profiles')).map((row) => row['nickname']),
      ['Current connection'],
    )
    await port.fill(String(a.state.fakes.electrumPort))
    await a.during(async () => a.c('Connect'), 'Connected to your node')
    await a.ck('Connect to run fake', 'Step 6 of 6', 'Start with one account')
    const connectedSettings = await a.q(0, 'connected settings')
    assert.equal(
      connectedSettings.some((row) => row['key'] === 'statement_tx_source' && row['value'] === 'electrum'),
      true,
    )
    const connectedProfiles = await a.q(1, 'connected profiles')
    assert.equal(
      connectedProfiles.some(
        (row) =>
          row['nickname'] === 'My node' &&
          row['host'] === '127.0.0.1' &&
          row['port'] === a.state.fakes.electrumPort &&
          row['protocol'] === 'tcp',
      ),
      true,
    )
    const active = await a.q(
      0,
      'active',
      "SELECT nickname FROM desktop_connection_profiles WHERE id = (SELECT value FROM settings WHERE key='desktop_active_connection')",
    )
    assert.equal(active[0]?.['nickname'], 'My node')
    await a.c('Not Now')
    await a.nav('/settings')
    await a.ck('Settings shows selected node', '2 of 5', a.B('My node Connected'))
    await a.checked(a.R('radio', /Configured Electrum server/), true)
    await assertNoStrip(a)
  },

  'notices-dismiss': async (a) => {
    await a.nav('/home')
    await a.ck('Read public server strip', PUBLIC_STRIP, a.L('Connect your node'), a.B('Dismiss'))
    await a.c('Dismiss')
    await a.L('Connect your node').waitFor({ state: 'hidden' })
    await a.gone(PUBLIC_STRIP)
    await a.snap('Dismiss strip')
    // Dismiss hides the strip before the setting is written.
    await a.pollEqual(
      async () => JSON.stringify(await a.q()),
      JSON.stringify([{ key: 'electrum_notice_v1', value: 'dismissed' }]),
    )
    await a.nav('/settings')
    await a.seen('Personal information')
    await assertNoStrip(a)
    assert.equal(await a.L('Connect your node').count(), 0)
    await a.snap('Reload Settings without strip')
  },

  'notices-public-server': async (a) => {
    await a.nav('/home')
    await a.ck('Read public server strip', PUBLIC_STRIP, a.B('Dismiss'), a.L('Connect your node'))
    assert.equal((await a.q(0, 'before')).length, 0)
    await a.l('Connect your node')
    await a.url('/settings#electrum-server')
    await a.ck(
      'Follow notice link',
      '1 of 5',
      a.B('Current connection Connected'),
      `Connected · 127.0.0.1:${a.state.fakes.electrumPort} (TCP)`,
    )
    await fillDraftConnection(a, 'Verify Fake', a.state.fakes.electrumPort)
    await a.val(a.R('combobox', 'Start with'), 'custom')
    await a.checked(a.page.locator('#connection-tor'), false)
    await a.snap('Enter loopback fake connection')
    await a.during(async () => a.c('Save & Connect'), 'Connection saved')
    await a.ck('Connect and hide notice', '2 of 5', a.B('Verify Fake Connected'))
    await a.gone(PUBLIC_STRIP)
    const rows = await a.q(0, 'after')
    assert.equal(
      rows.some((row) => row['value'] === '127.0.0.1'),
      true,
    )
    assert.equal(
      rows.some((row) => row['value'] === String(a.state.fakes.electrumPort)),
      true,
    )
    await a.nav('/home')
    await a.seen('3 tracked')
    await assertNoStrip(a)
    assert.equal(await a.L('Connect your node').count(), 0)
    await a.snap('Reload Home without strip')
  },

  'settings-statement-source': async (a) => {
    await a.nav('/settings')
    const electrumRadio = a.R('radio', /Configured Electrum/)
    const mempoolRadio = a.R('radio', /mempool\.space/)
    await a.seen('Statement data')
    const fastest = 'Fastest. Your IP address and transaction details are shared with mempool.space.'
    const slower = 'Slower. Your IP address and transaction details are shared with the server operator.'
    await a.checked(mempoolRadio, true)
    await a.ck('Read default source', fastest, 'Fastest · Default')
    await a.t('Configured Electrum server')
    await a.ck('Choose Electrum', slower)
    await a.checked(electrumRadio, true)
    await a.pollEqual(async () => (await a.q(0, 'electrum'))[0]?.['value'], 'electrum')
    await a.reload()
    await a.seen('Statement data')
    await a.checked(electrumRadio, true)
    await a.snap('Reload retains Electrum')
    await a.during(
      async () => a.R('radiogroup').getByText('mempool.space', { exact: true }).click(),
      'Statement source saved',
    )
    await a.ck('Return to mempool', fastest)
    await a.checked(mempoolRadio, true)
    await a.pollEqual(async () => (await a.q(0, 'mempool'))[0]?.['value'], 'mempool')
  },

  'settings-electrum': async (a) => {
    await a.nav('/settings#electrum-server')
    const details = a.R('region', 'Connection details')
    const fakeStatus = `Connected · 127.0.0.1:${a.state.fakes.electrumPort} (TCP)`
    await a.ck(
      'Inspect saved connections',
      '2 of 5',
      a.B('Current connection Direct'),
      a.B('Verify Fake Connected'),
      details.getByText('Verify Fake', { exact: true }),
      details.getByText(fakeStatus, { exact: true }),
    )
    await a.c('Test Connection')
    await a.ck('Test fake server', a.R('alert').filter({ hasText: /^Connection successful$/ }))
    await fillDraftConnection(a, 'Verify Down', 70_000, 'bad host!')
    for (const button of ['Save', 'Save & Connect', 'Test Connection']) {
      await a.disabled(a.B(button))
    }
    assert.equal(await a.R('alert').count(), 0)
    await a.snap('Validate out-of-range port')
    const port = a.R('spinbutton', 'Port')
    await port.fill('1')
    await a.during(async () => a.c('Save'), a.R('listitem').filter({ hasText: /^Invalid Electrum host$/ }))
    await a.ck('Reject invalid host', a.R('alert').filter({ hasText: /^Invalid Electrum host$/ }), '2 of 5')
    await a.I('Host').fill('127.0.0.1')
    await a.c('Test Connection')
    await a.ck('Test closed port', /connect ECONNREFUSED 127\.0\.0\.1:1/)
    await a.during(async () => a.c('Save'), 'Connection saved. Select Connect when you want to use it.')
    await a.ck('Save disconnected server', '3 of 5', /Not connected/, a.B('Connect'), a.B('Verify Fake Connected'))
    await port.fill('2')
    await a.c('Verify Fake Connected')
    await a.ck(
      'Guard unsaved edits',
      /You have unsaved changes\. Discard them to continue\?/,
      a.B('Keep editing'),
      a.B('Discard changes'),
    )
    await a.c('Discard changes')
    await a.seen(details.getByText('Verify Fake', { exact: true }))
    await a.seen(details.getByText(fakeStatus, { exact: true }))
    await a.c('Delete Verify Fake')
    const activeDialog = a.R('alertdialog', 'Delete “Verify Fake”?')
    await a.ck(
      'Protect active connection',
      activeDialog.getByText(
        'You’re connected to this server. Connect to another saved connection before deleting this one.',
        { exact: true },
      ),
    )
    await a.disabled(a.B('Delete connection'))
    await a.c('Cancel')
    await a.c(/^Verify Down/)
    await a.c('Rename Verify Down')
    await a.I('Connection name').fill('Verify Closed Port')
    await a.during(async () => a.B('Save connection name').click(), /Connection renamed/)
    await a.snap('Rename saved profile')
    await a.val(port, '1')
    for (const i of [1, 2]) {
      await fillDraftConnection(a, `Verify Extra ${i}`, i + 1)
      await a.c('Save')
      await a.ck(`Save extra profile ${i}`, `${3 + i} of 5`)
    }
    await a.disabled(a.B('New connection Limit reached. Delete one to add another.'))
    const atLimit = await a.q(0, 'at limit')
    assert.equal(atLimit.length, 5)
    assert.equal(
      atLimit.some((row) => row['nickname'] === 'Verify Closed Port' && row['port'] === 1),
      true,
    )
    await a.c('Delete Verify Extra 2')
    await a.ck(
      'Confirm profile deletion',
      a.T('This removes the saved connection. Your accounts and wallet data are kept.'),
    )
    await a.during(async () => a.c('Delete connection'), 'Connection deleted')
    await a.ck('Delete profile', '4 of 5')
    await fillDraftConnection(a, 'Verify Fake 2', a.state.fakes.electrumPort)
    await a.during(async () => a.c('Save & Connect'), 'Connection saved')
    await a.ck('Connect new profile', '5 of 5', a.B('Verify Fake 2 Connected'), a.B('Verify Fake Direct'))
    await a.q(0, 'after')
    const active = await a.q(
      0,
      'active',
      "SELECT nickname FROM desktop_connection_profiles WHERE id = (SELECT value FROM settings WHERE key='desktop_active_connection')",
    )
    assert.equal(active[0]?.['nickname'], 'Verify Fake 2')
  },

  'onboarding-server-tor': async (a) => {
    await desktopIntro(a)
    await a.t('My own node')
    await a.c('Continue')
    await a.I('Address').fill('example.onion')
    await a.ck('Read onion guard', /Onion addresses need Tor/)
    await a.disabled(a.B('Connect'), false)
    await a.c('Connect')
    const torDialog = a.R('dialog', 'Turn on Tor to connect')
    await a.seen(torDialog.getByText(/^Tor must be on to connect to an onion address\./))
    const form = a.R('dialog', 'Connect your node')
    await a.seen(form)
    assert.equal(await form.getByRole('alert').count(), 0)
    assert.equal(await a.T(/Starting Tor/).count(), 0)
    await a.c('OK')
    await a.gone(torDialog)
    await a.val(a.I('Address'), 'example.onion')
    const logFile = join(a.paths.logsDir, 'electron.log')
    assert.equal(readFileSync(logFile, 'utf8').includes('portalProve.settings.startTor'), false)
    await a.page.locator('label[for="node-tor"]').click()
    await a.ck('Start bundled Tor', /Hidden by Tor/, 'Hides your IP address. Tor can take a minute to start.')
    await a.checked(a.R('checkbox', 'Connect via Tor'), true)
    const pollTorReadiness = async (): Promise<{ state: string; socksReady: boolean } | null> => {
      let current: { state: string; socksReady: boolean } | null = null
      for (let i = 0; i < 160; i += 1) {
        const rawJson: string = await a.page.evaluate(`(async () => {
          const headers = {}
          const tab = sessionStorage.getItem('bcc:tab')
          if (tab !== null) headers['x-bcc-tab'] = tab
          const response = await fetch('/trpc/portalProve.settings.electrumStatus', { headers })
          return await response.text()
        })()`)
        const parsed = parseUnknown(TorElectrumStatusSchema, JSON.parse(rawJson))
        if (parsed.isOk()) {
          const data = parsed.unwrap().result?.data
          const tor = data?.json?.tor ?? data?.tor
          if (tor !== undefined) {
            current = { state: tor.state, socksReady: tor.socksReady }
          }
        }
        if (current?.socksReady === true && current.state === 'ready') {
          break
        }
        if (current?.state === 'failed' || current?.state === 'unavailable') {
          break
        }
        await a.sleep(500)
      }
      return current
    }
    const firstAttempt = await pollTorReadiness()
    let readiness = firstAttempt
    if (firstAttempt?.state === 'failed' && firstAttempt.socksReady) {
      const retryNote = `External Tor bootstrap failed after SOCKS ready (state=${firstAttempt.state}, socksReady=true); retrying once`
      a.trace(retryNote)
      a.recordRetry(retryNote)
      await a.page.locator('label[for="node-tor"]').click()
      await a.sleep(500)
      await a.page.locator('label[for="node-tor"]').click()
      readiness = await pollTorReadiness()
      a.trace(`Tor retry outcome: state=${String(readiness?.state)} socksReady=${String(readiness?.socksReady)}`)
      a.store('Tor attempts', {
        firstState: firstAttempt.state,
        firstSocksReady: firstAttempt.socksReady,
        retried: true,
        finalState: readiness?.state ?? 'null',
        finalSocksReady: readiness?.socksReady ?? false,
      })
    }
    assert.ok(readiness !== null)
    a.store('Tor status', readiness)
    assert.notEqual(
      readiness.state,
      'starting',
      'Unreachable: Tor network blocked. Tor was still starting when the wait ended; check this machine can reach the Tor network',
    )
    assert.equal(readiness.state, 'ready')
    assert.equal(readiness.socksReady, true)
    assert.ok(a.state.userDataDir !== undefined)
    assert.equal(existsSync(join(a.state.userDataDir, 'tor-data')), true)
    assert.equal(readFileSync(logFile, 'utf8').includes('portalProve.settings.startTor'), true)
    await a.t('Connect via Tor')
    await a.checked(a.R('checkbox', 'Connect via Tor'), false)
    await a.I('Address').fill('127.0.0.1')
    await a.R('combobox', 'Protocol').selectOption('tcp')
    await a.R('spinbutton', 'Port').fill(String(a.state.fakes.electrumPort))
    await a.during(async () => a.c('Connect'), 'Connected to your node')
    await a.ck('Connect local fake', 'Step 6 of 6')
  },

  'notices-release': async (a) => {
    const utcBefore = new Date().toISOString().slice(0, 10)
    await a.snap('initial-window')
    const asked = await unlockElectronIfNeeded(a)
    a.trace(`Unlock: asked=${String(asked)}; url ${a.page.url()}`)
    const notice = a.page.getByText('Bitcoin Control Center 99.0.0 is available.')
    await notice.waitFor({ timeout: 30_000 })
    const region = a.page.getByRole('status').filter({ hasText: '99.0.0 is available' })
    const dl = region.getByRole('link', { name: 'Download' })
    const dismiss = region.getByRole('button', { name: 'Dismiss' })
    const privacy = await a.page.getByText('Want more privacy?').isVisible()
    const dlVisible = await dl.isVisible()
    const dismissVisible = await dismiss.isVisible()
    assert.equal(dlVisible, true)
    assert.equal(dismissVisible, true)
    a.trace(
      `See the notice on ${new URL(a.page.url()).pathname}: "Bitcoin Control Center 99.0.0 is available."; link Download visible=${String(dlVisible)}; button Dismiss visible=${String(dismissVisible)}; public-server notice "Want more privacy?" also visible=${String(privacy)}`,
    )
    await a.snap('notice')
    await a.att(dl, 'href', 'https://www.bitcoincontrolcenter.com/#downloads')
    await dismiss.click()
    await notice.waitFor({ state: 'hidden', timeout: 10_000 })
    a.trace(`Clicked Dismiss: notice visible=${String(await notice.isVisible())}`)
    await a.snap('dismissed')
    await a.page.locator('a[aria-label="Settings"]').click()
    await a.page.getByRole('heading', { name: 'Settings' }).waitFor({ timeout: 30_000 })
    assert.equal(await notice.isVisible(), false)
    a.trace(`Link Settings: notice visible=${String(await notice.isVisible())}`)
    await a.page.getByRole('link', { name: 'Home' }).first().click()
    await a.url('/home')
    assert.equal(await notice.isVisible(), false)
    a.trace(`Link Home (${new URL(a.page.url()).pathname}): notice visible=${String(await notice.isVisible())}`)
    await a.snap('still-dismissed')
    await a.page.reload()
    const reloadAsked = await unlockElectronIfNeeded(a)
    a.trace(`Reload: unlock asked=${String(reloadAsked)}`)
    await notice.waitFor({ timeout: 30_000 })
    assert.equal(await notice.isVisible(), true)
    a.trace(`After reload: notice visible=${String(await notice.isVisible())}`)
    await a.snap('back-after-reload')
    const reqLog = readFileSync(a.paths.requestLog, 'utf8')
    const latestLines = reqLog.split('\n').filter((line) => line.includes('latest.json'))
    const badLines = reqLog.split('\n').filter((line) => /UNHANDLED|ERROR/.test(line))
    assert.equal(latestLines.length > 0, true)
    assert.equal(
      latestLines.some((line) => /mempool GET \/latest\.json 200 ua=tagged:\d+\.\d+\.\d+(?:_\d+)?:mac$/.test(line)),
      true,
      `Expected tagged macOS release check in fake log, got: ${JSON.stringify(latestLines)}`,
    )
    assert.equal(
      latestLines.some((line) => line.includes('query=unexpected')),
      false,
      `Release check must never send a query string: ${JSON.stringify(latestLines)}`,
    )
    assert.equal(badLines.length, 0)
    const taggedRows = await a.q(
      0,
      'release-check-date',
      "SELECT key, value FROM settings WHERE key = 'release_check_last_tagged_date'",
    )
    const utcAfter = new Date().toISOString().slice(0, 10)
    const acceptableDates = new Set([utcBefore, utcAfter, ...latestLines.map((line) => line.slice(0, 10))])
    const taggedRow = taggedRows[0]
    assert.equal(taggedRows.length, 1)
    assert.ok(taggedRow !== undefined)
    assert.equal(
      acceptableDates.has(String(taggedRow['value'])),
      true,
      `Expected release_check_last_tagged_date in ${JSON.stringify([...acceptableDates])}, got ${String(taggedRow['value'])}`,
    )
    a.store('release requests', {
      latestJsonRequests: latestLines.slice(0, 5),
      latestJsonCount: latestLines.length,
      unhandledOrErrorLines: badLines.length,
      lastTaggedDate: taggedRow['value'] ?? null,
    })
  },

  'settings-electrum-tor': async (a) => {
    await a.page.reload()
    await unlockElectronIfNeeded(a)
    await a.page.locator('a[aria-label="Settings"]').click()
    await a.page.getByRole('button', { name: 'New connection' }).click()
    const cb = a.page.locator('#connection-tor')
    const sw = a.page.locator('label.chakra-switch[data-tor]')
    await cb.waitFor({ state: 'attached' })
    assert.ok(a.state.userDataDir !== undefined)
    a.trace(
      `Open the form: /settings, New connection; switch checked=${String(await cb.isChecked())} data-tor=${String(await sw.getAttribute('data-tor'))}; tor-data exists=${String(existsSync(join(a.state.userDataDir, 'tor-data')))}`,
    )
    await a.checked(cb, false)
    await a.att(sw, 'data-tor', 'off')
    const torAlreadyStarted = existsSync(join(a.state.userDataDir, 'tor-data'))
    await a.snap('new-connection')
    await a.page.locator('label[for="connection-tor"]').click()
    await a.checked(cb, true)
    const startMs = Date.now()
    let sawStarting = false
    let readyMs: number | null = null
    let sawReadyText = false
    while (Date.now() - startMs < 150_000) {
      const torState = await sw.getAttribute('data-tor')
      const out = (await a.page.locator('output').allInnerTexts()).join(' | ')
      if (!sawStarting && /Starting Tor… \d+%/.test(out)) {
        sawStarting = true
        await a.page.locator('label[for="connection-tor"]').scrollIntoViewIfNeeded()
        await a.snap('starting-tor')
      }
      if (out.includes('Tor ready')) {
        sawReadyText = true
      }
      if (torState === 'ready' && out.includes('Tor ready')) {
        readyMs = Date.now() - startMs
        await a.page.getByText('Tor ready').scrollIntoViewIfNeeded()
        await a.snap('tor-ready')
        break
      }
      await a.sleep(100)
    }
    assert.ok(readyMs !== null, 'Tor did not reach ready state')
    if (!torAlreadyStarted) {
      assert.equal(sawStarting, true, 'Expected Starting Tor… progress text before ready')
    }
    assert.equal(sawReadyText, true)
    assert.equal(existsSync(join(a.state.userDataDir, 'tor-data')), true)
    a.trace(`Tor ready after ${readyMs} ms`)
    await a.page.locator('#connection-host').fill('example.onion')
    await a.page.locator('label[for="connection-tor"]').click()
    await a.page.getByText('This connection needs Tor').waitFor({ timeout: 10_000 })
    await a.snap('onion-needs-tor')
    await a.page.getByRole('button', { name: 'Keep Tor on' }).click()
    await a.page.getByText('This connection needs Tor').waitFor({ state: 'hidden', timeout: 10_000 })
    await a.checked(cb, true)
    await a.page.locator('#connection-host').fill('127.0.0.1')
    await a.page.locator('#connection-port').fill(String(a.state.fakes.electrumPort))
    await a.page.locator('#connection-protocol').selectOption('tcp')
    await a.page.locator('label[for="connection-tor"]').click()
    const testRequests: string[] = []
    a.page.on('request', (request) => {
      if (request.url().includes('settings.testElectrum')) {
        testRequests.push(request.url())
      }
    })
    await a.page.getByRole('button', { name: 'Test Connection' }).click()
    await a.page.getByText('Connect without Tor?').waitFor({ timeout: 10_000 })
    assert.equal(await a.page.getByText('The server will be able to see your IP address.').isVisible(), true)
    await a.snap('connect-without-tor')
    await a.page.getByRole('button', { name: 'Cancel' }).click()
    await a.page.getByText('Connect without Tor?').waitFor({ state: 'hidden', timeout: 10_000 })
    // A test that slipped through would answer after a round trip; let the page settle before looking.
    await a.page.waitForLoadState('networkidle')
    await a.sleep(1_000)
    assert.deepEqual(testRequests, [], 'Cancel must not test the connection without Tor')
    assert.equal(await a.R('alert').count(), 0)
    await a.snap('cancelled')
    const profiles = await a.q(
      0,
      'profiles',
      'SELECT id, nickname, host, port, protocol, tor_enabled FROM desktop_connection_profiles',
    )
    const active = await a.q(0, 'active', "SELECT key, value FROM settings WHERE key = 'desktop_active_connection'")
    const fakeRow = profiles.find((row) => row['host'] === '127.0.0.1' && row['port'] === a.state.fakes.electrumPort)
    assert.ok(fakeRow !== undefined)
    assert.equal(active[0]?.['value'], fakeRow['id'])
    assert.equal(
      profiles.every((row) => Number(row['tor_enabled'] ?? 0) === 0),
      true,
      `Expected no saved Tor-enabled profile, got ${JSON.stringify(profiles)}`,
    )
  },

  'statement-pdf-download': async (a) => {
    const electronLog = join(a.paths.logsDir, 'electron.log')
    const downloadsDir = a.state.downloadsDir
    assert.ok(downloadsDir !== undefined)
    const download = async (fileName: string, id: string): Promise<string> => {
      const offset = readFileSync(electronLog, 'utf8').length
      await a.page.getByRole('button', { name: 'Download', exact: true }).click()
      let foundLine: string | null = null
      for (let i = 0; i < 60 && foundLine === null; i += 1) {
        await a.sleep(500)
        foundLine =
          readFileSync(electronLog, 'utf8')
            .slice(offset)
            .split('\n')
            .find((line) => line.includes('verify-download:')) ?? null
      }
      const downloadedPath = join(downloadsDir, `statement-${id}.pdf`)
      assert.ok(
        foundLine !== null &&
          foundLine.trim().endsWith(`verify-download:completed:statement-${id}.pdf`) &&
          existsSync(downloadedPath),
        `Download failed for ${id}: ${String(foundLine)}`,
      )
      const dest = join(a.folder, fileName)
      renameSync(downloadedPath, dest)
      a.trace(`Download -> ${foundLine.trim()}; moved to ${fileName}`)
      return dest
    }
    await unlockElectronIfNeeded(a)
    await a.page.locator('a[href="/statements"]').first().click()
    const viewButtons = a.page.getByRole('button', { name: /^View statement created / })
    await viewButtons.first().waitFor({ timeout: 30_000 })
    const periods = await a.page.getByText(/^Period: /).allInnerTexts()
    const janIdx = periods.findIndex((text) => /Jan 1 - 31, 2026|Dec 31, 2025 - Jan 31, 2026/.test(text))
    assert.equal(janIdx >= 0, true)
    await a.snap('statements')
    await viewButtons.nth(janIdx).click()
    await a.url(/^\/statements\/st_/)
    await detailStatus(a, /^completed$/i)
    const id1 = new URL(a.page.url()).pathname.split('/').pop() ?? ''
    assert.notEqual(id1, '')
    assert.equal(await a.page.getByText('Verify Seed', { exact: true }).first().isVisible(), true)
    await a.disabled(a.B('Download'), false)
    await a.page.locator('iframe[src^="blob:"]').waitFor({ timeout: 30_000 })
    await a.snap('seed-preview')
    const pdf1 = await download('seed-full-period.pdf', id1)
    await a.page.locator('a[href="/statements"]').first().click()
    await a.page
      .getByRole('link', { name: 'Generate Statement' })
      .or(a.page.getByRole('button', { name: 'Generate Statement' }))
      .first()
      .click()
    await a.page.locator('#opening-date').waitFor({ timeout: 30_000 })
    await a.page.locator('#opening-date').fill('2026-02-01')
    await a.page.locator('#closing-date').fill('2026-03-31')
    await a.checked(a.R('checkbox', 'Verify Savings'), true)
    await a.snap('create-form')
    await a.page.getByRole('button', { name: 'Generate Statement' }).click()
    await a.url(/^\/statements\/st_/)
    await a.page.getByText('Period: Feb 1 - Mar 31, 2026').waitFor({ timeout: 120_000 })
    await detailStatus(a, /^completed$/i)
    const id2 = new URL(a.page.url()).pathname.split('/').pop() ?? ''
    assert.notEqual(id2, '')
    assert.notEqual(id2, id1)
    await a.att(a.B('Full Period'), 'aria-pressed', 'true')
    const previewIframe = a.page.locator('iframe[src^="blob:"]')
    await previewIframe.waitFor({ timeout: 30_000 })
    const fullBlobSrc = await previewIframe.getAttribute('src')
    await a.snap('two-month-full')
    const pdf2 = await download('full-period.pdf', id2)
    await a.page.getByRole('button', { name: 'Monthly' }).click()
    await a.page.waitForFunction(() => {
      const btn = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Monthly')
      return btn?.getAttribute('aria-pressed') === 'true'
    })
    await a.page.waitForFunction(
      (prevSrc) => {
        const el = document.querySelector('iframe[src^="blob:"]')
        const current = el?.getAttribute('src') ?? null
        return current !== null && current !== prevSrc
      },
      fullBlobSrc,
      { timeout: 30_000 },
    )
    await a.snap('two-month-monthly')
    const pdf3 = await download('monthly.pdf', id2)
    for (const [file, requiredTokens] of [
      [pdf1, ['Verify Savings', 'Verify Seed']],
      [pdf2, ['Verify Savings', 'SUMMARY: FEB 1 - MARCH 31, 2026']],
      [pdf3, ['Verify Savings', 'SUMMARY: FEB 1 - 28, 2026', 'SUMMARY: MAR 1 - 31, 2026']],
    ] as const) {
      const bytes = readFileSync(file)
      assert.equal(bytes.length > 1_000, true, `${file} too small (${bytes.length} bytes)`)
      assert.equal(bytes.subarray(0, 5).toString('utf8'), '%PDF-', `${file} missing %PDF- header`)
      const text = extractPdfText(bytes).text.replace(/\s+/g, ' ')
      for (const token of requiredTokens) {
        assert.equal(text.includes(token), true, `${file} missing ${token}`)
      }
      if (file === pdf2) {
        assert.equal(text.match(/SUMMARY:/g)?.length, 1)
      }
    }
    const rows = await a.q(
      0,
      'statements',
      'SELECT id, status, user_name, opening_date, closing_date FROM statements ORDER BY created_at',
    )
    assert.equal(rows.length, 2)
    const row1 = rows.find((row) => String(row['id']) === id1)
    const row2 = rows.find((row) => String(row['id']) === id2)
    assert.equal(row1?.['status'], 'completed', `Statement ${id1} not completed`)
    assert.equal(row2?.['status'], 'completed', `Statement ${id2} not completed`)
  },

  'desktop-shell': async (a) => {
    const pid = a.state.sentinel.pid
    const cdpPort = a.state.cdpPort
    const appBundle = a.state.appBundle
    const userDataDir = a.state.userDataDir
    assert.ok(cdpPort !== undefined && appBundle !== undefined && userDataDir !== undefined)
    const platform: unknown = await a.page.evaluate('window.desktop?.platform ?? null')
    assert.equal(platform, 'darwin')
    assert.equal(await countCdpPages(cdpPort), 1)
    await a.page.getByText('Set up your PIN', { exact: true }).waitFor({ timeout: 30_000 })
    await a.snap('set-up-pin')
    const typePin = async (label: string): Promise<void> => {
      await enterDesktopPin(a.page.locator(`input[aria-label="${label}"]`), VERIFY_PIN)
    }
    await enterFirstSetupPin(
      a.page.locator('input[aria-label="New PIN, 6 digits"]'),
      VERIFY_PIN,
      a.page.getByText('Confirm your PIN', { exact: true }),
    )
    await typePin('Confirm your PIN')
    await a.page.getByText('Your PIN is set', { exact: true }).waitFor({ timeout: 30_000 })
    await a.snap('pin-set')
    const seedOut = await a.v('seed')
    const docOut = await a.v('doctor')
    writeFileSync(join(a.folder, 'seed.txt'), seedOut)
    writeFileSync(join(a.folder, 'doctor-at-pause.txt'), docOut)
    await a.page.getByRole('button', { name: 'Continue' }).click()
    await a.page.getByText('1.79999000 BTC').first().waitFor({ timeout: 60_000 })
    await a.seen('3 tracked')
    await a.snap('home')
    const confirmShown = async (remainingMs: number): Promise<void> => {
      await a.page.waitForFunction(() => document.visibilityState === 'visible', undefined, {
        timeout: remainingMs,
      })
    }
    const queryCount = async (targetPid: number, remainingMs: number): Promise<number> =>
      countOnScreenWindows(targetPid, { timeoutMs: remainingMs, onSpawn: a.onSpawn })
    const formatProbeErrors = (res: PollOnScreenWindowsResult): string =>
      res.probeErrors.length === 0 ? '' : ` probeErrors=[${res.probeErrors.slice(-3).join('; ')}]`
    const windowsBefore = await pollOnScreenWindows(pid, (count) => count >= 1, a.sleep, {
      timeoutMs: DESKTOP_WINDOW_POLL_TIMEOUT_MS,
      queryCount,
      confirmShown,
    })
    if (windowsBefore.count < 1) {
      const msg = `Expected >= 1 on-screen window before SIGUSR2, got ${windowsBefore.count} after ${windowsBefore.attempts} check(s) in ${windowsBefore.elapsedMs}ms (counts=[${windowsBefore.counts.join(',')}]${formatProbeErrors(windowsBefore)})${lockHintSuffix()}`
      a.trace(msg)
      throw new Error(msg)
    }
    process.kill(pid, 'SIGUSR2')
    await a.page.getByText('Enter your PIN', { exact: true }).waitFor({ timeout: 30_000 })
    const windowsAfter = await pollOnScreenWindows(pid, (count) => count === 0, a.sleep, {
      timeoutMs: DESKTOP_WINDOW_POLL_TIMEOUT_MS,
      queryCount,
    })
    assert.equal(isPidAlive(pid), true)
    if (windowsAfter.count !== 0) {
      const msg = `Expected 0 on-screen windows after SIGUSR2 hide, got ${windowsAfter.count} after ${windowsAfter.attempts} check(s) in ${windowsAfter.elapsedMs}ms (counts=[${windowsAfter.counts.join(',')}]${formatProbeErrors(windowsAfter)})${lockHintSuffix()}`
      a.trace(msg)
      throw new Error(msg)
    }
    a.trace(`Close to hide: windowsBefore=${windowsBefore.count}, windowsAfter=${windowsAfter.count}`)
    await a.snap('hidden-locked')
    const bin = join(appBundle, 'Contents/MacOS/Bitcoin Control Center')
    const second = await runAsync(bin, [`--user-data-dir=${userDataDir}`], {
      cwd: REPO_ROOT,
      env: ChildEnv.with({ BCC_VERIFY_CONFIG: join(a.paths.runDir, 'verify-config.json') }),
      timeoutMs: 10_000,
      onSpawn: a.onSpawn,
    })
    assert.equal(second.timedOut, false)
    assert.equal(second.code, 0)
    assert.equal(isPidAlive(pid), true)
    assert.equal(await countCdpPages(cdpPort), 1)
    const windowsAfterSecond = await pollOnScreenWindows(pid, (count) => count >= 1, a.sleep, {
      timeoutMs: DESKTOP_WINDOW_POLL_TIMEOUT_MS,
      queryCount,
      confirmShown,
    })
    if (windowsAfterSecond.count < 1) {
      const msg = `Expected >= 1 on-screen window after second-instance restore, got ${windowsAfterSecond.count} after ${windowsAfterSecond.attempts} check(s) in ${windowsAfterSecond.elapsedMs}ms (counts=[${windowsAfterSecond.counts.join(',')}]${formatProbeErrors(windowsAfterSecond)})${lockHintSuffix()}`
      a.trace(msg)
      throw new Error(msg)
    }
    assert.equal(windowsAfterSecond.count, 1)
    a.trace(`Second instance restore: windowsAfterSecond=${windowsAfterSecond.count}`)
    await a.snap('after-second-instance')
    await typePin('PIN, 6 digits')
    await a.page.getByText('Enter your PIN', { exact: true }).waitFor({ state: 'hidden', timeout: 30_000 })
    await a.page.getByText('1.79999000 BTC').first().waitFor({ timeout: 30_000 })
    await a.snap('unlocked')
    await a.page.locator('a[aria-label="Settings"]').click()
    await a.page.getByText('Your PIN locks Control Center when you close it.').waitFor({ timeout: 30_000 })
    await a.seen(a.R('heading', 'Security'))
    await a.page.getByText('Your PIN locks Control Center when you close it.').scrollIntoViewIfNeeded()
    assert.equal(await a.page.getByRole('button', { name: 'Change PIN' }).isVisible(), true)
    await a.snap('settings-security')
    const rows = await a.q(0, 'profiles', 'SELECT length(pin_hash) AS pin_hash_len, failed_attempts FROM profiles')
    assert.equal(rows.length, 1)
    assert.equal(Number(rows[0]?.['pin_hash_len'] ?? 0) > 0, true)
    assert.equal(rows[0]?.['failed_attempts'], 0)
  },
} satisfies Readonly<Record<string, RecipeDriverFn>>
