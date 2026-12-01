import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { VERIFY_PIN } from '../client'
import { FEATURES_DIR, type RecipeDriverApi, type RecipeDriverFn, fakeUsdSpot } from './context'

function isNumberCell(value: string | number | boolean | null | undefined): value is number {
  return typeof value === 'number'
}

async function runSyncElectrum(a: RecipeDriverApi, pageName: 'home' | 'accounts'): Promise<void> {
  await a.nav(`/${pageName}`)
  await a.ck(
    `Open synced ${pageName}`,
    '1.79999000 BTC',
    ...(pageName === 'accounts' ? ['Synced', '1 Verified', '2 Unverified'] : ['3 tracked']),
  )
  await a.fault('electrum', 'down')
  const downAt = Date.now()
  await a.sleep(62_000)
  await a.reload()
  await a.seen(/Last synced.*ago/i, 30_000)
  await a.ck(
    'Reload with Electrum down',
    '1.79999000 BTC',
    ...(pageName === 'accounts' ? ['0.05000000 BTC', '1.00000000 BTC', '0.74999000 BTC'] : []),
  )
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
  await a.ck('Observe recovery', '1.79999000 BTC')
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
    await a.c('Retry')
    await a.seen(errorPattern, 25_000)
    await a.snap('Retry while offline')
    await a.fault('mempool', 'ok')
    await a.sleep(30_500)
    await a.c('Retry')
    await a.ck('Retry after cooldown', /Source: Your mempool server/, fakeUsdSpot())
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
    await a.ck('Track public fixture', '0.10000000 BTC')
    await a.l(variant.startsWith('home') ? 'Home' : 'Accounts')
    await a.ck(
      'Read balances without USD',
      '0.10000000 BTC',
      ...(variant.startsWith('home') ? ['USD value unavailable'] : ['1 Unverified', 'Synced', '100.0%']),
    )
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
      /Open the umbrelOS terminal/,
      /sudo docker exec bitcoin-control-center_web_1 node \/app\/dist\/cli\.js reset-pin/,
      /Restart Bitcoin Control Center/,
    )
    await a.B('Copy command').click()
    await a.ck('Copy recovery command', a.R('tooltip', 'Copied'))
    await a.c('Back')
    await a.T('Reset your PIN').waitFor({ state: 'hidden' })
    await a.ck('Return to PIN', 'Enter your PIN')
    assert.deepEqual(await a.q(0, 'after'), before)
  },

  'pin-lock': async (a) => {
    await a.ck('Open signed-out tab', 'Enter your PIN', a.B('Forgot PIN?'))
    const expectations: ReadonlyArray<RegExp> = [
      /Wrong PIN\. Try again/,
      /Wrong PIN\. Try again/,
      /2 more tries/,
      /1 more try/,
      /Too many wrong PINs.*(29|30) seconds/,
    ]
    for (const [index, expected] of expectations.entries()) {
      await a.enterPin(`11111${index + 1}`)
      await a.ck(`Wrong entry ${index + 1}`, expected)
    }
    assert.equal((await a.q(0, 'lockout'))[0]?.['failed_attempts'], 5)
    await a.seen(/You can enter your PIN again/, 36_000)
    await a.enterPin('111116')
    await a.ck('Sixth wrong PIN doubles wait', /Too many wrong PINs.*(59|60) seconds/)
    await a.seen(/You can enter your PIN again/, 66_000)
    await a.enterPin(VERIFY_PIN)
    await a.ck('Sign in after timeout', a.B('Lock'), '1.79999000 BTC')
    assert.equal((await a.q(0, 'unlocked'))[0]?.['failed_attempts'], 0)
    await a.nav('/accounts')
    await a.enterPin(VERIFY_PIN)
    await a.seen('1 Verified')
    await a.reload()
    await a.ck('Reload retains session', '1 Verified')
    const secondTab = await a.ctx.newPage()
    await secondTab.goto(`${a.state.url}/home`)
    await secondTab.getByRole('heading', { name: 'Enter your PIN' }).waitFor()
    a.store('second tab', await secondTab.locator('body').ariaSnapshot())
    await a.l('Portfolio')
    await a.c('Lock')
    await a.ck('Lock covers Portfolio', 'Enter your PIN')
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
    await a.seen('Enter your current PIN')
    for (const attempt of [1, 2, 3]) {
      await a.enterPin(`11111${attempt}`)
      await a.ck(`Wrong current PIN ${attempt}`, attempt === 3 ? /2 more tries/ : /Wrong PIN/)
    }
    assert.equal((await a.q(0, 'wrong'))[0]?.['failed_attempts'], 3)
    const changeSteps: ReadonlyArray<readonly [string, string | RegExp]> = [
      [VERIFY_PIN, 'Choose a new PIN'],
      ['135792', 'Confirm your new PIN'],
      ['135799', /didn.t match/],
      ['135792', 'Confirm your new PIN'],
      ['135792', /PIN accepted/],
    ]
    for (const [digits, expected] of changeSteps) {
      await a.enterPin(digits)
      await a.ck('Submit PIN and observe next screen', expected)
    }
    const changed = (await a.q(0, 'changed'))[0]
    assert.ok(changed !== undefined)
    assert.equal(changed['failed_attempts'], 0)
    const docAfterChange = await a.vResult('doctor')
    const docOutput = `${docAfterChange.stdout}${docAfterChange.stderr}`
    assert.equal(docAfterChange.code !== 0 && /refused the run.s PIN/.test(docOutput), true)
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
      [VERIFY_PIN, /PIN accepted/],
    ]
    for (const [digits, expected] of restoreSteps) {
      await a.enterPin(digits)
      await a.ck('Restore original PIN', expected)
    }
    const restored = (await a.q(0, 'restored'))[0]
    assert.notEqual(restored?.['pin_set_at'], changed['pin_set_at'])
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
    await a.nav('/settings')
    await a.seen('Bitcoin price')
    await a.T(/No price source is available/).waitFor({ state: 'hidden', timeout: 65_000 })
    await a.snap('Reload Settings after recovery')
  },

  'home-no-price': async (a) => runNoPriceVariant(a, 'home-no-price'),
  'accounts-no-price': async (a) => runNoPriceVariant(a, 'accounts-no-price'),
  'home-price-chart-error': async (a) => runNoPriceVariant(a, 'home-price-chart-error'),
} satisfies Readonly<Record<string, RecipeDriverFn>>
