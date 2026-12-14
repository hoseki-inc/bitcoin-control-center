import assert from 'node:assert/strict'
import type { Locator, Page } from 'playwright-core'
import { sentinelClient, signIn } from '../client'
import type { RecipeDriverApi, RecipeDriverFn } from './context'

/** The `helpers/verify strike ...` commands under the recipe's "Driving it with the browser", in order, as argv. */
export function recipeStrikeCommands(recipeText: string): string[][] {
  const driving = recipeText.split(/^## /m).find((section) => section.startsWith('Driving it with the browser')) ?? ''
  return [...driving.matchAll(/helpers\/verify (strike [^`\n]+)/g)].map((match) =>
    [...(match[1] ?? '').matchAll(/"([^"]*)"|(\S+)/g)].map((word) => word[1] ?? word[2] ?? ''),
  )
}

/** The recipe's ```csv blocks, in order. */
export function recipeCsvBlocks(recipeText: string): string[] {
  return [...recipeText.matchAll(/^[ \t]*```csv\n([\s\S]*?)^[ \t]*```/gm)].map((match) =>
    (match[1] ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .join('\n'),
  )
}

interface StrikeSteps {
  next: (action: 'set' | 'revoke' | 'restore') => Promise<void>
  done: () => void
}

/** Runs the recipe's strike commands in order; `done` checks the driver ran every one. */
export function recipeStrikeSteps(a: RecipeDriverApi): StrikeSteps {
  const commands = recipeStrikeCommands(a.recipeText)
  let used = 0
  return {
    next: async (action: string): Promise<void> => {
      const command = commands[used]
      assert.ok(command, `The recipe has no helpers/verify strike command #${String(used + 1)}`)
      assert.equal(command[1], action, `Recipe strike command #${String(used + 1)} is not "strike ${action}"`)
      used += 1
      await a.v(...command)
    },
    done: (): void => {
      assert.equal(used, commands.length, 'Every helpers/verify strike command in the recipe ran')
    },
  }
}

/** The whole displayed amount, so `10.05200000 BTC` or `of 0.05200000 BTC` can't stand in for `0.05200000 BTC`. */
function exactBtc(btc: string): RegExp {
  return new RegExp(`^${btc.replace('.', '\\.')} BTC$`)
}

/** Waits for the picker's live Included total (not the fixed "of" total beside it). */
async function included(a: RecipeDriverApi, scope: Page | Locator, btc: string): Promise<void> {
  await a.seen(
    scope
      .locator('tfoot th')
      .last()
      .locator('p')
      .first()
      .filter({ hasText: exactBtc(btc) }),
  )
}

/** Checks a picker row's own amount and, when given, that its tag sits on this row and no other. */
async function pickerRow(
  a: RecipeDriverApi,
  scope: Page | Locator,
  label: string,
  btc: string,
  tag?: 'New' | 'Unresolved',
): Promise<void> {
  const row = scope.locator('tbody tr').filter({ has: a.page.getByText(label, { exact: true }) })
  await a.seen(row.locator('td').last().getByText(exactBtc(btc)))
  if (tag !== undefined) {
    await a.seen(row.getByText(tag, { exact: true }))
    assert.equal(await scope.getByText(tag, { exact: true }).count(), 1, `Only ${label} is tagged ${tag}`)
  }
}

/** The exact status badge, so the detail page's "First Connected" label can't satisfy it. */
const CONNECTED = /^Connected$/
const CONNECTED_COUNTS = ['1 Verified', '1 Connected', '2 Unverified'] as const

/** Clicks a Chakra checkbox label inside the Strike balance picker (the input itself is hidden). */
async function toggleStrikeOption(a: RecipeDriverApi, label: string): Promise<void> {
  await a.page.locator('label', { hasText: label }).first().click()
}

export async function openStrikeConnectForm(a: RecipeDriverApi, entry = 'Add Account'): Promise<void> {
  await a.l('Accounts')
  await a.l(entry)
  await a.l(/^Strike/)
  await a.seen(a.R('heading', 'Connect Strike Account'))
}

export async function removeVerifyStrike(a: RecipeDriverApi): Promise<void> {
  await a.l(/Verify Strike/)
  await a.c('Remove Account')
  const removeDialog = a.R('dialog')
  await a.ck('Remove confirmation dialog', removeDialog, 'Remove Verify Strike?')
  await removeDialog.getByRole('button', { name: 'Remove', exact: true }).click()
  await a.url('/accounts')
  await a.gone(a.L(/Verify Strike/))
}

async function checkStatementWallets(a: RecipeDriverApi): Promise<void> {
  await a.l('Statements')
  await a.l('Generate Statement')
  await a.url('/statements/create')
  await a.checked(a.R('checkbox', 'Verify Savings'))
  assert.equal(await a.R('checkbox').count(), 1)
  const form = a.R('main')
  assert.equal(await form.getByText(/Strike/).count(), 0)
  await a.snap('Only Verify Savings is available and checked')
  await a.l('Accounts')
}

async function uploadFile(a: RecipeDriverApi, name: string, mimeType: string, content: string): Promise<void> {
  await a.page.locator('input[type="file"]').setInputFiles({
    name,
    mimeType,
    buffer: Buffer.from(content, 'utf8'),
  })
}

export const STRIKE_RECIPES = {
  'strike-connect-stacks': async (a) => {
    const strike = recipeStrikeSteps(a)
    await strike.next('set')
    await openStrikeConnectForm(a)
    await a.ck('Connect Strike form', a.I('Account Name'), a.I('API Key'), a.B('Cancel'), a.B('Continue'))

    // Client validation
    await a.c('Continue')
    await a.ck('Client validation errors', 'Display name is required', 'API Key is required')

    // Picker on connect
    await a.I('Account Name').fill('Verify Strike')
    await a.I('API Key').fill('verify-strike-key')
    await a.c('Continue')
    await a.ck('Stack picker on connect', a.R('heading', 'Choose what counts toward your balance'))
    await pickerRow(a, a.page, 'Bitcoin balance', '0.01000000')
    await pickerRow(a, a.page, 'House fund', '0.04200000')
    await pickerRow(a, a.page, "Kids' savings", '0.00850000')
    await included(a, a.page, '0.06050000')
    await a.gone(a.T("This looks like a Strike account you've already connected."))

    // Exclude a Stack and turn off auto-include
    await toggleStrikeOption(a, "Kids' savings")
    await toggleStrikeOption(a, 'Include new Stacks automatically')
    await included(a, a.page, '0.05200000')
    await a.c('Connect Account')
    await a.ck('Strike Connected screen', 'Strike Connected!', /0\.05200000/)
    await a.c('View Strike')
    await a.url(/^\/accounts\/strike\/[^/]+$/)
    await a.ck(
      'Strike detail page',
      'Verify Strike',
      /0\.05200000\s*BTC/,
      a.B('Choose Stacks'),
      a.T(CONNECTED),
      'Custodial',
      a.B('Refresh Balance'),
    )

    // Choose Stacks later
    await a.c('Choose Stacks')
    const modal = a.R('dialog')
    await a.ck('Choose Stacks modal', modal, /Choose what counts toward your balance/)
    await included(a, modal, '0.05200000')
    await modal.locator('label', { hasText: "Kids' savings" }).first().click()
    await included(a, modal, '0.06050000')
    await modal.getByRole('button', { name: 'Save', exact: true }).click()
    await a.gone(modal)
    await a.ck('Amount updated after Choose Stacks', /0\.06050000\s*BTC/)

    // Refresh balance
    await strike.next('set')
    await a.during(async () => a.B('Refresh Balance').click(), 'Balance refreshed')
    await a.ck('Amount updated after Refresh Balance', /0\.07050000\s*BTC/)

    // Second view on Accounts
    await a.l('Accounts')
    await a.ck(
      'Verify Strike card on Accounts',
      a.L(/Verify Strike/).getByText(CONNECTED),
      /0\.07050000\s*BTC/,
      ...CONNECTED_COUNTS,
    )
    assert.equal(await a.T('2 Verified').count(), 0)
    await checkStatementWallets(a)

    // Duplicate warning
    await a.l('Add Account')
    await a.l(/^Strike/)
    await a.I('Account Name').fill('Second Strike')
    await a.I('API Key').fill('second-key')
    await a.c('Continue')
    await a.ck('Duplicate account warning on picker', "This looks like a Strike account you've already connected.")
    await a.c('Back')
    await a.c('Cancel')
    await a.url('/accounts/add')
    await a.c('Back to Accounts')
    await a.url('/accounts')

    // Stored proof before removal
    const beforeRows = await a.q(0, 'before removal')
    assert.equal(beforeRows.length, 3)
    const [firstBefore] = beforeRows
    assert.ok(firstBefore)
    assert.equal(firstBefore['display_name'], 'Verify Strike')
    assert.equal(String(firstBefore['balance_sats']), '7050000')
    assert.equal(
      beforeRows.every((row) => Number(row['included']) === 1),
      true,
    )

    // Remove account
    await removeVerifyStrike(a)
    await a.ck('Removed Verify Strike from Accounts', '1 Verified', '2 Unverified')
    assert.equal(await a.T(/^\d+ Connected$/).count(), 0)

    // Stored proof after removal
    const afterRows = await a.q(1, 'after removal')
    assert.deepEqual(afterRows, [{ accounts: 0, balances: 0 }])
    strike.done()
  },

  'strike-new-stack': async (a) => {
    const strike = recipeStrikeSteps(a)
    try {
      await strike.next('set')
      await openStrikeConnectForm(a)
      await a.I('Account Name').fill('Verify Strike Review')
      await a.I('API Key').fill('verify-strike-key')
      await a.c('Continue')
      await a.seen(a.R('heading', 'Choose what counts toward your balance'))
      await toggleStrikeOption(a, 'Include new Stacks automatically')
      await a.c('Connect Account')
      await a.seen('Strike Connected!')
      await a.c('View Strike')
      await a.url(/^\/accounts\/strike\/[^/]+$/)
      await a.ck('Connected Strike with new Stacks off', /0\.05200000\s*BTC/, a.T(CONNECTED))

      // New Stack arrives while auto-include is off
      await strike.next('set')
      await a.during(async () => a.B('Refresh Balance').click(), 'Balance refreshed')
      await a.ck('Balance unchanged after new Stack', /0\.05200000\s*BTC/)
      await a.l('Accounts')
      const card = a.L(/Verify Strike Review/)
      await a.ck(
        'New Stack badge on Accounts card',
        card.getByText(/^New Stack$/),
        card.getByText(CONNECTED),
        ...CONNECTED_COUNTS,
      )

      // Open Choose Stacks to see New tag and mark seen
      await a.l(/Verify Strike Review/)
      await a.c('Choose Stacks')
      const newModal = a.R('dialog')
      await a.seen(newModal)
      await pickerRow(a, newModal, 'Emergency', '0.00500000', 'New')
      await a.ck('Emergency tagged New in Choose Stacks', newModal)
      await newModal.getByRole('button', { name: 'Cancel', exact: true }).click()
      await a.gone(newModal)
      await a.pollEqual(
        async () => Number((await a.q(0, 'new Stacks after opening Choose Stacks'))[0]?.['new_stacks']),
        0,
      )
      await a.l('Accounts')
      await a.seen(card.getByText(CONNECTED))
      await a.gone(card.getByText(/^New Stack$/))
      await a.ck('New Stack badge cleared after opening Choose Stacks', card)

      // Needs Review when House fund disappears and Vacation appears with a different balance
      await a.l(/Verify Strike Review/)
      await strike.next('set')
      await a.during(async () => a.B('Refresh Balance').click(), 'Balance refreshed')
      await a.ck('Unresolved Stack excluded from balance', /0\.01000000\s*BTC/)
      await a.l('Accounts')
      await a.ck('Needs Review badge on Accounts card', /Verify Strike Review/, /Needs Review/i)

      // Resolve Unresolved Stack
      await a.l(/Verify Strike Review/)
      await a.c('Choose Stacks')
      const reviewModal = a.R('dialog')
      await a.ck(
        'Unresolved warning and tag in Choose Stacks',
        reviewModal,
        /We couldn't reconcile your Stacks because some names changed in Strike/,
      )
      await pickerRow(a, reviewModal, 'Vacation', '0.03000000', 'Unresolved')
      await reviewModal.locator('label', { hasText: 'Vacation' }).first().click()
      await included(a, reviewModal, '0.04000000')
      await reviewModal.getByRole('button', { name: 'Save', exact: true }).click()
      await a.gone(reviewModal)
      await a.ck('Balance updated after resolving Vacation', /0\.04000000\s*BTC/)

      // Expired key (401)
      await strike.next('revoke')
      await a.c('Refresh Balance')
      await a.ck('Expired state on detail page', 'Strike connection expired', /^Expired$/i, a.B('Reconnect Account'))
      await a.l('Accounts')
      await a.ck('Expired badge on Accounts card', card.getByText(/^Expired$/i), '1 Verified', '2 Unverified')
      assert.equal(await a.T(/^\d+ Connected$/).count(), 0)
      await checkStatementWallets(a)

      // Connect error on revoked key
      await a.l(/Verify Strike Review/)
      await a.c('Reconnect Account')
      await a.ck('Reconnect Strike form', a.R('heading', 'Reconnect Strike Account'))
      await a.I('API Key').fill('still-revoked-key')
      await a.during(
        async () => a.B('Continue').click(),
        'Invalid Strike API credentials. Check your key and permissions, then try again.',
      )
      await a.ck('Revoked key rejected on reconnect', a.R('heading', 'Reconnect Strike Account'))

      // Restore key and reconnect
      await strike.next('restore')
      await a.I('API Key').fill('restored-strike-key')
      await a.c('Continue')
      await a.ck('Reconnect picker carries over choices', a.R('heading', 'Choose what counts toward your balance'))
      await included(a, a.page, '0.04000000')
      await a.c('Reconnect Account')
      await a.ck('Strike Reconnected screen', 'Strike Reconnected!')
      await a.c('View Strike')
      await a.url(/^\/accounts\/strike\/[^/]+$/)
      await a.ck('Reconnected Strike detail page', a.T(CONNECTED), /0\.04000000\s*BTC/)

      // Refresh with the new key: the fake now refuses the old one
      await strike.next('set')
      await a.during(async () => a.B('Refresh Balance').click(), 'Balance refreshed')
      await a.ck('Refresh uses the replacement key', /0\.05000000\s*BTC/, a.T(CONNECTED))

      // Stored proof before removal
      const rows = await a.q(1, 'reconnected strike state')
      assert.equal(rows.length, 3)
      const [firstRow] = rows
      assert.ok(firstRow)
      assert.equal(Number(firstRow['connected']), 1)
      assert.equal(String(firstRow['balance_sats']), '5000000')
      const byName = new Map(rows.map((row) => [String(row['name']), row]))
      assert.equal(Number(byName.get('')?.['included']), 1)
      assert.equal(Number(byName.get('Vacation')?.['included']), 1)
      assert.equal(Number(byName.get('Emergency')?.['included']), 0)
      assert.equal(
        rows.every((row) => Number(row['is_new']) === 0 && Number(row['is_unresolved']) === 0),
        true,
      )

      await a.l('Accounts')
      await a.ck('Reconnected Strike on Accounts', card.getByText(CONNECTED), ...CONNECTED_COUNTS)

      // Remove account
      await a.l(/Verify Strike Review/)
      await a.c('Remove Account')
      const removeDialog = a.R('dialog')
      await removeDialog.getByRole('button', { name: 'Remove', exact: true }).click()
      await a.url('/accounts')
      await a.gone(a.L(/Verify Strike Review/))
      strike.done()
    } finally {
      await a.vResult('strike', 'restore')
    }
  },

  'strike-activity-import': async (a) => {
    const strike = recipeStrikeSteps(a)
    const csv = recipeCsvBlocks(a.recipeText)
    assert.equal(csv.length, 4, 'The recipe has four csv blocks')
    const [headerOnlyCsv, reversalCsv, monthlyCsv, activityCsv] = csv
    await strike.next('set')
    await openStrikeConnectForm(a)
    await a.I('Account Name').fill('Verify Strike Import')
    await a.I('API Key').fill('verify-strike-key')
    await a.c('Continue')
    await a.seen(a.R('heading', 'Choose what counts toward your balance'))
    await toggleStrikeOption(a, 'Savings')
    await included(a, a.page, '0.04000000')
    await a.c('Connect Account')
    await a.seen('Strike Connected!')
    await a.c('View Strike')
    await a.url(/^\/accounts\/strike\/[^/]+$/)
    await a.ck(
      'Import Strike Activity section',
      'Import Strike Activity',
      /Using Stacks\? Import the activity export from your Strike dashboard/,
    )

    // Wrong file (PDF)
    await a.during(
      async () => uploadFile(a, 'statement.pdf', 'application/pdf', '%PDF-1.4'),
      'Please upload the CSV export, not the PDF.',
    )

    // Empty / no BTC rows
    await a.during(
      async () => uploadFile(a, 'empty.csv', 'text/csv', headerOnlyCsv ?? ''),
      /No Bitcoin transactions found/,
    )

    // Reversed transaction in monthly statement
    await a.during(
      async () => uploadFile(a, 'reversal.csv', 'text/csv', reversalCsv ?? ''),
      /This statement includes a reversed transaction/,
    )

    // Monthly statement warning -> Cancel
    await uploadFile(a, 'monthly.csv', 'text/csv', monthlyCsv ?? '')
    const monthlyDialog = a.R('dialog')
    await a.ck('Monthly statement warning modal', monthlyDialog, 'This looks like a monthly statement')
    await monthlyDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await a.gone(monthlyDialog)
    await a.gone(a.T('Imported Statements'))

    // Monthly statement warning -> Import Anyway + tie-out note
    await uploadFile(a, 'monthly.csv', 'text/csv', monthlyCsv ?? '')
    await a.seen(monthlyDialog)
    await a.during(
      async () => monthlyDialog.getByRole('button', { name: 'Import Anyway', exact: true }).click(),
      'Imported 3 transactions',
    )
    await a.ck(
      'Monthly statement imported with tie-out warning',
      'Imported Statements',
      'January 2026',
      /3 transactions · \+₿0\.06000000 net/,
      /Your imported history is off from your balance by ₿0\.02000000 because of Stack moves/,
    )

    // Remove month
    await a.during(async () => a.B('Remove').click(), 'Removed January 2026 statement')
    await a.gone(a.T('Imported Statements'))
    await a.gone(a.T(/Your imported history is off from your balance/))

    // Activity export drops left-out Stack side
    await a.during(async () => uploadFile(a, 'activity.csv', 'text/csv', activityCsv ?? ''), 'Imported 3 transactions')
    await a.seen('Drop Strike CSV here or click to browse')
    await a.gone(a.T('Importing...'))
    await a.ck(
      'Activity export drops left-out Savings Stack',
      'Imported Statements',
      'January 2026',
      /3 transactions · \+₿0\.06000000 net/,
    )
    await a.gone(a.T(/Your imported history is off from your balance/))

    const accountId = a.page.url().split('/').pop() ?? ''
    assert.ok(accountId.length > 0)
    const client = sentinelClient(a.state.url)
    await signIn(client)
    const portfolio = await client.portalProve.portfolio.getData.query({
      claimIds: [],
      exchangeAccountIds: [accountId],
      manualAccountIds: [],
      etfAccountIds: [],
      customDateRange: { startDate: '2026-01-15', endDate: '2026-01-20' },
    })
    assert.ok(portfolio.historicalData.length > 0, 'Expected settled portfolio history points in late January 2026')
    assert.equal(
      portfolio.historicalData.every((point) => point.totalBalance === '4000000'),
      true,
      `Expected every late-January portfolio point to equal 4000000 sats, got ${portfolio.historicalData.map((point) => `${point.timestamp}:${point.totalBalance}`).join(', ')}`,
    )
    a.store(
      'portfolio late january',
      portfolio.historicalData.map((point) => `${point.timestamp}=${point.totalBalance}`),
    )

    // Reimport skips duplicates
    await a.during(
      async () => uploadFile(a, 'activity.csv', 'text/csv', activityCsv ?? ''),
      'Imported 0 transactions (3 duplicates skipped)',
    )
    await a.ck('Reimport keeps month totals unchanged', /3 transactions · \+₿0\.06000000 net/)

    // Stored proof
    const txRows = await a.q(0, 'imported activity rows')
    assert.deepEqual(
      txRows.map((row) => [
        row['external_id'],
        row['type'],
        row['amount_btc'],
        row['description'],
        row['statement_month'],
      ]),
      [
        ['act-buy-1', 'purchase', '0.06000000', null, '2026-01'],
        ['act-move-in', 'stack transfer', '0.02000000', 'To Savings', '2026-01'],
        ['act-move-out', 'stack transfer', '-0.02000000', 'From bitcoin balance', '2026-01'],
      ],
    )

    // Remove month and account
    await a.during(async () => a.B('Remove').click(), 'Removed January 2026 statement')
    await a.gone(a.T('Imported Statements'))
    await a.c('Remove Account')
    const removeDialog = a.R('dialog')
    await removeDialog.getByRole('button', { name: 'Remove', exact: true }).click()
    await a.url('/accounts')
    await a.gone(a.L(/Verify Strike Import/))
    strike.done()
  },
} satisfies Readonly<Record<string, RecipeDriverFn>>
