import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { VERIFY_PIN } from '../client'
import { FEATURES_DIR, type RecipeDriverApi, type RecipeDriverFn, fakeUsdSpot, nyShortDate } from './context'

export const PIN_LOCKOUT_MESSAGE_PATTERN = /Too many wrong PINs\. Try again in (?:(\d+) seconds?|(\d+):(\d{2}))\./

export function parsePinLockoutCountdownSeconds(text: string): number | null {
  const match = PIN_LOCKOUT_MESSAGE_PATTERN.exec(text)
  if (match === null) {
    return null
  }
  if (match[1] !== undefined) {
    return Number(match[1])
  }
  if (match[2] !== undefined && match[3] !== undefined) {
    return Number(match[2]) * 60 + Number(match[3])
  }
  return null
}

export function assertActivePinLockoutCountdown(text: string, maxSeconds: number): number {
  const seconds = parsePinLockoutCountdownSeconds(text)
  assert.ok(
    seconds !== null && seconds >= 1 && seconds <= maxSeconds,
    `Expected active PIN lockout countdown in 1..${maxSeconds}s, got: ${text}`,
  )
  return seconds
}

export interface PersistedPinLockoutCheck {
  nextAttemptAt: number | null | undefined
  beforeSubmitMs: number
  afterSubmitMs: number
  expectedDelayMs: number
  toleranceMs?: number
  label: string
}

export function assertPersistedPinLockoutWindow(check: PersistedPinLockoutCheck): number {
  const { nextAttemptAt, beforeSubmitMs, afterSubmitMs, expectedDelayMs, toleranceMs = 1_500, label } = check
  assert.ok(
    nextAttemptAt !== null && nextAttemptAt !== undefined && Number.isFinite(nextAttemptAt),
    `${label}: expected numeric next_attempt_at, got ${String(nextAttemptAt)}`,
  )
  assert.ok(
    afterSubmitMs >= beforeSubmitMs,
    `${label}: afterSubmitMs (${afterSubmitMs}) < beforeSubmitMs (${beforeSubmitMs})`,
  )
  const minDeadline = beforeSubmitMs + expectedDelayMs - toleranceMs
  const maxDeadline = afterSubmitMs + expectedDelayMs + toleranceMs
  assert.ok(
    nextAttemptAt >= minDeadline && nextAttemptAt <= maxDeadline,
    `${label}: persisted next_attempt_at=${nextAttemptAt} outside expected ${expectedDelayMs}ms window [${minDeadline}, ${maxDeadline}]`,
  )
  return nextAttemptAt
}

function isNumberCell(value: string | number | boolean | null | undefined): value is number {
  return typeof value === 'number'
}

async function runSyncElectrum(a: RecipeDriverApi, pageName: 'home' | 'accounts'): Promise<void> {
  // Each card keeps its own balance, so read the amount inside that account's link.
  const cardBalances =
    pageName === 'accounts'
      ? [
          a.L(/Verify Watch Taproot 0\.05000000 BTC/),
          a.L(/Verify Watch Segwit 1\.00000000 BTC/),
          a.L(/Verify Savings 0\.74999000 BTC/),
        ]
      : []
  await a.nav(`/${pageName}`)
  await a.ck(
    `Open synced ${pageName}`,
    '1.79999000 BTC',
    ...(pageName === 'accounts' ? ['Synced', '1 Verified', '2 Unverified'] : ['3 tracked']),
  )
  await a.fault('electrum', 'down')
  const downAt = Date.now()
  if (pageName === 'accounts') {
    // The header keeps its last answer until the next poll.
    await a.seen('Synced')
  }
  await a.sleep(62_000)
  await a.reload()
  await a.seen(/Last synced.*ago/i, 30_000)
  // The scan's date and time sit beside it as screen-reader text.
  await a.seen(new RegExp(`Last synced.*${nyShortDate()}, \\d{1,2}:\\d{2} [AP]M`))
  await a.ck('Reload with Electrum down', '1.79999000 BTC', ...cardBalances)
  const rows = await a.q()
  assert.equal(
    rows.every((row) => {
      const raw = row['last_snapshot']
      const parsed = isNumberCell(raw) ? raw : Date.parse(String(raw ?? ''))
      return parsed <= downAt
    }),
    true,
  )
  await a.fault('electrum', 'ok')
  if (pageName === 'home') {
    await a.l('Accounts')
  }
  await a.seen('Synced', 95_000)
  if (pageName === 'home') {
    await a.l('Home')
  }
  await a.ck('Observe recovery', '1.79999000 BTC', ...cardBalances)
  assert.equal((await a.body()).includes('Last synced'), false)
}

async function runNoPriceVariant(
  a: RecipeDriverApi,
  variant: 'home-no-price' | 'accounts-no-price' | 'home-price-chart-error',
): Promise<void> {
  await a.fault('mempool', 'down')
  await a.nav('/home')
  await a.c('Skip')
  await a.ck('Skip onboarding during outage', '0 tracked')
  if (variant === 'home-price-chart-error') {
    const errorPattern = /Price history for this range is not available from your allowed price sources/
    await a.seen(errorPattern, 25_000)
    await a.ck('Read unavailable chart', errorPattern, /Price sources and fallbacks are set in Settings/, a.B('Retry'))
    await a.seen(a.R('heading', 'Bitcoin Price').locator('xpath=following::p[1]').filter({ hasText: /^—$/ }))
    await a.c('Retry')
    await a.seen(errorPattern, 25_000)
    await a.snap('Retry while offline')
    await a.fault('mempool', 'ok')
    await a.sleep(30_500)
    await a.c('Retry')
    await a.ck(
      'Retry after cooldown',
      /Source: Your mempool server/,
      fakeUsdSpot(),
      a.R('figure', /^Bitcoin market price/),
    )
    await a.gone(errorPattern)
    assert.equal(Number((await a.q())[0]?.['quotes'] ?? 0) > 0, true)
  } else {
    const sourceText = readFileSync(join(FEATURES_DIR, 'home-no-price.md'), 'utf8')
    const keyMatch = /xpub[A-Za-z0-9]{95,}/.exec(sourceText)
    assert.ok(keyMatch !== null)
    await a.nav('/accounts/verify/track')
    await a.I('Display Name').fill('Verify No Price')
    await a.I('xpub or Descriptor').fill(keyMatch[0])
    await a.t(/Nested SegWit \(P2SH\)/)
    await a.c('Track Wallet')
    await a.page.waitForURL(/\/accounts\/(?!verify\/)[^/]+$/, { timeout: 30_000 })
    await a.ck('Track public fixture', 'Back to Accounts', '0.10000000 BTC')
    await a.l(variant.startsWith('home') ? 'Home' : 'Accounts')
    await a.ck(
      'Read balances without USD',
      '0.10000000 BTC',
      ...(variant.startsWith('home')
        ? ['USD value unavailable']
        : ['1 Unverified', 'Synced', a.L('unverified Verify No Price 0.10000000 BTC 100.0%')]),
    )
    // The grey USD placeholders show while the price request retries; judge the page after they go.
    await a.pollEqual(async () => a.R('main').locator('.chakra-skeleton').count(), 0)
    // No dollar figure anywhere: the price source is down.
    assert.doesNotMatch(await a.R('main').innerText(), /\$\d/)
    assert.equal((await a.q())[0]?.['quotes'], 0)
    await a.fault('mempool', 'ok')
  }
}

export const AUTH_FAULT_RECIPES = {
  'pin-reset': async (a) => {
    await a.ck('Open signed-out page', 'Enter your PIN')
    const before = await a.q(0, 'before')
    await a.c('Forgot PIN?')
    await a.T('Enter your PIN').waitFor({ state: 'hidden' })
    await a.ck(
      'Open recovery instructions',
      'Reset your PIN',
      'Your accounts and history stay as they are.',
      'Open the umbrelOS terminal (Settings, Advanced settings).',
      a.R('listitem').filter({ hasText: /^Run this command:/ }),
      /sudo docker exec bitcoin-control-center_web_1 node \/app\/dist\/cli\.js reset-pin/,
      'Restart Bitcoin Control Center, then set a new PIN right away.',
    )
    assert.equal(await a.R('main').getByRole('listitem').count(), 3)
    await a.B('Copy command').click()
    await a.ck('Copy recovery command', a.R('tooltip', 'Copied'))
    await a.c('Back')
    await a.T('Reset your PIN').waitFor({ state: 'hidden' })
    await a.ck('Return to PIN', 'Enter your PIN')
    assert.deepEqual(await a.q(0, 'after'), before)
  },

  'pin-lock': async (a) => {
    // The PIN screen covers the app, which then unmounts; nothing of it may stay in the page, hidden or not.
    const exposed = async (): Promise<number> =>
      (await a.page.locator('a[href="/accounts"], a[href="/portfolio"]').count()) +
      (await a.page.getByText(/1\.79999000|0\.74999000/).count())
    await a.ck('Open signed-out tab', 'Enter your PIN', a.B('Forgot PIN?'))
    await a.pollEqual(exposed, 0)
    const expectations: ReadonlyArray<RegExp> = [
      /Wrong PIN\. Try again/,
      /Wrong PIN\. Try again/,
      /2 more tries/,
      /1 more try/,
    ]
    for (const [index, expected] of expectations.entries()) {
      await a.enterPin(`11111${index + 1}`)
      await a.ck(`Wrong entry ${index + 1}`, expected)
    }
    const beforeFifthMs = Date.now()
    await a.enterPin('111115')
    const fifthLockoutLoc = a.T(PIN_LOCKOUT_MESSAGE_PATTERN).first()
    await a.seen(fifthLockoutLoc)
    const afterFifthMs = Date.now()
    assertActivePinLockoutCountdown(await fifthLockoutLoc.innerText(), 30)
    await a.snap('Wrong entry 5')
    const fifthLockout = (await a.q(0, 'lockout'))[0]
    assert.ok(fifthLockout !== undefined)
    assert.equal(fifthLockout['failed_attempts'], 5)
    assertPersistedPinLockoutWindow({
      nextAttemptAt: isNumberCell(fifthLockout['next_attempt_at']) ? fifthLockout['next_attempt_at'] : null,
      beforeSubmitMs: beforeFifthMs,
      afterSubmitMs: afterFifthMs,
      expectedDelayMs: 30_000,
      label: '5th wrong PIN lockout',
    })
    await a.seen(/You can enter your PIN again/, 36_000)
    const beforeSixthMs = Date.now()
    await a.enterPin('111116')
    const sixthLockoutLoc = a.T(PIN_LOCKOUT_MESSAGE_PATTERN).first()
    await a.seen(sixthLockoutLoc)
    const afterSixthMs = Date.now()
    assertActivePinLockoutCountdown(await sixthLockoutLoc.innerText(), 60)
    await a.snap('Sixth wrong PIN doubles wait')
    const sixthLockout = (await a.q(0, 'lockout-6'))[0]
    assert.ok(sixthLockout !== undefined)
    assert.equal(sixthLockout['failed_attempts'], 6)
    assertPersistedPinLockoutWindow({
      nextAttemptAt: isNumberCell(sixthLockout['next_attempt_at']) ? sixthLockout['next_attempt_at'] : null,
      beforeSubmitMs: beforeSixthMs,
      afterSubmitMs: afterSixthMs,
      expectedDelayMs: 60_000,
      label: '6th wrong PIN lockout',
    })
    await a.seen(/You can enter your PIN again/, 66_000)
    await a.enterPin(VERIFY_PIN)
    await a.ck('Sign in after timeout', a.B('Lock'), '1.79999000 BTC')
    const unlockedRow = (await a.q(0, 'unlocked'))[0]
    assert.ok(unlockedRow !== undefined)
    assert.equal(unlockedRow['failed_attempts'], 0)
    assert.equal(unlockedRow['next_attempt_at'], null)
    await a.nav('/accounts')
    await a.enterPin(VERIFY_PIN)
    await a.seen('1 Verified')
    await a.reload()
    await a.ck('Reload retains session', '1 Verified')
    const secondTab = await a.ctx.newPage()
    try {
      await secondTab.goto(`${a.state.url}/home`)
      await secondTab.getByRole('heading', { name: 'Enter your PIN' }).waitFor()
      a.store('second tab', await secondTab.locator('body').ariaSnapshot())
    } finally {
      await secondTab.close().catch(() => {})
    }
    await a.page.bringToFront()
    await a.l('Portfolio')
    await a.c('Lock')
    await a.ck('Lock covers Portfolio', 'Enter your PIN')
    await a.pollEqual(exposed, 0)
    await a.url('/portfolio')
    await a.enterPin(VERIFY_PIN)
    await a.ck('Unlock returns to Portfolio', a.B('90D'))
  },

  'settings-security': async (a) => {
    await a.nav('/settings')
    await a.enterPin(VERIFY_PIN)
    await a.ck(
      'Read Security section',
      'Security',
      'Your PIN locks Control Center when you close it.',
      a.B('Sign out everywhere'),
    )
    await a.c('Change PIN')
    await a.has('Enter your current PIN', 'Step 1 of 3')
    for (const attempt of [1, 2, 3]) {
      await a.enterPin(`11111${attempt}`)
      // The first two messages read the same, so the stored count proves each attempt landed.
      await a.pollEqual(async () => (await a.q(0, `wrong ${attempt}`))[0]?.['failed_attempts'], attempt)
      await a.ck(
        `Wrong current PIN ${attempt}`,
        attempt === 3 ? 'Wrong PIN. 2 more tries before a short wait.' : 'Wrong PIN. Try again.',
      )
    }
    const wrong = (await a.q(0, 'wrong'))[0]
    assert.equal(wrong?.['failed_attempts'], 3)
    await a.enterPin(VERIFY_PIN)
    await a.ck('Submit current PIN', a.R('dialog', 'Choose a new PIN'), 'Step 2 of 3')
    await a.enterPin('135792')
    await a.ck('Choose new PIN', a.R('dialog', 'Confirm your new PIN'), 'Step 3 of 3')
    await a.enterPin('135799')
    await a.seen('Those PINs didn’t match. Choose your PIN again.')
    await a.ck('Mismatch returns to step 2', a.R('dialog', 'Choose a new PIN'), 'Step 2 of 3')
    await a.enterPin('135792')
    await a.ck('Choose new PIN again', a.R('dialog', 'Confirm your new PIN'), 'Step 3 of 3')
    await a.during(async () => a.enterPin('135792'), 'PIN changed')
    await a.T('Confirm your new PIN').waitFor({ state: 'hidden', timeout: 20_000 })
    await a.ck('Submit PIN and observe next screen', a.B('Change PIN'))
    const changed = (await a.q(0, 'changed'))[0]
    assert.ok(changed !== undefined)
    assert.equal(changed['failed_attempts'], 0)
    assert.notEqual(changed['pin_set_at'], wrong['pin_set_at'])
    const docAfterChange = await a.vResult('doctor')
    const docOutput = `${docAfterChange.stdout}${docAfterChange.stderr}`
    assert.equal(docAfterChange.code !== 0 && /refused the run.s PIN/.test(docOutput), true)
    assert.match(docOutput, /^FAIL\s+pin\b.*Sentinel refused the run's PIN 246813\./m)
    a.store(
      'expected doctor fail',
      docOutput
        .split('\n')
        .filter((line) => line.startsWith('FAIL'))
        .map((line) => line.replace(/\d{6}/g, '[test PIN]')),
    )
    await a.c('Change PIN')
    const restoreSteps: ReadonlyArray<readonly [string, string | RegExp]> = [
      ['135792', 'Choose a new PIN'],
      [VERIFY_PIN, 'Confirm your new PIN'],
    ]
    for (const [digits, expected] of restoreSteps) {
      await a.enterPin(digits)
      await a.ck('Restore original PIN', expected)
    }
    await a.during(async () => a.enterPin(VERIFY_PIN), 'PIN changed')
    await a.T('Confirm your new PIN').waitFor({ state: 'hidden', timeout: 20_000 })
    await a.ck('Restore original PIN', a.B('Change PIN'))
    const restored = (await a.q(0, 'restored'))[0]
    assert.ok(restored !== undefined)
    assert.equal(restored['failed_attempts'], 0)
    assert.notEqual(restored['pin_set_at'], changed['pin_set_at'])
    await a.v('doctor')
    const tab = await a.ctx.newPage()
    await tab.goto(`${a.state.url}/home`)
    await a.enterPin(VERIFY_PIN, tab)
    await tab.getByRole('button', { name: 'Lock' }).waitFor()
    await a.c('Sign out everywhere')
    await a.ck('First tab signs out', 'Enter your PIN')
    const pinHeading = tab.getByRole('heading', { name: 'Enter your PIN' })
    if (!(await pinHeading.isVisible().catch(() => false))) {
      const accountsLink = tab.getByRole('link', { name: 'Accounts', exact: true })
      if (await accountsLink.isVisible().catch(() => false)) {
        await accountsLink.click().catch(() => {})
      }
    }
    await pinHeading.waitFor({ timeout: 20_000 })
    a.store('other tab', await tab.locator('body').ariaSnapshot())
  },

  'home-sync-electrum': async (a) => runSyncElectrum(a, 'home'),
  'accounts-sync-electrum': async (a) => runSyncElectrum(a, 'accounts'),

  'settings-price-last-known': async (a) => {
    await a.nav('/home')
    await a.seen(fakeUsdSpot())
    await a.fault('mempool', 'down')
    await a.sleep(62_000)
    await a.nav('/settings')
    await a.ck(
      'Settings reports last known price',
      /No price source is available right now\. Showing the last known price/,
    )
    await a.l('Home')
    await a.ck('Home retains last price', fakeUsdSpot())
    const rows = await a.q()
    assert.equal(
      rows.some((row) => row['key'] === 'price_fallbacks_enabled' && row['value'] === 'false'),
      true,
    )
    await a.fault('mempool', 'ok')
    // Recovery means Sentinel answers with a live price; only then may the notice be gone.
    // Wait for the answer before each load, so no earlier page's answer is read.
    const recoveryDeadline = Date.now() + 65_000
    let recovered = false
    let firstLoad = true
    while (!recovered && Date.now() < recoveryDeadline) {
      const status = a.page.waitForResponse((response) => response.url().includes('price.status'), {
        timeout: 30_000,
      })
      if (firstLoad) {
        await a.nav('/settings')
        firstLoad = false
      } else {
        await a.reload()
      }
      const response = await status
      recovered = response.ok() && (await response.text()).includes('"lastKnown":false')
      if (!recovered) {
        await a.sleep(5_000)
      }
    }
    assert.equal(recovered, true, 'Sentinel still has no live price after mempool recovered')
    await a.seen('Bitcoin price')
    await a.gone(/No price source is available/)
    await a.snap('Reload Settings after recovery')
  },

  'home-no-price': async (a) => runNoPriceVariant(a, 'home-no-price'),
  'accounts-no-price': async (a) => runNoPriceVariant(a, 'accounts-no-price'),
  'home-price-chart-error': async (a) => runNoPriceVariant(a, 'home-price-chart-error'),
} satisfies Readonly<Record<string, RecipeDriverFn>>
