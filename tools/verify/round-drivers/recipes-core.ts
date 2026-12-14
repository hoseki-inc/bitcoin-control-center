import assert from 'node:assert/strict'
import {
  type RecipeDriverApi,
  type RecipeDriverFn,
  fakeUsd7dChange,
  fakeUsdForBtc,
  fakeUsdSpot,
  nyCreatedDateRegex,
  nyLongDate,
} from './context'
import { openStrikeConnectForm, recipeStrikeSteps, removeVerifyStrike } from './recipes-strike'

async function checkEmptyStatement(a: RecipeDriverApi, label: string): Promise<void> {
  await a.l('Statements')
  await a.l('Generate Statement')
  await a.url('/statements/create')
  await a.ck(label, 'First, Connect an Account.', a.L('Connect Wallet'))
  await a.att(a.L('Connect Wallet'), 'href', '/accounts/add')
  assert.equal(await a.B('Generate Statement').count(), 0)
  assert.equal(await a.page.getByLabel('Start Date', { exact: true }).count(), 0)
  assert.equal(await a.page.getByLabel('End Date', { exact: true }).count(), 0)
}

export const CORE_RECIPES = {
  onboarding: async (a) => {
    await a.nav('/')
    await a.url('/home')
    await a.ck('Open root, see introduction', 'Your Bitcoin, in one place', 'Step 1 of 5', a.B('Skip'), a.B('Continue'))
    await a.c('Continue')
    await a.ck('Continue to second step', 'Step 2 of 5', 'Bring in what you already use', a.B('Back'))
    await a.c('Back')
    await a.seen('Step 1 of 5')
    for (let i = 2; i <= 5; i += 1) {
      await a.c('Continue')
      await a.ck(`Continue to step ${i}`, `Step ${i} of 5`)
    }
    await a.has(a.B('Back'), a.B('Not Now'), a.B('Add Account'))
    assert.equal(await a.B('Skip').count(), 0)
    assert.equal(await a.B('Continue').count(), 0)
    await a.c('Back')
    await a.seen('Step 4 of 5')
    await a.page
      .locator('.chakra-modal__overlay')
      .first()
      .click({ position: { x: 1, y: 1 }, force: true })
      .catch(async () => {
        await a.page.locator('body').click({ position: { x: 1, y: 1 } })
      })
    await a.ck('Backdrop leaves dialog open', 'Step 4 of 5')
    await a.page.keyboard.press('Escape')
    await a.ck('Escape dismisses introduction', '0 tracked')
    await a.reload()
    await a.ck('Reload retains empty Home', '0 tracked')
    assert.equal(await a.R('dialog').count(), 0)
    const rows = await a.q()
    assert.equal(
      rows.some((row) => row['key'] === 'onboarding_v1' && row['value'] === 'dismissed'),
      true,
    )
  },

  'home-empty-states': async (a) => {
    await a.nav('/home')
    await a.ck(
      'Read empty Home',
      'Your Bitcoin, in one place',
      /Add your first wallet, exchange, or manually tracked holding/,
      '0.00000000 BTC',
      '0 tracked',
      a.L('Add Account'),
    )
    await a.att(a.L('Add Account'), 'href', '/accounts/add')
    await a.T('Your holdings, on record').scrollIntoViewIfNeeded()
    await a.ck('Scroll to empty statements', /Generate Statement/)
    await a.l('Portfolio')
    await a.ck('Open empty Portfolio', 'Watch your Bitcoin grow', a.L('Add Your First Account'))
    await a.att(a.L('Add Your First Account'), 'href', '/accounts/add')
    const rows = await a.q()
    assert.deepEqual(rows[0], { accounts: 0, statements: 0 })
  },

  'accounts-empty': async (a) => {
    await a.l('Accounts')
    await a.ck(
      'Open Accounts in navigation',
      'No accounts connected yet',
      'Connect a wallet or exchange to see your Bitcoin balance and start verifying your ownership.',
      a.L('Add Your First Account'),
    )
    await a.att(a.L('Add Your First Account'), 'href', '/accounts/add')
    const rows = await a.q()
    assert.equal(rows[0]?.['accounts'], 0)
  },

  'statements-list-empty': async (a) => {
    await a.l('Statements')
    await a.ck(
      'Open empty Statements',
      'Your holdings, on record',
      'Download a proof-of-ownership statement for a selected period.',
      a.L('Generate Statement'),
    )
    await a.att(a.L('Generate Statement'), 'href', '/statements/create')
    const rows = await a.q()
    assert.equal(rows[0]?.['statements'], 0)
  },

  'statements-empty': async (a) => {
    await checkEmptyStatement(a, 'Generate on a new install')
    assert.deepEqual(await a.q(0, 'initial wallets'), [{ accounts: 0 }])

    const strike = recipeStrikeSteps(a)
    try {
      await strike.next('set')
      await openStrikeConnectForm(a, 'Add Your First Account')
      await a.I('Account Name').fill('Verify Strike')
      await a.I('API Key').fill('verify-strike-key')
      await a.c('Continue')
      await a.ck('Strike connected without Stacks', 'Strike Connected!')
      await a.c('View Strike')
      await a.url(/^\/accounts\/strike\/[^/]+$/)
      await a.ck('Strike detail', 'Verify Strike', /^Connected$/, /0\.01250000\s*BTC/)
      await a.l('Accounts')
      await a.ck('Strike is the only account', a.L(/Verify Strike/).getByText(/^Connected$/), '1 Connected')
      assert.equal(await a.T(/^\d+ Verified$/).count(), 0)

      await checkEmptyStatement(a, 'Generate with only Strike connected')
      assert.deepEqual(await a.q(1, 'wallets with Strike'), [{ accounts: 0 }])
      assert.deepEqual(await a.q(2, 'connected exchanges'), [{ provider: 'strike', display_name: 'Verify Strike' }])
      assert.deepEqual(await a.q(3, 'statements'), [{ statements: 0 }])

      await a.l('Accounts')
      await removeVerifyStrike(a)
      await a.ck('Accounts is empty again', a.L('Add Your First Account'))
      assert.deepEqual(await a.q(4, 'after removal'), [{ exchanges: 0 }])
      strike.done()
    } finally {
      await a.vResult('strike', 'restore')
    }
  },

  'app-shell': async (a) => {
    await a.nav('/')
    await a.url('/home')
    await a.has(a.L('Bitcoin Control Center'), a.L('Help'), a.L('Settings'))
    await a.att(a.L('Bitcoin Control Center'), 'href', '/home')
    await a.att(a.L('Settings'), 'href', '/settings')
    assert.equal(await a.B('Lock').count(), 0)
    for (const label of ['Home', 'Portfolio', 'Statements', 'Accounts', 'Settings', 'Bitcoin Control Center']) {
      if (label !== 'Home') {
        await a.l(label)
      }
      const current = label === 'Bitcoin Control Center' ? 'Home' : label
      await a.url(`/${current.toLowerCase()}`)
      await a.page.waitForFunction(
        (expected) =>
          Array.from(document.querySelectorAll('nav [aria-current]'))
            .map((el) => el.textContent)
            .join('') === expected,
        current === 'Settings' ? '' : current,
      )
      if (current === 'Settings') {
        await a.seen(a.R('heading', 'Settings'))
      }
      await a.snap(`Navigate ${label}`)
    }
    const rows = await a.q()
    assert.equal(rows[0]?.['accounts'], 3)
  },

  'help-link': async (a) => {
    for (const pathName of ['home', 'accounts', 'portfolio', 'statements', 'settings', 'multisig/create']) {
      await a.nav(`/${pathName}`)
      await a.seen(a.L('Help'))
      const href = await a.L('Help').getAttribute('href')
      assert.ok(href !== null)
      const parsed = new URL(href)
      assert.equal(`${parsed.origin}${parsed.pathname}`, 'https://help.hoseki.app/bitcoin-control-center')
      assert.equal(parsed.searchParams.get('screen'), pathName.split('/')[0])
      assert.equal(parsed.searchParams.get('utm_content'), 'web')
      await a.att(a.L('Help'), 'target', '_blank')
      await a.att(a.L('Help'), 'rel', 'noreferrer')
      a.store(pathName, Object.fromEntries(parsed.searchParams))
      await a.snap(`Inspect Help on ${pathName}`)
    }
    await a.nav('/no-such-page')
    await a.ck('Unknown route omits Help', 'Page not found')
    assert.equal(await a.L('Help').count(), 0)
  },

  'not-found': async (a) => {
    const cases: ReadonlyArray<readonly [string, string | RegExp]> = [
      ['/no-such-page', 'Page not found'],
      ['/accounts/re_clmx_doesNotExist0000000', 'An error occurred while loading the claim. Claim not found'],
      ['/statements/st_stmt_doesNotExist000000', 'Error: Statement not found'],
      ['/multisig/doesNotExist', 'Invalid wallet ID'],
    ]
    for (const [targetPath, expected] of cases) {
      await a.nav(targetPath)
      await a.ck(`Visit ${targetPath}`, expected)
      a.store(targetPath, await a.body())
      if (targetPath === '/no-such-page') {
        assert.equal(await a.R('banner').count(), 0)
        await a.seen("Sorry, we can't find the page you're looking for.")
        await a.l('Back to Home')
        await a.url('/home')
        await a.snap('Back to Home')
      } else {
        await a.seen(a.L('Home'))
      }
    }
  },

  'accounts-list': async (a) => {
    await a.l('Accounts')
    await a.url('/accounts')
    await a.ck(
      'Accounts totals and cards',
      '1.79999000 BTC',
      fakeUsdForBtc(1.79999),
      '1 Verified',
      '2 Unverified',
      'Synced',
    )
    assert.equal(await a.T(/^\d+ Connected$/).count(), 0)
    const cards: ReadonlyArray<readonly [string, string, number, string]> = [
      ['unverified', 'Verify Watch Taproot', 0.05, '2.8%'],
      ['unverified', 'Verify Watch Segwit', 1, '55.6%'],
      ['verified', 'Verify Savings', 0.74999, '41.7%'],
    ]
    for (const [status, name, btc, share] of cards) {
      const card = a.L(`${status} ${name} ${btc.toFixed(8)} BTC ${fakeUsdForBtc(btc)} ${share}`)
      await a.seen(card)
      assert.match((await card.getAttribute('href')) ?? '', /^\/accounts\/re_/)
    }
    await a.l('Add Account')
    await a.url('/accounts/add')
    await a.ck('Header Add Account', 'Connect New Account')
    await a.back()
    await a.c('+ Add account')
    await a.url('/accounts/add')
    await a.ck('Dashed Add account', 'Connect New Account')
    await a.back()
    await a.l(/Verify Watch Segwit/)
    await a.url(/^\/accounts\/re_/)
    await a.ck('Open Segwit card', a.R('link', 'Verify Watch Segwit'), '1.00000000 BTC', /^unverified$/i)
    const rows = await a.q()
    assert.deepEqual(
      rows
        .map((row) => [row['display_name'], row['status'], Number(row['latest_sats'])])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
      [
        ['Verify Savings', 'verified', 74_999_000],
        ['Verify Watch Segwit', 'unverified', 100_000_000],
        ['Verify Watch Taproot', 'unverified', 5_000_000],
      ],
    )
  },

  'account-detail': async (a) => {
    await a.l('Accounts')
    await a.ck('Open Accounts', '1 Verified', '2 Unverified', 'Verify Watch Segwit', 'Verify Watch Taproot')
    await a.l(/Verify Savings/)
    await a.url(/^\/accounts\/re_/)
    await a.ck(
      'Open Savings and read details',
      a.L('Back to Accounts'),
      'Verify Savings',
      'First Connected',
      /^verified$/i,
      'Native SegWit (P2WPKH)',
      'Date Added',
      '0.74999000 BTC',
      fakeUsdForBtc(0.74999),
      a.B('Archive Account'),
      a.page.locator('code').filter({ hasText: /^xpub 6CFt( \*{4})+ G1q8 P7A$/ }),
    )
    // First Connected and Date Added both show today's date.
    assert.equal(await a.T(nyLongDate()).count(), 2)
    const row = (await a.q())[0]
    assert.ok(row !== undefined)
    assert.equal(a.page.url().includes(String(row['id'])), true)
    assert.equal(row['status'], 'verified')
    assert.equal(Number(row['latest_sats']), 74_999_000)
  },

  'account-detail-more': async (a) => {
    await a.l('Accounts')
    await a.l(/Verify Watch Taproot/)
    const address = a.page.url()
    const masked = a.T(/xpub 6Boe.*rzEo 14r/)
    await a.seen(masked)
    await masked.locator('..').getByRole('button').click()
    await a.ck('Reveal public test key', /xpub 6Boe XcVW 9Aby/)
    const invalidCases: ReadonlyArray<readonly [string, RegExp]> = [
      ['re_clmx_doesNotExist0000000', /Claim not found/],
      ['not-an-id', /Invalid claim ID in URL/],
    ]
    for (const [slug, expected] of invalidCases) {
      await a.nav(`/accounts/${slug}`)
      await a.ck(`Visit ${slug}`, expected)
    }
    await a.nav(address)
    await a.c('Archive Account')
    await a.c('Archive')
    await a.url('/accounts')
    await a.nav(address)
    await a.url('/accounts#archived')
    await a.ck('Archived detail redirects', 'Verify Watch Taproot', /Archived \(1\)/)
    await a.during(async () => a.B('Restore').click(), /Account restored/)
    await a.ck('Restore returns balance', '1.79999000 BTC')
    const rows = await a.q()
    assert.equal(
      rows.every((row) => row['deleted_at'] === null),
      true,
    )
  },

  'accounts-rename': async (a) => {
    await a.l('Accounts')
    await a.l(/Verify Watch Taproot/)
    await a.url(/^\/accounts\/re_/)
    const key = a.page.url().split('/').pop() ?? ''
    const name = a.page.getByPlaceholder('Your claim name')
    await a.c('Rename')
    await a.has(a.B('Save'), a.B('Cancel'))
    await a.val(name, 'Verify Watch Taproot')
    for (const length of [0, 255, 256]) {
      await name.fill('a'.repeat(length))
      await a.disabled(a.B('Save'), length !== 255)
      await a.snap(`Validate name length ${length}`)
    }
    await a.c('Cancel')
    await a.ck('Cancel preserves original name', 'Verify Watch Taproot')
    await a.c('Rename')
    await name.fill('Verify Taproot Renamed')
    await a.c('Save')
    await a.seen('Verify Taproot Renamed')
    await a.l('Accounts')
    await a.ck('List shows renamed account', a.L(/Verify Taproot Renamed.*0\.05000000/))
    const sql = (a.queries[0] ?? '').replace('<id>', key)
    const renamed = await a.q(0, 'renamed', sql)
    assert.equal(renamed[0]?.['display_name'], 'Verify Taproot Renamed')
    await a.l(/Verify Taproot Renamed/)
    await a.c('Rename')
    await name.fill('Verify Watch Taproot')
    await name.press('Enter')
    await a.ck('Enter restores original name', 'Verify Watch Taproot')
    const restored = await a.q(0, 'restored', sql)
    assert.equal(restored[0]?.['display_name'], 'Verify Watch Taproot')
  },

  'settings-name': async (a) => {
    await a.nav('/settings')
    await a.seen(a.R('heading', 'Personal information'))
    const name = a.I('Your name')
    await a.seen(name)
    await a.val(name, '')
    await a.disabled(a.B('Save name'))
    await a.snap('Read empty name')
    await name.fill('Verify Owner')
    await a.disabled(a.B('Save name'), false)
    await a.during(async () => a.B('Save name').click(), /Name saved/i)
    await a.disabled(a.B('Save name'))
    await a.snap('Save name')
    const rows = await a.q()
    assert.equal(rows[0]?.['value'], 'Verify Owner')
    await a.reload()
    await a.seen(a.R('heading', 'Personal information'))
    await a.seen(name)
    await a.val(name, 'Verify Owner')
    await a.disabled(a.B('Save name'))
    await a.snap('Reload name')
    await a.nav('/statements/create')
    await a.c('Contact Information (optional)')
    await a.val(a.I('Name'), 'Verify Owner')
    await a.snap('Statement form uses saved name')
  },

  'settings-price': async (a) => {
    await a.nav('/settings')
    await a.seen(a.R('heading', 'Bitcoin price'))
    const cb = a.R('checkbox', 'Allow fallbacks')
    const src = a.R('combobox', 'Price source')
    await a.seen(src)
    const mempoolAddr = `127.0.0.1:${a.state.fakes.mempoolPort}`
    await a.page.waitForFunction(
      (want) => [...document.querySelectorAll('select, [role="combobox"]')].some((el) => el.textContent.includes(want)),
      mempoolAddr,
      { timeout: 25_000 },
    )
    await a.val(src, 'mempool')
    await a.checked(cb, false)
    assert.deepEqual(await src.locator('option').allInnerTexts(), [
      `Your mempool server (${mempoolAddr})`,
      'Block',
      'mempool.space',
      'Coinbase',
      'CoinGecko',
    ])
    await a.snap('Read source options and fallback state')
    for (const enabled of [true, false]) {
      await a.t('Allow fallbacks')
      await a.page.waitForFunction((want) => {
        const box = document.querySelector('input[type=checkbox]')
        return box instanceof HTMLInputElement && box.checked === want
      }, enabled)
      await a.snap(`Set fallbacks ${String(enabled)}`)
      // The checkbox flips before the setting is written, so wait for the stored value.
      await a.pollEqual(async () => {
        const rows = await a.q(0, `fallbacks ${String(enabled)}`)
        return (
          rows.some((row) => row['key'] === 'price_fallbacks_enabled' && row['value'] === String(enabled)) &&
          rows.some((row) => row['key'] === 'price_source' && row['value'] === 'mempool')
        )
      }, true)
      if (enabled) {
        await a.reload()
        await a.seen(a.R('heading', 'Bitcoin price'))
        await a.seen(src)
        await a.checked(cb, true)
        await a.val(src, 'mempool')
        await a.snap('Reload retains fallback choice')
      }
    }
  },

  'home-recent-statements': async (a) => {
    await a.nav('/home')
    await a.seen(a.B(/View statement created/))
    await a
      .T('Recent Statements')
      .scrollIntoViewIfNeeded()
      .catch(async () => {
        await a.T('Recent Statements').scrollIntoViewIfNeeded()
      })
    await a.ck(
      'Inspect recent statement card',
      a.R('main').getByText('Statement', { exact: true }),
      'Period: Dec 31, 2025 - Jan 31, 2026',
      nyCreatedDateRegex(),
    )
    assert.equal(await a.B(/View statement created/).count(), 1)
    await a.c(/View statement created/)
    await a.ck(
      'Open recent statement',
      'Statement Details',
      'Verify Seed',
      /Completed/i,
      a.B('Download'),
      a.B('Delete'),
    )
    const rows = await a.q()
    assert.equal(rows.length, 1)
    await a.url(`/statements/${String(rows[0]?.['id'])}`)
  },

  'home-price-chart': async (a) => {
    await a.l('Home')
    await a.url('/home')
    await a.ck('Read default seven-day price', a.R('heading', 'Bitcoin Price'), fakeUsdSpot(), fakeUsd7dChange())
    const ranges: ReadonlyArray<readonly [string, string]> = [
      ['7D', 'last 7 days'],
      ['30D', 'last 30 days'],
      ['6M', 'last 6 months'],
      ['1Y', 'last year'],
    ]
    // Fake prices rise $1 a day, so each longer range ends at today's price and shows a larger change.
    let previousChange = 0
    for (const [range, description] of ranges) {
      if (range !== '7D') {
        await a.c(range)
      }
      await a.att(a.B(range), 'aria-pressed', 'true')
      const change = a.T(new RegExp(`^\\+\\d+\\.\\d{2}% · ${range.toLowerCase()}$`))
      await a.ck(
        `Check selected range ${range}`,
        change,
        a.R(
          'figure',
          new RegExp(`^Bitcoin market price, ${description}, from \\$[\\d,]+ to \\$${fakeUsdSpot().slice(1)}\\.$`),
        ),
        /Source: Your mempool server/,
      )
      const percent = Number.parseFloat((await change.first().innerText()).slice(1))
      assert.ok(percent > previousChange, `${range} change ${percent}% should exceed ${previousChange}%`)
      previousChange = percent
    }
    await a.l('Settings')
    const src = a.R('combobox', 'Price source')
    await a.seen(src)
    const mempoolAddr = `127.0.0.1:${a.state.fakes.mempoolPort}`
    await a.page.waitForFunction(
      (want) => [...document.querySelectorAll('select, [role="combobox"]')].some((el) => el.textContent.includes(want)),
      mempoolAddr,
      { timeout: 25_000 },
    )
    assert.equal((await src.innerText()).includes(mempoolAddr), true)
    await a.snap('Confirm source in Settings')
  },

  'home-summary': async (a) => {
    await a.nav('/home')
    await a.has('1.79999000 BTC', fakeUsdForBtc(1.79999), 'Last 30 Days', '+0.00000000 BTC', '$0.00', '3 tracked')
    const fig = a.R('figure', /Bitcoin balance/)
    await fig.getByRole('application').hover()
    await a.ck(
      'Hover flat balance chart',
      fig.getByText(
        /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/,
      ),
      fig.getByText('1.79999000 BTC'),
    )
    await a.l('View Portfolio')
    await a.url('/portfolio')
    await a.snap('View Portfolio')
    const rows = await a.q()
    assert.deepEqual(rows[0], { tracked: 3, total_sats: 179_999_000 })
  },

  'add-account-chooser': async (a) => {
    await a.l('Accounts')
    await a.ck('Open seeded Accounts', '1 Verified', '2 Unverified')
    await a.l('Add Account')
    await a.url('/accounts/add')
    await a.ck('Open twelve-tile chooser', 'Connect New Account')
    const tiles = [
      'Trezor',
      'COLDCARD',
      'Ledger',
      'Keystone',
      'Bitkey',
      'Multisig',
      'Coinbase',
      'Kraken',
      'Robinhood',
      'Strike',
      'Manually Sign',
      'Track Balance, ETF, or xpub',
    ]
    for (const [index, tile] of tiles.entries()) {
      const expectedHref =
        index === 5
          ? '/multisig/create'
          : index === 10
            ? '/accounts/verify/advanced'
            : index === 11
              ? '/accounts/verify/manual-type'
              : `/accounts/verify/${tile.toLowerCase()}`
      await a.att(a.L(tile), 'href', expectedHref)
    }
    const tileNames = await a.R('main').getByRole('link').allTextContents()
    assert.deepEqual(
      tileNames.map((name) => name.replace(/\s+/g, ' ').trim()),
      tiles,
    )
    await a.c('Back to Accounts')
    await a.url('/accounts')
    await a.seen(a.L(/Verify Savings/))
    await a.l('Add Account')
    await a.l('Track Balance, ETF, or xpub')
    await a.url('/accounts/verify/manual-type')
    await a.ck(
      'Track types',
      a.R('heading', 'Track Balance, ETF, or xpub'),
      'Bitcoin Holdings',
      'Bitcoin ETF Holdings',
      'xpub or Descriptor',
    )
    await a.t('xpub or Descriptor')
    await a.url('/accounts/verify/track')
    await a.ck('Open xpub tracking', a.R('heading', 'Track an xpub or Descriptor'))
    await a.back()
    await a.url('/accounts/verify/manual-type')
    await a.ck('Browser Back to choices', 'Bitcoin Holdings')
    const rows = await a.q()
    assert.equal(rows[0]?.['accounts'], 3)
  },
} satisfies Readonly<Record<string, RecipeDriverFn>>
