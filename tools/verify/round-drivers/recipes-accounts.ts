import assert from 'node:assert/strict'
import { ETF_CONFIGS, computeBtcPerShare, computeHoldingBtcSats } from '@hoseki/packages/etfs/holdings'
import {
  type RecipeDriverApi,
  type RecipeDriverFn,
  fakeUsdForBtc,
  nyDateOffset,
  portfolioAllTimeMonthlyAvg,
  portfolioOneYearChangeRegex,
} from './context'

function extractRecipeKey(a: RecipeDriverApi, label: string, pattern = /xpub[A-Za-z0-9]{95,}/): string {
  const line = a.recipeText.split('\n').find((entry) => entry.startsWith(`- **${label}**`))
  const match = line === undefined ? null : pattern.exec(line)
  if (match === null) {
    throw new Error(`Missing fixture key for "${label}" in ${a.recipeId}`)
  }
  return match[0]
}

async function openAddGroup(a: RecipeDriverApi, name: string): Promise<void> {
  await a.l('Accounts')
  await a.l('Add Account')
  await a.l(name)
}

async function trackWallet(
  a: RecipeDriverApi,
  displayName: string,
  keyText: string,
  scriptType: string,
  advanced = false,
  toastMarker?: string | RegExp,
): Promise<void> {
  await a.nav(advanced ? '/accounts/verify/advanced' : '/accounts/verify/track')
  await a.I(/^Display name/i).fill(displayName)
  await a.I(advanced ? /Account descriptor or extended public key/i : 'xpub or Descriptor').fill(keyText)
  await a.t(scriptType)
  await a.snap(`Set name and script type ${displayName}`)
  const submitLabel = advanced ? 'Add Account' : 'Track Wallet'
  if (toastMarker !== undefined) {
    await a.during(async () => a.B(submitLabel).click(), toastMarker)
  } else {
    await a.c(submitLabel)
  }
}

/** Waits for the value printed after a label on the account page, such as `Status` then `unverified`. */
async function detail(a: RecipeDriverApi, label: string, value: string): Promise<void> {
  const next = a.page.getByText(label, { exact: true }).locator('xpath=following::p[1]')
  await a.seen(next.filter({ hasText: new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }))
}

async function clickLastButton(a: RecipeDriverApi, name: string): Promise<void> {
  await a.page.getByRole('button', { name, exact: true }).last().click()
}

export const ACCOUNTS_RECIPES = {
  'accounts-archive': async (a) => {
    const key = extractRecipeKey(a, 'Track a wallet')
    await trackWallet(a, 'Verify Archive Me', key, 'Nested SegWit (P2SH)')
    // The track form already shows 0.10000000 BTC, so wait for the account page before reading its ID.
    await a.url(/^\/accounts\/re_[^/]+$/)
    await a.ck('Track funded wallet', '0.10000000 BTC')
    const accountId = a.page.url().split('/').pop() ?? ''
    assert.match(accountId, /^re_/)
    const snapSql = (a.queries[1] ?? '').replace('<id>', accountId)
    const snapshots = async (label: string): Promise<number> =>
      Number((await a.q(1, label, snapSql))[0]?.['snapshots'] ?? Number.NaN)
    // Scans add rows, so compare the rows themselves: every one recorded before archiving must survive.
    const history = async (label: string): Promise<string[]> =>
      (
        await a.q(
          1,
          label,
          `SELECT timestamp, balance_sats FROM balance_snapshots WHERE account_id = '${accountId}' ORDER BY timestamp`,
        )
      ).map((row) => `${String(row['timestamp'])} ${String(row['balance_sats'])}`)
    const missing = async (label: string, kept: readonly string[]): Promise<string[]> => {
      const now = new Set(await history(label))
      return kept.filter((row) => !now.has(row))
    }
    await a.pollEqual(async () => (await snapshots('snapshots tracked')) > 0, true)
    const trackedHistory = await history('history tracked')
    await a.c('Archive Account')
    await a.ck(
      'Read funded archive warning',
      a.R('dialog', 'Archive Account?'),
      /This wallet still holds 0\.10000000 BTC\. Archiving stops live balance tracking/,
      /historical data up to now will be preserved/,
      /stops tracking Verify Archive Me but keeps its history/,
    )
    await a.disabled(a.B('Archive'), false)
    await a.during(async () => a.B('Archive').click(), "'Verify Archive Me' archived")
    await a.url('/accounts')
    await a.ck('Archive funded account', '1.79999000 BTC', /Archived \(1\)/)
    // The warning promises history up to now is kept.
    assert.deepEqual(await missing('history archived', trackedHistory), [], 'Archiving dropped balance history')
    await a.c(/Archived \(1\)/)
    await a.ck('Expand Archived', 'Verify Archive Me', a.B('Delete Permanently'), a.B('Restore'))
    await a.during(async () => a.B('Restore').click(), 'Account restored')
    await a.ck(
      'Restore funded wallet',
      '1.89999000 BTC',
      '3 Unverified',
      a.L(/^unverified Verify Archive Me 0\.10000000 BTC/),
    )
    await a.gone(a.B(/^Archived \(/))
    assert.deepEqual(await missing('history restored', trackedHistory), [], 'Restoring lost balance history')
    await a.l(/Verify Archive Me/)
    await a.c('Archive Account')
    await a.c('Archive')
    await a.url('/accounts')
    await trackWallet(a, 'Verify Archive Again', key, 'Nested SegWit (P2SH)', true, /This account is archived/)
    await a.url('/accounts#archived')
    await a.ck('Existing archived wallet redirects', 'Verify Archive Me')
    const archived = await a.q(0, 'archived')
    assert.deepEqual(
      archived.map((row) => [row['display_name'], row['archived']]),
      [
        ['Verify Savings', 0],
        ['Verify Watch Segwit', 0],
        ['Verify Watch Taproot', 0],
        ['Verify Archive Me', 1],
      ],
    )
    await a.c('Delete Permanently')
    await a.ck(
      'Read permanent deletion confirmation',
      a.R('dialog', 'Delete Account Permanently?'),
      /removes Verify Archive Me and all balance history for this account\. This cannot be undone\./,
    )
    await a.during(async () => clickLastButton(a, 'Delete Permanently'), "'Verify Archive Me' account deleted")
    await a.url('/accounts')
    await a.ck('Confirm deletion', '1.79999000 BTC', '2 Unverified')
    await a.gone(a.B(/^Archived \(/))
    assert.deepEqual(
      (await a.q(0, 'after')).map((row) => row['display_name']),
      ['Verify Savings', 'Verify Watch Segwit', 'Verify Watch Taproot'],
    )
    assert.equal(await snapshots('snapshots'), 0)
  },

  'accounts-archive-offline': async (a) => {
    await a.fault('electrum', 'down')
    await trackWallet(a, 'Verify Archive Offline', extractRecipeKey(a, 'Track a wallet'), 'Legacy (P2PKH)')
    await a.ck('Track wallet with Electrum offline', /^n\/a$/i)
    await a.l('Accounts')
    await a.ck('Read offline Accounts', /Can.t reach Electrum/)
    await a.l(/Verify Archive Offline/)
    await a.c('Archive Account')
    await a.ck(
      'Refuse archive without fresh balance',
      a.R('dialog', 'Archive Account?'),
      "We could not determine this account's current balance. Archive is disabled; refresh and try again.",
    )
    await a.disabled(a.B('Archive'))
    await a.c('Cancel')
    const row = (await a.q())[0]
    assert.ok(row !== undefined)
    assert.equal(row['deleted_at'], null)
    assert.equal(row['snapshots'], 0)
    await a.fault('electrum', 'ok')
    await a.sleep(62_000)
    await a.reload()
    await a.ck('Reload after Electrum recovery', '0.00000000 BTC')
    await a.c('Archive Account')
    await a.disabled(a.B('Archive'), false)
    await a.c('Archive')
    await a.url('/accounts')
    await a.c(/Archived \(1\)/)
    await a.c('Delete Permanently')
    await a.during(async () => clickLastButton(a, 'Delete Permanently'), /account deleted/i)
    await a.ck('Delete recovered wallet', '1.79999000 BTC', '2 Unverified')
    await a.gone(a.B(/^Archived \(/))
  },

  'pending-claim-resume': async (a) => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ['Verify Pending Abandon', 'Make the first'],
      ['Verify Pending Archive', 'Make the second'],
    ]
    for (const [name, label] of pairs) {
      await openAddGroup(a, 'Manually Sign')
      await a.I(/Display name/i).fill(name)
      await a.I(/Account descriptor or extended public key/i).fill(extractRecipeKey(a, label))
      await a.t('Native SegWit (P2WPKH)')
      await a.c('Add Account')
      await a.url(/\/signing$/)
      await a.snap(`Start unsigned claim ${name}`)
    }
    await a.l('Accounts')
    await a.ck(
      'Two pending cards',
      '2 Pending',
      a.L(/^pending Verify Pending Abandon 0\.00000000 BTC/),
      a.L(/^pending Verify Pending Archive 0\.00000000 BTC/),
    )
    await a.l(/Verify Pending Abandon/)
    await a.url(/^\/accounts\/re_[^/]+$/)
    const claimUrl = new URL(a.page.url()).pathname
    await a.ck('Open pending claim', 'Continue Verification?', a.B('Abandon'), a.B('Continue'))
    await a.c('Continue')
    await a.url(`${claimUrl}/signing`)
    await a.ck('Resume signing', 'Address', 'Message', 'Signature')
    await a.back()
    await a.seen('Continue Verification?')
    await a.c('Abandon')
    await a.ck(
      'Read abandonment confirmation',
      a.R('dialog', 'Abandon Account Setup?'),
      /removes Verify Pending Abandon and all captured balance history for this unfinished verification setup\. This cannot be undone\./,
    )
    await a.during(async () => clickLastButton(a, 'Abandon'), "'Verify Pending Abandon' setup abandoned")
    await a.url('/accounts')
    await a.ck('Abandon first claim', '1 Pending')
    await a.gone(a.L(/Verify Pending Abandon/))
    await a.l(/Verify Pending Archive/)
    await a.c('Archive Account')
    await a.c('Archive')
    await a.ck('Archive remaining claim', /Archived \(1\)/)
    await a.gone(a.L(/^pending Verify Pending Archive/))
    await a.gone(/^\d+ Pending$/)
    await a.c(/Archived \(1\)/)
    await a.ck('See archived pending claim', 'Verify Pending Archive')
    // add-track-xpub's Verify Pending Track may share the run; the recipe allows it.
    const rows = (await a.q()).filter((row) => row['display_name'] !== 'Verify Pending Track')
    assert.deepEqual(rows, [{ display_name: 'Verify Pending Archive', status: 'pending', archived: 1 }])
  },

  'add-track-xpub': async (a) => {
    await openAddGroup(a, 'Track Balance, ETF, or xpub')
    await a.t('xpub or Descriptor')
    await a.url('/accounts/verify/track')
    await a.ck('Open tracking form', a.B('Track Wallet'))
    await a.disabled(a.B('Track Wallet'))
    const name = a.I('Display Name')
    const raw = a.I('xpub or Descriptor')
    await name.fill('Verify Track Legacy')
    for (const badInput of ['not-a-key', extractRecipeKey(a, 'Private key', /xprv[A-Za-z0-9]{95,}/)]) {
      await raw.fill(badInput)
      await a.ck('Reject invalid or disallowed fixture', /Enter an xpub, or a single-sig or multisig descriptor/)
      await a.disabled(a.B('Track Wallet'))
    }
    await raw.fill(extractRecipeKey(a, 'Multisig hint', /wsh\(sortedmulti.*?#asdthwfj/))
    await a.ck('Recognize multisig', 'Multisig, 2 of 3')
    await a.disabled(a.B('Track Wallet'), false)
    await raw.fill(extractRecipeKey(a, 'Plain xpub'))
    const scripts = ['Legacy (P2PKH)', 'Nested SegWit (P2SH)', 'Native SegWit (P2WPKH)', 'Taproot (P2TR)']
    await a.has(...scripts, '1…', '3…', 'bc1q…', 'bc1p…')
    await a.pollEqual(async () => a.T('0 BTC').count(), 4, 30_000)
    for (const script of scripts) {
      await a.checked(a.R('radio', script), false)
    }
    assert.equal(await a.T(/^Single-sig,/).count(), 0)
    await a.disabled(a.B('Track Wallet'))
    await a.t('Native SegWit (P2WPKH)')
    await a.ck('Select native script', 'Single-sig, Native SegWit (P2WPKH)')
    await a.disabled(a.B('Track Wallet'), false)
    await a.t('Legacy (P2PKH)')
    await a.ck('Select legacy script', 'Single-sig, Legacy (P2PKH)')
    await a.during(async () => a.B('Track Wallet').click(), 'Wallet added')
    await a.url(/^\/accounts\/re_[^/]+$/)
    await a.ck('Track legacy zero-balance wallet', a.L('Verify Track Legacy'), '0.00000000 BTC')
    await detail(a, 'Status', 'unverified')
    await detail(a, 'Script Type', 'Legacy (P2PKH)')
    await trackWallet(
      a,
      'Verify Duplicate',
      extractRecipeKey(a, 'Track an existing wallet'),
      'Native SegWit (P2WPKH)',
      false,
      /already in Control Center/,
    )
    await a.ck('Reuse existing wallet', 'Verify Watch Segwit', '1.00000000 BTC')
    await openAddGroup(a, 'Manually Sign')
    const pendingKey = extractRecipeKey(a, 'Make a pending account')
    await a.I(/Display name/i).fill('Verify Pending Track')
    const keyInput = a.I(/Account descriptor or extended public key/i)
    await keyInput.fill(`wpkh(${pendingKey}/2/*)`)
    await a.ck('Reject unsupported single-sig key path', /Invalid input, please enter a valid xPub\/yPub\/zPub key/)
    await a.disabled(a.B('Add Account'))
    await keyInput.fill(`wpkh(${pendingKey}/<0;1>/*)`)
    await a.disabled(a.B('Add Account'), false)
    await keyInput.fill(pendingKey)
    await a.t('Nested SegWit (P2SH)')
    await a.c('Add Account')
    await a.url(/\/signing$/)
    await a.l('Accounts')
    await a.ck('Pending wallet listed', '1 Pending', a.L(/^pending Verify Pending Track/))
    await trackWallet(
      a,
      'Verify Pending Tracked',
      pendingKey,
      'Nested SegWit (P2SH)',
      false,
      /already in Control Center/,
    )
    await a.ck('Track existing pending wallet', a.L('Verify Pending Track'), '0.10000000 BTC')
    await detail(a, 'Status', 'unverified')
    await detail(a, 'Amount', '0.10000000 BTC')
    await detail(a, 'Script Type', 'Nested SegWit (P2SH)')
    await a.l('Accounts')
    await a.ck(
      'Check distinct cards',
      a.L(/^unverified Verify Track Legacy 0\.00000000 BTC/),
      a.L(/^unverified Verify Pending Track 0\.10000000 BTC/),
    )
    assert.equal(await a.T(/^\d+ Pending$/).count(), 0)
    assert.equal(await a.L(/Verify Watch Segwit/).count(), 1)
    await a.nav('/accounts/verify/track')
    await a.I('Display Name').fill('Verify Branchless Reject')
    const branchlessRejectInputs = [
      `wpkh([73c5da0a/84'/0'/0']${extractRecipeKey(a, 'Private key', /xprv[A-Za-z0-9]{95,}/)})`,
      `wpkh([73c5da0a/84'/0'/0']${extractRecipeKey(a, 'Track an existing wallet')}/`,
    ]
    for (const badBranchless of branchlessRejectInputs) {
      await a.I('xpub or Descriptor').fill(badBranchless)
      await a.ck('Reject invalid branchless descriptor', /Enter an xpub, or a single-sig or multisig descriptor/)
      await a.disabled(a.B('Track Wallet'))
    }
    const existingBranchlessChecks: ReadonlyArray<readonly [string, string, string]> = [
      [`pkh([73c5da0a/44'/0'/0']${extractRecipeKey(a, 'Plain xpub')})`, 'Verify Track Legacy', '0.00000000 BTC'],
      [`sh(wpkh([73c5da0a/49'/0'/0']${pendingKey}))`, 'Verify Pending Track', '0.10000000 BTC'],
      [
        `wpkh([73c5da0a/84'/0'/0']${extractRecipeKey(a, 'Track an existing wallet')})`,
        'Verify Watch Segwit',
        '1.00000000 BTC',
      ],
      [
        extractRecipeKey(a, 'Branchless BlueWallet descriptors', /tr\(\[73c5da0a\/86'\/0'\/0'\]xpub[A-Za-z0-9]{95,}\)/),
        'Verify Watch Taproot',
        '0.05000000 BTC',
      ],
    ]
    for (const [descriptor, existingName, expectedBalance] of existingBranchlessChecks) {
      await a.nav('/accounts/verify/track')
      await a.I('Display Name').fill('Verify Branchless Duplicate')
      await a.I('xpub or Descriptor').fill(descriptor)
      await a.during(async () => a.B('Track Wallet').click(), /already in Control Center/)
      await a.ck(`Reuse existing via branchless ${existingName}`, existingName, expectedBalance)
    }
    assert.equal((await a.q(0, 'before-manual-branchless')).length, 5)
    const abandonWpkh = extractRecipeKey(
      a,
      'Branchless BlueWallet descriptors',
      /wpkh\(\[73c5da0a\/84'\/0'\/0'\]xpub6Cat[A-Za-z0-9]{90,}\)/,
    )
    await a.nav('/accounts/verify/advanced')
    await a.I(/Display name/i).fill('Verify BlueWallet Branchless')
    await a.I(/Account descriptor or extended public key/i).fill(abandonWpkh)
    await a.disabled(a.B('Add Account'), false)
    await a.c('Add Account')
    await a.url(/\/signing$/)
    const rows = await a.q()
    assert.deepEqual(
      rows.map((row) => [row['display_name'], row['status'], row['deleted_at']]),
      [
        ['Verify Savings', 'verified', null],
        ['Verify Watch Segwit', 'unverified', null],
        ['Verify Watch Taproot', 'unverified', null],
        ['Verify Track Legacy', 'unverified', null],
        ['Verify Pending Track', 'unverified', null],
        ['Verify BlueWallet Branchless', 'pending', null],
      ],
    )
    assert.match(
      String(rows[5]?.['descriptor']),
      /^wpkh\(xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V\/<0;1>\/\*\)/,
    )
  },

  'add-bitkey': async (a) => {
    const keys = [...a.recipeText.matchAll(/^- K[123] `([^`]+)`/gm)].map((match) => match[1] ?? '')
    assert.equal(keys.length, 3)
    const makeLine = (ks: readonly string[], branch: number): string =>
      `wsh(sortedmulti(2,${ks.map((item) => `${item}/${branch}/*`).join(',')}))`
    const ext = `External: ${makeLine(keys, 0)}`
    const complete = `${ext}\n\nInternal: ${makeLine(keys, 1)}`
    const expectStep = async (want: string): Promise<void> => {
      await a.page.waitForURL((u) => u.searchParams.get('step') === want)
    }
    const unverifiedNote = /^Bitkey doesn’t support proving ownership of its individual keys/
    await openAddGroup(a, 'Bitkey')
    await a.ck(
      'Open Bitkey introduction',
      a.R('heading', 'Connect Your Bitkey'),
      a.T('Unverified'),
      unverifiedNote,
      a.B('Back'),
      a.B('Next'),
    )
    for (const step of [1, 2, 3, 4]) {
      await a.c('Next')
      await a.page.waitForURL((u) => u.searchParams.get('step') === `export-${step}`)
      await a.snap(`Guide step ${step}`)
    }
    await a.c('Back')
    await a.page.waitForURL((u) => u.searchParams.get('step') === 'export-3')
    await a.c('Next')
    await a.page.waitForURL((u) => u.searchParams.get('step') === 'export-4')
    await a.reload()
    await a.ck('Reload guide', 'Send It to This Device')
    await a.c('Next')
    await expectStep('import')
    await a.ck('Open Bitkey import', a.R('heading', 'Add Your Wallet Descriptor'), a.B('Continue'))
    const input = a.I('Wallet descriptor')
    const invalidExports: ReadonlyArray<readonly [string, string]> = [
      [ext, 'Paste everything the Bitkey app exported: both the “External:” and the “Internal:” line.'],
      [
        `${ext}\n\nInternal: ${makeLine([keys[0] ?? '', keys[1] ?? '', keys[0] ?? ''], 1)}`,
        'The External and Internal descriptors don’t match. Export the descriptor again.',
      ],
      [
        complete.replaceAll('sortedmulti(2,', 'sortedmulti(1,'),
        'Bitkey wallets are 2-of-3 multisig, but this descriptor describes a different wallet.',
      ],
    ]
    for (const [data, expected] of invalidExports) {
      await input.fill(data)
      await a.c('Continue')
      await a.ck('Reject invalid Bitkey export', expected)
      assert.equal(new URL(a.page.url()).searchParams.get('step'), 'import')
    }
    await input.fill(complete)
    await a.c('Continue')
    await expectStep('confirm')
    await a.ck(
      'Recognize full export',
      a.R('heading', 'We Found Your Bitkey'),
      'Phone key',
      'Hardware key',
      'Block key',
      unverifiedNote,
    )
    await a.val(a.I('Name'), 'Bitkey')
    await a.I('Name').fill('')
    await a.disabled(a.B('Add Bitkey'))
    await a.ck('Require name', /Give this account a name/)
    await a.I('Name').fill('a'.repeat(256))
    await a.ck('Enforce name length', /Keep the name under 255 characters/)
    await a.disabled(a.B('Add Bitkey'))
    await a.I('Name').fill('Verify Bitkey')
    await a.gone(/Give this account a name|Keep the name under 255 characters/)
    await a.disabled(a.B('Add Bitkey'), false)
    assert.equal((await a.q()).length, 0)
    await a.c('Add Bitkey')
    await expectStep('done')
    await a.ck('Connect Bitkey', 'Bitkey Connected!', '0.00000000', '$0.00', /^unverified$/i)
    await a.c('View Bitkey')
    await a.url(/^\/accounts\/re_[^/]+$/)
    await a.ck(
      'Open Bitkey account',
      a.L('Verify Bitkey'),
      a.R('heading', /^Phone key/),
      a.R('heading', /^Hardware key/),
      a.R('heading', /^Block key/),
      a.B('Archive Account'),
      a.B('Rename'),
    )
    await detail(a, 'Status', 'unverified')
    await detail(a, 'Claim Type', 'Bitkey')
    await detail(a, 'Quorum', '2 of 3')
    assert.equal(await a.B(/^(Verify|Prove|Continue)/).count(), 0)
    const existingAccountPath = new URL(a.page.url()).pathname
    assert.match(existingAccountPath, /^\/accounts\/[^/]+$/)
    await a.nav('/accounts/verify/bitkey?step=import')
    await a.val(input, '')
    await input.fill(complete)
    await a.c('Continue')
    await a.during(async () => a.B('Add Bitkey').click(), /This Bitkey is already connected/)
    await a.url(existingAccountPath)
    await a.ck('Recognize duplicate', 'Verify Bitkey')
    await a.l('Accounts')
    await a.ck('One watch-only Bitkey card', a.L(/^unverified bitkey wallet Verify Bitkey 0\.00000000 BTC /))
    assert.equal(await a.L(/Verify Bitkey/).count(), 1)
    const rows = await a.q()
    assert.equal(rows.length, 1)
    const first = rows[0]
    assert.ok(first !== undefined)
    assert.equal(first['status'], 'unverified')
    assert.equal(first['keys'], 3)
    assert.equal(first['wallet'], 'bitkey')
  },

  'multisig-create': async (a) => {
    const descMatch = /wsh\(sortedmulti.*?#asdthwfj/.exec(a.recipeText)
    assert.ok(descMatch !== null)
    const descriptor = descMatch[0]
    const enter = async (repeat: boolean, toastMarker?: string | RegExp): Promise<void> => {
      await a.c('Next')
      await a.ck(
        'Open descriptor upload',
        /Upload Your Multisig Descriptor/,
        a.B('Drag the file here, or paste your descriptor manually below'),
      )
      await a.t(/Paste Your Multisig Descriptor/)
      const input = a.R('textbox').first()
      if (!repeat) {
        await input.fill('not-a-descriptor')
        await a.ck('Reject invalid descriptor', /Invalid descriptor: Empty multi script type/)
        await a.disabled(a.B('Verify Descriptor'))
        const badPathDescriptor = descriptor.replace(/#[^#]+$/, '').replace('/<0;1>/*', '/2/*')
        await input.fill(badPathDescriptor)
        await a.ck('Reject unsupported descriptor key path', /Invalid descriptor: Unsupported key path/)
        await a.disabled(a.B('Verify Descriptor'))
      }
      await input.fill(descriptor)
      await a.c('Verify Descriptor')
      await a.ck('Detect two of three', /detected a 2 of 3 Multisig Wallet/i)
      const name = a.page.getByPlaceholder('Multisig claim name')
      if (!repeat) {
        await a.val(name, '')
        await a.disabled(a.B('Next'))
        await name.fill('a'.repeat(255))
        await a.disabled(a.B('Next'), false)
        await name.fill('a'.repeat(256))
        await a.ck('Validate name length', /Name exceeds limit of 255 characters/)
        await a.disabled(a.B('Next'))
      }
      await name.fill(repeat ? 'Verify Multisig Again' : 'Verify Multisig')
      if (toastMarker !== undefined) {
        await a.during(async () => a.B('Next').click(), toastMarker)
      } else {
        await a.c('Next')
      }
    }
    await openAddGroup(a, 'Multisig')
    await a.url('/multisig/create')
    await a.ck('Open multisig introduction', 'Connect Your Multisig Wallet', a.L('Back'), a.B('Next'))
    await a.att(a.L('Back'), 'href', '/accounts')
    await enter(false)
    await a.url(/^\/multisig\/[^/]+$/)
    await a.ck(
      'Open signer hub',
      a.R('heading', 'Verify Multisig'),
      a.B('Key Key pending'),
      'You only need to sign with 2 of your 3 keys to complete verification.',
      /2 of 3 multisig wallet/i,
      'Select a Signing Device',
      'Trezor',
      'Ledger',
      'COLDCARD',
      'Keystone',
    )
    assert.equal(await a.B(/^Key\b/).count(), 3)
    const multisigPath = new URL(a.page.url()).pathname
    await a.nav('/multisig/create')
    await enter(true)
    await a.url(multisigPath)
    await a.ck('Reuse existing wallet', 'Verify Multisig Again')
    const seeded = [
      ['Verify Savings', 'verified'],
      ['Verify Watch Segwit', 'unverified'],
      ['Verify Watch Taproot', 'unverified'],
    ]
    assert.deepEqual(
      (await a.q(0, 'reuse')).map((row) => [row['display_name'], row['status']]),
      [...seeded, ['Verify Multisig Again', 'pending']],
    )
    await a.c('Archive Account')
    await a.c('Archive')
    await a.url('/accounts')
    await a.nav('/multisig/create')
    await enter(true, 'Restore it from Archived accounts before reconnecting.')
    await a.url('/accounts#archived')
    await a.ck('Reject archived duplicate', 'Verify Multisig Again', a.B('Restore'))
    await a.c('Restore')
    await a.att(a.L(/Verify Multisig Again/), 'href', multisigPath)
    await a.l(/Verify Multisig Again/)
    await a.c('Abandon')
    await a.ck(
      'Confirm abandonment',
      a.R('dialog', 'Abandon Account Setup?'),
      /removes Verify Multisig Again and all captured balance history.*This cannot be undone\./,
    )
    await a.during(async () => clickLastButton(a, 'Abandon'), "'Verify Multisig Again' setup abandoned")
    await a.url('/accounts')
    await a.ck('Return to baseline', '1.79999000 BTC')
    assert.deepEqual(
      (await a.q(0, 'abandoned')).map((row) => [row['display_name'], row['status']]),
      seeded,
    )
  },

  'add-manual-holding': async (a) => {
    await openAddGroup(a, 'Track Balance, ETF, or xpub')
    await a.t('Bitcoin Holdings')
    const field = (label: string) => a.page.getByLabel(label, { exact: true })
    await a.ck(
      'Open manual holding form',
      a.R('heading', 'Add Manual Holding'),
      field('Display Name'),
      field('Balance (BTC)'),
      field('As of Date'),
    )
    await a.val(field('As of Date'), nyDateOffset(0))
    await a.disabled(a.B('Add Holding'))
    await field('Display Name').fill('Verify Cold Storage')
    await a.disabled(a.B('Add Holding'))
    const addBefore = await a.q(0, 'before invalid add')
    const addSnapshotsBefore = await a.q(1, 'before invalid add snapshots')
    for (const invalid of ['-0.5', '1e25', 'abc', '0.123456789']) {
      await field('Balance (BTC)').fill(invalid)
      await a.att(field('Balance (BTC)'), 'aria-invalid', 'true')
      await a.disabled(a.B('Add Holding'))
    }
    assert.deepEqual(await a.q(0, 'after invalid add'), addBefore)
    assert.deepEqual(await a.q(1, 'after invalid add snapshots'), addSnapshotsBefore)
    await field('Balance (BTC)').fill('0')
    await a.disabled(a.B('Add Holding'), false)
    await field('Balance (BTC)').fill('0.5')
    await a.disabled(a.B('Add Holding'), false)
    await field('As of Date').fill('')
    await a.disabled(a.B('Add Holding'))
    await a.snap('Require holding date')
    await field('As of Date').fill('2026-03-01')
    await a.disabled(a.B('Add Holding'), false)
    await a.c('Add Holding')
    await a.ck('Save initial half bitcoin', 'Holdings Added!', '0.50000000')
    await a.c('View Holdings')
    await a.url(/^\/accounts\/manual\/[^/]+$/)
    await a.ck('View recorded holding', '0.50000000 BTC', 'March 1st, 2026')
    await detail(a, 'Balance', '0.50000000 BTC')
    await detail(a, 'Status', 'Unverified')
    await detail(a, 'Balance As Of', 'March 1st, 2026')
    const updateBefore = await a.q(0, 'before invalid update')
    const updateSnapshotsBefore = await a.q(1, 'before invalid update snapshots')
    for (const invalid of ['-0.5', '1e25', '21000001']) {
      await field('New Balance (BTC)').fill(invalid)
      await a.att(field('New Balance (BTC)'), 'aria-invalid', 'true')
      await a.disabled(a.B('Update'))
    }
    assert.deepEqual(await a.q(0, 'after invalid update'), updateBefore)
    assert.deepEqual(await a.q(1, 'after invalid update snapshots'), updateSnapshotsBefore)
    await field('New Balance (BTC)').fill('0.6')
    await field('As of Date').fill('')
    await a.disabled(a.B('Update'))
    await a.snap('Require updated balance date')
    await field('As of Date').fill('2026-04-01')
    await a.during(async () => a.B('Update').click(), /Balance updated/)
    await a.ck('Update balance', '0.60000000 BTC', 'April 1st, 2026')
    await detail(a, 'Balance', '0.60000000 BTC')
    await detail(a, 'Balance As Of', 'April 1st, 2026')
    const txBefore = await a.q(0, 'before invalid tx')
    const txSnapshotsBefore = await a.q(1, 'before invalid tx snapshots')
    await a.t('Add this amount to balance')
    await field('Type').selectOption('sell')
    await field('Amount (BTC)').fill('-0.5')
    await a.att(field('Amount (BTC)'), 'aria-invalid', 'true')
    await a.disabled(a.B('Add'))
    await a.snap('Reject negative sell')
    await field('Type').selectOption('buy')
    for (const invalid of ['-0.5', '0', '1e25', 'abc']) {
      await field('Amount (BTC)').fill(invalid)
      await a.att(field('Amount (BTC)'), 'aria-invalid', 'true')
      await a.disabled(a.B('Add'))
      if (invalid === '1e25') {
        await a.snap('Reject overflow amount')
      }
    }
    await detail(a, 'Balance', '0.60000000 BTC')
    assert.equal(await a.R('table').count(), 0)
    assert.deepEqual(await a.q(0, 'after invalid tx'), txBefore)
    assert.deepEqual(await a.q(1, 'after invalid tx snapshots'), txSnapshotsBefore)
    await a.t('Add this amount to balance')
    await field('Amount (BTC)').fill('1')
    await field('Date').fill('')
    await a.disabled(a.B('Add'))
    await a.snap('Require transaction date')
    await field('Date').fill('2026-04-10')
    await a.disabled(a.B('Add'), false)
    await a.c('Add')
    await a.ck(
      'Reject excessive total',
      'Transaction total would exceed the current balance. Check "Add this amount to balance" or update the balance first.',
    )
    assert.equal(await a.R('table').count(), 0)
    await field('Type').selectOption('sell')
    await field('Amount (BTC)').fill('0.8')
    await a.t('Add this amount to balance')
    await a.c('Add')
    await a.ck(
      'Reject oversell',
      'This would take the balance below zero. Update the balance first, then log the sell.',
    )
    await detail(a, 'Balance', '0.60000000 BTC')
    assert.equal(await a.R('table').count(), 0)
    await field('Type').selectOption('buy')
    await field('Amount (BTC)').fill('0.2')
    await field('Note (optional)').fill('Verify buy')
    await a.during(async () => a.B('Add').click(), 'Transaction added')
    await a.ck('Record buy', a.R('row', 'Buy 0.20000000 Apr 10, 2026 Verify buy Delete'))
    await detail(a, 'Balance', '0.80000000 BTC')
    await detail(a, 'Balance As Of', 'April 10th, 2026')
    assert.equal(await a.R('rowgroup').nth(1).getByRole('row').count(), 1)
    await field('New Balance (BTC)').fill('0.1')
    await field('As of Date').fill('2026-04-20')
    await a.c('Update')
    await a.ck(
      'Reject balance below net transactions',
      'Balance cannot be less than net transaction total (20000000 sats)',
    )
    await detail(a, 'Balance', '0.80000000 BTC')
    await a.c('Delete')
    await a.ck('Confirm transaction deletion', a.R('dialog', 'Delete this transaction?'))
    const subtract = a.R('checkbox', 'Subtract 0.2 BTC from the balance')
    await a.checked(subtract, false)
    await a.t(/Subtract 0\.2 BTC from the balance/)
    await a.checked(subtract, true)
    await a.during(async () => clickLastButton(a, 'Delete'), 'Transaction deleted')
    await a.gone(a.R('table'))
    await detail(a, 'Balance', '0.60000000 BTC')
    await a.snap('Delete buy and subtract amount')
    await a.l('Accounts')
    await a.ck('Inspect manual account card', a.L(/^Unverified Verify Cold Storage 0\.60000000 BTC /))
    await a.l(/Verify Cold Storage/)
    const before = await a.q(0, 'before removal')
    assert.equal(before.length, 1)
    assert.equal(Number(before[0]?.['balance_sats']), 60_000_000)
    assert.equal(before[0]?.['transactions'], 0)
    await a.c('Remove Account')
    await a.ck(
      'Confirm account removal',
      a.R('dialog', 'Remove Verify Cold Storage?'),
      /its balance history and transactions will be deleted/,
    )
    await a.c('Remove')
    await a.url('/accounts')
    await a.gone(a.L(/Verify Cold Storage/))
    await a.snap('Account removed')
    assert.equal((await a.q(0, 'removed')).length, 0)
  },

  'add-etf-holding': async (a) => {
    const now = new Date()
    const sats = (ticker: keyof typeof ETF_CONFIGS, count: number): number =>
      Number(computeHoldingBtcSats(ETF_CONFIGS[ticker], count, now))
    const fmt = (value: number): string => (value / 1e8).toFixed(8)
    const ibit = sats('IBIT', 100)
    const fbtc = sats('FBTC', 50)
    const gbtc = sats('GBTC', 10)
    const aBtc = fmt(ibit)
    const bBtc = fmt(ibit + fbtc)
    const cBtc = fmt(ibit + fbtc + gbtc)
    const dBtc = fmt(ibit + gbtc)
    // The page prints the per-share rate itself; dividing the rounded total by shares can be off by a sat.
    const perShare = (ticker: keyof typeof ETF_CONFIGS): string =>
      computeBtcPerShare(ETF_CONFIGS[ticker], now).toFixed(8)
    a.store('expected', { A: aBtc, B: bBtc, C: cBtc, D: dBtc })
    await openAddGroup(a, 'Track Balance, ETF, or xpub')
    await a.t('Bitcoin ETF Holdings')
    const shares = a.page.getByLabel('Shares', { exact: true })
    const date = a.page.getByLabel('Date Purchased', { exact: true })
    const etf = a.page.getByLabel('ETF', { exact: true })
    await a.ck('Open ETF form', a.R('heading', 'Add Bitcoin ETF Holdings'), a.I('Display Name'), shares, date)
    await a.val(etf, 'IBIT')
    assert.equal(await etf.locator('option:checked').innerText(), 'IBIT — iShares Bitcoin Trust')
    await a.disabled(a.B('Add ETF Holdings'))
    await a.I('Display Name').fill('Verify Brokerage')
    await shares.fill('0')
    await a.disabled(a.B('Add ETF Holdings'))
    assert.equal(await a.T('Estimated BTC Total').count(), 0)
    await a.snap('Reject zero shares')
    await shares.fill('100')
    await a.ck('Estimate IBIT', 'Estimated BTC Total', a.T(new RegExp(`^${aBtc}`)))
    await a.disabled(a.B('Add ETF Holdings'), false)
    await date.fill(nyDateOffset(60))
    await a.disabled(a.B('Add ETF Holdings'))
    await a.snap('Reject future purchase date')
    await date.fill('2026-01-15')
    await a.disabled(a.B('Add ETF Holdings'), false)
    await a.c(/Add Another ETF/i)
    await a.has(a.B('Remove holding 1'), a.B('Remove holding 2'))
    await a.c(/Add Another ETF/i)
    await a.c('Remove holding 3')
    await a.pollEqual(async () => etf.count(), 2)
    await etf.nth(1).selectOption('FBTC')
    await shares.nth(1).fill('50')
    await a.ck('Estimate two ETFs', a.T(new RegExp(`^${bBtc}`)))
    await a.c('Add ETF Holdings')
    await a.ck('Save brokerage holdings', 'ETF Holdings Added!', bBtc)
    await a.c('View Holdings')
    await a.url(/^\/accounts\/etf\/[^/]+$/)
    await a.ck(
      'Inspect both holdings',
      a.R('row', `IBIT BlackRock 100 ${perShare('IBIT')} ${aBtc} Jan 15, 2026 Remove`),
      a.R('row', `FBTC Fidelity 50 ${perShare('FBTC')} ${fmt(fbtc)} — Remove`),
    )
    await detail(a, 'Computed Balance', `${bBtc} BTC`)
    await detail(a, 'Status', 'Unverified')
    await etf.selectOption('GBTC')
    await shares.fill('10')
    await a.during(async () => a.B('Add').click(), 'Holding added')
    await a.ck('Add GBTC', a.R('row', `GBTC Grayscale 10 ${perShare('GBTC')} ${fmt(gbtc)} — Remove`))
    await detail(a, 'Computed Balance', `${cBtc} BTC`)
    await a.during(async () => a.R('row', /FBTC/).getByRole('button', { name: 'Remove' }).click(), 'Holding removed')
    await a.gone(a.R('row', /^FBTC /))
    await detail(a, 'Computed Balance', `${dBtc} BTC`)
    await a.snap('Remove FBTC')
    await a.l('Accounts')
    await a.ck('Compare brokerage card', a.L(new RegExp(`^Unverified Verify Brokerage ${dBtc} BTC `)))
    await a.l(/Verify Brokerage/)
    const holdings = await a.q(0, 'holdings')
    assert.deepEqual(
      holdings.map((row) => [row['ticker'], Number(row['shares']), String(row['date_purchased']).slice(0, 10)]),
      [
        ['IBIT', 100, '2026-01-15'],
        ['GBTC', 10, 'null'],
      ],
    )
    await a.c('Remove Account')
    await a.ck('Read removal dialog', a.R('dialog', 'Remove Verify Brokerage?'), a.B('Cancel'), a.B('Remove'))
    await a.c('Remove')
    await a.url('/accounts')
    await a.gone(a.L(/Verify Brokerage/))
    await a.snap('Remove brokerage')
    assert.deepEqual((await a.q(1, 'removed'))[0], { accounts: 0, holdings: 0 })
  },

  'portfolio-filter': async (a) => {
    await a.nav('/portfolio')
    await a.ck(
      'Read all account toggles',
      '3 of 3',
      a.B('All accounts 1.79999000 BTC'),
      a.B('Verify Watch Segwit 1.00000000 BTC 55.6% of your portfolio Unverified'),
      a.B('Verify Savings 0.74999000 BTC 41.7% of your portfolio'),
      a.B('Verify Watch Taproot 0.05000000 BTC 2.8% of your portfolio Unverified'),
    )
    await a.att(a.B(/All accounts/), 'aria-pressed', 'true')
    await a.c(/Verify Savings/)
    await a.ck(
      'Filter to Savings',
      '1 of 3',
      a.R('main').getByText('Verify Savings', { exact: true }),
      '0.74999000',
      fakeUsdForBtc(0.74999),
    )
    await a.seen(a.R('complementary', 'Portfolio accounts').getByRole('button', { name: 'Clear account filter' }))
    await a.att(a.B(/Verify Savings/), 'aria-pressed', 'true')
    await a.c(/Verify Watch Taproot/)
    await a.ck('Add Taproot to filter', '2 of 3', '2 accounts', '0.79999000', fakeUsdForBtc(0.79999))
    await a.R('complementary', 'Portfolio accounts').getByRole('button', { name: 'Clear account filter' }).click()
    await a.ck('Clear filter', '3 of 3', '1.79999000')
    await a.att(a.B(/All accounts/), 'aria-pressed', 'true')
    await a.c('Search accounts')
    const search = a.R('complementary').getByRole('textbox')
    await search.fill('taproot')
    await a.ck('Search for taproot', a.B(/Verify Watch Taproot/))
    assert.equal(await a.B(/Verify Savings/).count(), 0)
    assert.equal(await a.B(/Verify Watch Segwit/).count(), 0)
    await search.fill('zzz')
    await a.ck('No search matches', 'No accounts match your search.')
    await a.l('Manage accounts')
    await a.url('/accounts')
    await a.snap('Open Manage accounts')
    const latest = new Map((await a.q()).map((row) => [row['display_name'], Number(row['latest_sats'])]))
    assert.equal((latest.get('Verify Savings') ?? 0) + (latest.get('Verify Watch Taproot') ?? 0), 79_999_000)
  },

  'portfolio-history': async (a) => {
    await a.nav('/portfolio')
    await a.ck('Read 90-day balance', 'All accounts', '1.79999000', fakeUsdForBtc(1.79999), 'Last 90 days')
    await a.att(a.B('90D'), 'aria-pressed', 'true')
    // Net accumulated repeats the change and caption, so read them under Balance history.
    const balanceChange = a.R('heading', 'Balance history').locator('xpath=following::p[1]')
    const balanceCaption = a.R('heading', 'Balance history').locator('xpath=following::p[2]')
    const noChange = /^0\.00000000\s*BTC$/
    await a.seen(balanceChange.filter({ hasText: noChange }))
    await a.seen(balanceCaption.filter({ hasText: /^Last 90 days$/ }))
    const presets: ReadonlyArray<readonly [string, string, RegExp]> = [
      ['All', 'All time', /\+1\.79999000\s*BTC/],
      ['1Y', 'Last year', portfolioOneYearChangeRegex()],
      ['30D', 'Last 30 days', noChange],
      ['7D', 'Last 7 days', noChange],
    ]
    const rangeButtons = ['7D', '30D', '90D', '1Y', 'All', 'Custom']
    for (const [button, label, change] of presets) {
      if (button === 'All') {
        await a.during(async () => a.B('All').click(), /Preparing history/)
      } else {
        await a.c(button)
      }
      // The previous range can show the same change, so wait for this range's caption first.
      await a.seen(balanceCaption.filter({ hasText: new RegExp(`^${label}$`) }), 45_000)
      await a.seen(balanceChange.filter({ hasText: change }), 45_000)
      await a.ck(`Use preset ${button}`, label)
      for (const other of rangeButtons) {
        await a.att(a.B(other), 'aria-pressed', other === button ? 'true' : 'false')
      }
    }
    await a.c('Custom')
    await a.seen(a.R('dialog', 'Choose a date range'))
    const startInput = a.page.getByLabel('Start date', { exact: true })
    const endInput = a.page.getByLabel('End date', { exact: true })
    const invalidRanges: ReadonlyArray<readonly [string, string, string]> = [
      ['', '2026-03-31', 'Choose both a start date and an end date.'],
      ['2026-05-01', '2026-04-01', 'Start date must be on or before end date.'],
      ['2026-05-01', nyDateOffset(60), 'End date cannot be in the future.'],
      ['2008-12-01', '2026-03-31', 'Start date cannot be before Bitcoin genesis.'],
    ]
    for (const [startDate, endDate, message] of invalidRanges) {
      await startInput.fill(startDate)
      await endInput.fill(endDate)
      await a.ck(`Custom validation ${message}`, message)
      await a.disabled(a.B('Apply'))
    }
    await startInput.fill('2026-01-01')
    await endInput.fill('2026-03-31')
    await a.c('Apply')
    await a.seen(balanceChange.filter({ hasText: /^\+0\.69999000\s*BTC$/ }), 40_000)
    await a.seen(balanceCaption.filter({ hasText: /^Jan 1, 2026 – Mar 31, 2026$/ }))
    await a.ck('Apply valid range', /\+70\.0%/, /Jan 1, 2026.*Mar 31, 2026/)
    await a.c('Generate Statement')
    await a.url('/statements/create')
    await a.checked(a.R('checkbox', 'Verify Savings'), true)
    await a.snap('Generate from Portfolio')
    assert.equal((await a.q()).length, 3)
  },

  'portfolio-monthly': async (a) => {
    await a.nav('/portfolio')
    await a.seen(/No net change in this date range/, 40_000)
    await a.ck('Read default monthly change', 'Avg / month', '0.00000000')
    // Balance history and Net accumulated both state the change.
    await a.pollEqual(async () => a.T('0.00000000BTC').count(), 2)
    await a.c('All')
    await a.seen(portfolioAllTimeMonthlyAvg(), 40_000)
    await a.ck('Read all-time accumulation', /\+1\.90000000 in/, /−0\.10001000 out/, 'All time')
    await a.pollEqual(async () => a.T('+1.79999000BTC').count(), 2)
    const chart = a.R('application', 'Monthly net change')
    const bars = chart.locator('.recharts-bar-rectangle path')
    await a.pollEqual(async () => (await bars.count()) >= 5, true)
    // The tooltip is a sibling of the chart's SVG inside the Recharts wrapper.
    const tooltip = a.page.locator('.recharts-wrapper').filter({ has: chart }).locator('.recharts-tooltip-wrapper')
    const barChecks: ReadonlyArray<readonly [number, string, string]> = [
      [3, 'Mar 2026', '−0.10001000'],
      [0, 'Dec 2025', '+1.00000000'],
      [1, 'Jan 2026', '+0.50000000'],
      [2, 'Feb 2026', '+0.30000000'],
      [4, 'Apr 2026', '+0.10000000'],
    ]
    for (const [index, month, expected] of barChecks) {
      await bars.nth(index).hover()
      // The same month and amount also appear outside the chart, so read them inside the tooltip.
      await a.seen(tooltip.filter({ hasText: month }).filter({ hasText: expected }))
      await a.snap(`Hover ${month}`)
    }
    assert.equal((await a.q()).length, 3)
  },
} satisfies Readonly<Record<string, RecipeDriverFn>>
