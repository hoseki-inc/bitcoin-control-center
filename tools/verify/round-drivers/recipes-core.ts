import assert from 'node:assert/strict'
import {
  type RecipeDriverFn,
  fakeUsd7dChange,
  fakeUsdForBtc,
  fakeUsdPlainForBtc,
  fakeUsdSpot,
  nyCreatedDateRegex,
} from './context'

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export const CORE_RECIPES = {
  onboarding: async (a) => {
    await a.nav('/')
    await a.url('/home')
    await a.ck('Open root, see introduction', 'Your Bitcoin, in one place', 'Step 1 of 5', a.B('Skip'))
    await a.c('Continue')
    await a.ck('Continue to second step', 'Step 2 of 5', 'Bring in what you already use')
    await a.c('Back')
    await a.seen('Step 1 of 5')
    for (let i = 2; i <= 5; i += 1) {
      await a.c('Continue')
      await a.ck(`Continue to step ${i}`, `Step ${i} of 5`)
    }
    await a.has(a.B('Back'), a.B('Not Now'), a.B('Add Account'))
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
    await a.l('Statements')
    await a.l('Generate Statement')
    await a.url('/statements/create')
    await a.ck('Generate on a new install', 'First, Connect an Account.', a.L('Connect Wallet'))
    await a.att(a.L('Connect Wallet'), 'href', '/accounts/add')
    assert.equal(await a.B('Generate Statement').count(), 0)
    // The date fields are type=date inputs, which have no textbox role, so look them up by label.
    assert.equal(await a.page.getByLabel('Start Date', { exact: true }).count(), 0)
    assert.equal(await a.page.getByLabel('End Date', { exact: true }).count(), 0)
    const rows = await a.q()
    assert.equal(rows[0]?.['accounts'], 0)
  },

  'app-shell': async (a) => {
    await a.nav('/')
    await a.url('/home')
    await a.has(a.L('Bitcoin Control Center'), a.L('Help'), a.L('Settings'))
    await a.att(a.L('Bitcoin Control Center'), 'href', '/home')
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
      ['/accounts/re_clmx_doesNotExist0000000', /Claim not found/],
      ['/statements/st_stmt_doesNotExist000000', /Statement not found/],
      ['/multisig/doesNotExist', 'Invalid wallet ID'],
    ]
    for (const [targetPath, expected] of cases) {
      await a.nav(targetPath)
      await a.ck(`Visit ${targetPath}`, expected)
      a.store(targetPath, await a.body())
      if (targetPath === '/no-such-page') {
        assert.equal(await a.R('banner').count(), 0)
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
    await a.ck(
      'Accounts totals and cards',
      '1.79999000 BTC',
      fakeUsdForBtc(1.79999),
      '1 Verified',
      '2 Unverified',
      'Synced',
      a.L(new RegExp(`Taproot.*0\\.05000000.*${escapeRegex(fakeUsdPlainForBtc(0.05))}.*2\\.8%`)),
      a.L(new RegExp(`Segwit.*1\\.00000000.*${escapeRegex(fakeUsdPlainForBtc(1.0))}.*55\\.6%`)),
      a.L(new RegExp(`Savings.*0\\.74999000.*${escapeRegex(fakeUsdPlainForBtc(0.74999))}.*41\\.7%`)),
    )
    await a.l('Add Account')
    await a.ck('Header Add Account', 'Connect New Account')
    await a.back()
    await a.c(/Add account/i)
    await a.ck('Dashed Add account', 'Connect New Account')
    await a.back()
    await a.l(/Verify Watch Segwit/)
    await a.ck('Open Segwit card', 'Verify Watch Segwit', '1.00000000 BTC', /Unverified/i)
    const rows = await a.q()
    const sats = rows.map((row) => Number(row['latest_sats'])).sort((x, y) => x - y)
    assert.deepEqual(sats, [5_000_000, 74_999_000, 100_000_000])
  },

  'account-detail': async (a) => {
    await a.l('Accounts')
    await a.ck('Open Accounts', '1 Verified', '2 Unverified', 'Verify Watch Segwit', 'Verify Watch Taproot')
    await a.l(/Verify Savings/)
    await a.ck(
      'Open Savings and read details',
      'Verify Savings',
      'First Connected',
      /^verified$/i,
      'Native SegWit (P2WPKH)',
      'Date Added',
      '0.74999000 BTC',
      fakeUsdForBtc(0.74999),
      a.B('Archive Account'),
    )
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
    const key = a.page.url().split('/').pop() ?? ''
    const name = a.page.getByPlaceholder('Your claim name')
    await a.c('Rename')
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
    const name = a.I('Your name')
    await a.seen(name)
    await a.val(name, '')
    await a.disabled(a.B('Save name'))
    await a.snap('Read empty name')
    await name.fill('Verify Owner')
    await a.disabled(a.B('Save name'), false)
    await a.during(async () => a.B('Save name').click(), /Name saved/i)
    await a.snap('Save name')
    const rows = await a.q()
    assert.equal(rows[0]?.['value'], 'Verify Owner')
    await a.reload()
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
    assert.equal((await src.innerText()).includes(mempoolAddr), true)
    await a.snap('Read source options and fallback state')
    for (const enabled of [true, false]) {
      await a.t('Allow fallbacks')
      await a.page.waitForFunction((want) => {
        const box = document.querySelector('input[type=checkbox]')
        return box instanceof HTMLInputElement && box.checked === want
      }, enabled)
      await a.snap(`Set fallbacks ${String(enabled)}`)
      const rows = await a.q(0, `fallbacks ${String(enabled)}`)
      assert.equal(
        rows.some((row) => row['key'] === 'price_fallbacks_enabled' && row['value'] === String(enabled)),
        true,
      )
      if (enabled) {
        await a.reload()
        await a.seen(src)
        await a.checked(cb, true)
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
    await a.ck('Inspect recent statement card', 'Period: Dec 31, 2025 - Jan 31, 2026', nyCreatedDateRegex())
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
    assert.equal(a.page.url().includes(String(rows[0]?.['id'] ?? '')), true)
  },

  'home-price-chart': async (a) => {
    await a.l('Home')
    await a.ck('Read default seven-day price', fakeUsdSpot(), fakeUsd7dChange())
    for (const range of ['7D', '30D', '6M', '1Y']) {
      if (range !== '7D') {
        await a.c(range)
      }
      await a.att(a.B(range), 'aria-pressed', 'true')
      await a.ck(`Check selected range ${range}`, new RegExp(`· ${range.toLowerCase()}`), /Source: Your mempool server/)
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
    await a.c('Back to Accounts')
    await a.url('/accounts')
    await a.l('Add Account')
    await a.l('Track Balance, ETF, or xpub')
    await a.ck('Track types', 'Bitcoin Holdings', 'Bitcoin ETF Holdings', 'xpub or Descriptor')
    await a.t('xpub or Descriptor')
    await a.ck('Open xpub tracking', 'Track an xpub or Descriptor')
    await a.back()
    await a.ck('Browser Back to choices', 'Bitcoin Holdings')
    const rows = await a.q()
    assert.equal(rows[0]?.['accounts'], 3)
  },
} satisfies Readonly<Record<string, RecipeDriverFn>>
