import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { extractPdfText } from '../pdf-text'
import { type RecipeDriverApi, type RecipeDriverFn, nyDateOffset, statementDefaultOpeningDate } from './context'

const TxMapSchema = z.record(z.string(), z.number())

async function fillDates(a: RecipeDriverApi, from = '2026-02-01', to = '2026-03-31'): Promise<void> {
  await a.page.getByLabel('Start Date', { exact: true }).fill(from)
  await a.page.getByLabel('End Date', { exact: true }).fill(to)
  await a.page.getByLabel('End Date', { exact: true }).blur()
}

async function generateStatement(a: RecipeDriverApi): Promise<void> {
  await a.c('Generate Statement')
  await a.page.waitForURL((u) => u.pathname.startsWith('/statements/st_'), { timeout: 15_000 })
}

async function readBlobPdfText(a: RecipeDriverApi, label: string, pattern?: RegExp): Promise<string> {
  const frame = a.page.locator('iframe[src^="blob:"]')
  await frame.waitFor({ state: 'attached', timeout: 30_000 })
  let raw = ''
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const bytes = await frame.evaluate(async (el) => {
      if (!(el instanceof HTMLIFrameElement)) {
        return []
      }
      const src = el.src.split('#')[0] ?? ''
      const response = await fetch(src)
      return Array.from(new Uint8Array(await response.arrayBuffer()))
    })
    raw = extractPdfText(Buffer.from(bytes)).text
    writeFileSync(join(a.folder, `${label}-pdf.txt`), raw)
    if (pattern === undefined || pattern.test(raw)) {
      break
    }
    await a.sleep(200)
  }
  return raw.replace(/\s+/g, ' ')
}

async function runStatementFaultVariant(a: RecipeDriverApi, variant: 'failed' | 'slow' | 'pending'): Promise<void> {
  const isFailed = variant === 'failed'
  await a.fault('mempool', isFailed ? 'error' : 'slow')
  const iterations = variant === 'slow' ? 2 : 1
  for (let i = 0; i < iterations; i += 1) {
    await a.nav('/statements/create')
    await fillDates(a)
    await a.snap('Enter February to March')
    await generateStatement(a)
    if (isFailed) {
      await a.seen(/^failed$/i, 30_000)
      await a.ck('Read failed details', /Couldn't load all transactions/)
      await a.disabled(a.B('Download'))
      await a.l('Statements')
      await a.ck('List shows failed badge', /Failed/i)
    } else {
      await a.ck('Read generation progress', 'Generating Your Statement', /This may take a few minutes/, /\d+%/)
      if (i === 0 && iterations === 2) {
        await a.seen(/^completed$/i, 65_000)
        await a.snap('Progress reaches completion')
      } else {
        await a.c('Close')
        await a.ck('Close to pending card', /Pending/i)
        assert.equal(
          (await a.B(/Delete statement created/).count()) < (await a.B(/View statement created/).count()),
          true,
        )
        await a
          .T(/^pending$/i)
          .first()
          .waitFor({ state: 'hidden', timeout: 65_000 })
        await a.snap('List updates without reloading')
        assert.equal(await a.B(/Delete statement created/).count(), await a.B(/View statement created/).count())
      }
    }
  }
  const rows = await a.q()
  assert.equal(
    rows.slice(-iterations).every((row) => row['status'] === (isFailed ? 'failed' : 'completed')),
    true,
  )
  await a.fault('mempool', 'ok')
}

export const STATEMENTS_RECIPES = {
  statements: async (a) => {
    await a.l('Statements')
    await a.ck('Open Statements', a.B(/View statement created/))
    await a.l('Generate Statement')
    await a.ck('Start a statement', 'Customize Your Statement')
    await fillDates(a)
    await a.val(a.R('combobox', 'Currency'), 'USD')
    await a.c('Contact Information (optional)')
    await a.I('Name').fill('Verify Tester')
    await a.checked(a.R('checkbox', 'Verify Savings'), true)
    assert.equal(await a.T('Verify Watch Segwit').count(), 0)
    assert.equal(await a.T('Verify Watch Taproot').count(), 0)
    await a.snap('Period, requester and verified account')
    await generateStatement(a)
    await a.seen(/Completed/i, 35_000)
    await a.ck('Read completed statement', 'Verify Tester', /Currency: USD/, /Feb 1 - Mar 31, 2026/)
    const text = await readBlobPdfText(a, 'feb-mar')
    for (const token of [
      'Verify Tester',
      'Verify Savings',
      '0.50000000',
      '0.25000000',
      '0.10001000',
      '0.64999000',
      '2026-02-05',
      '2026-03-01',
    ]) {
      assert.equal(text.includes(token), true, `PDF missing ${token}`)
    }
    await a.snap('Read generated PDF')
    await a.l('Statements')
    await a.ck('Find new card beside seed', 'Statement')
    assert.equal(await a.B(/View statement created/).count(), 2)
    const rows = await a.q()
    const latest = rows[rows.length - 1]
    assert.ok(latest !== undefined)
    assert.equal(latest['status'], 'completed')
    assert.equal(latest['user_name'], 'Verify Tester')
    assert.equal(latest['quote_currency'], 'USD')
    assert.equal(latest['tx_source'], 'node_mempool')
    const txMap = parseUnknown(TxMapSchema, JSON.parse(String(latest['transactions'] ?? '{}'))).expect('tx map')
    assert.equal(txMap['Verify Savings'], 4)
  },

  'statement-form': async (a) => {
    const today = nyDateOffset(0)
    const twoDaysAgo = nyDateOffset(-2)
    const threeMonthsAgo = statementDefaultOpeningDate()
    await a.nav('/settings')
    await a.I('Your name').fill('Verify Owner')
    await a.during(async () => a.I('Your name').press('Enter'), /Name saved/)
    await a.snap('Save requester name')
    await a.l('Statements')
    await a.l('Generate Statement')
    const from = a.page.getByLabel('Start Date', { exact: true })
    const to = a.page.getByLabel('End Date', { exact: true })
    await a.val(from, threeMonthsAgo)
    await a.val(to, twoDaysAgo)
    await a.att(to, 'max', twoDaysAgo)
    await a.checked(a.R('checkbox', 'Verify Savings'), true)
    await a.c('Contact Information (optional)')
    await a.val(a.I('Name'), 'Verify Owner')
    await a.snap('Check the form defaults')
    await to.fill(today)
    await to.blur()
    await a.val(to, twoDaysAgo)
    await a.snap('Clamp end date')
    const invalidDates: ReadonlyArray<readonly [string, string, RegExp]> = [
      ['2026-10-01', '2026-09-01', /Start date must be before end date/],
      ['2023-03-01', '2023-12-31', /Statements must start on or after April 1, 2023/],
      ['2023-06-01', twoDaysAgo, /Statement date range cannot exceed 2 years/],
    ]
    for (const [startDate, endDate, expected] of invalidDates) {
      await fillDates(a, startDate, endDate)
      await a.during(async () => a.B('Generate Statement').click(), expected)
      await a.snap(`Reject date range ${startDate}`)
      await a.url('/statements/create')
    }
    await a.t('Verify Savings')
    await a.ck('Deselect verified account', '$0.00')
    await a.disabled(a.B('Generate Statement'))
    await a.att(a.L('Cancel'), 'href', '/statements')
    await a.l('Cancel')
    await a.url('/statements')
    await a.l('Portfolio')
    await a.c('Generate Statement')
    await a.att(a.L('Cancel'), 'href', '/portfolio')
    await a.l('Cancel')
    await a.url('/portfolio')
    await a.snap('Portfolio Cancel destination')
    const row = (await a.q())[0]
    assert.ok(row !== undefined)
    assert.equal(row['statements'], 1)
    assert.equal(row['user_name'], 'Verify Owner')
  },

  'statement-generate-options': async (a) => {
    await a.nav('/statements/create')
    await a.c('Contact Information (optional)')
    await a.val(a.I('Name'), 'Verify Owner')
    await fillDates(a)
    await a.R('combobox', 'Currency').selectOption('EUR')
    const addr = a.I(/^Address/)
    await addr.fill('12 Verify Lane')
    await addr.press('Shift+Enter')
    await addr.pressSequentially('Testville, TS 00000')
    await a.snap('Set EUR and address')
    await generateStatement(a)
    await a.seen(/^completed$/i, 30_000)
    await a.ck('Inspect EUR statement', /Currency: EUR/, /12 Verify Lane/, /Testville, TS 00000/)
    const eurText = await readBlobPdfText(a, 'eur')
    for (const token of [
      'PROVIDED BY USER',
      'Verify Owner',
      '12 Verify Lane',
      'Testville, TS 00000',
      'EUR 1,307.13',
      'EUR 978.50',
      '0.50000000',
      '0.25000000',
      '0.10001000',
      '0.64999000',
      '2026-02-05',
      '2026-03-01',
    ]) {
      assert.equal(eurText.includes(token), true, `EUR PDF missing ${token}`)
    }
    await a.snap('Read EUR PDF')
    await a.nav('/statements/create')
    await fillDates(a, '2026-06-01', '2026-06-30')
    await generateStatement(a)
    await a.seen(/^completed$/i, 30_000)
    const quiet = await readBlobPdfText(a, 'quiet')
    assert.equal(/No Transactions to Display/i.test(quiet) && quiet.includes('0.74999000'), true)
    await a.snap('Read quiet-period PDF')
    const rows = await a.q()
    assert.equal(
      rows.some(
        (row) =>
          row['status'] === 'completed' &&
          row['quote_currency'] === 'EUR' &&
          row['user_address'] === '12 Verify Lane\nTestville, TS 00000',
      ),
      true,
    )
    assert.equal(rows[rows.length - 1]?.['status'], 'completed')
  },

  'statement-details': async (a) => {
    await a.nav('/statements/create')
    await a.c('Contact Information (optional)')
    await a.I('Name').fill('')
    await fillDates(a, '2026-04-01', '2026-04-30')
    await generateStatement(a)
    await a.seen(/^completed$/i, 30_000)
    await a.ck('April details without contact', 'N/A', /Apr 1 - 30, 2026/)
    await a.l('Back to statements')
    await a.url('/statements')
    const period = a.T(/Period:.*(Jan 31|Feb 1).*Mar 31/).first()
    await a.seen(period)
    await period
      .locator('xpath=ancestor::*[.//button[starts-with(@aria-label,"View statement created")]][1]')
      .getByRole('button', { name: /View statement created/ })
      .click()
    await a.seen('Full Period')
    const targetUrl = a.page.url()
    const full = await readBlobPdfText(a, 'full')
    assert.match(full, /SUMMARY: FEB 1 - MARCH 31, 2026/)
    await a.snap('Inspect full-period PDF')
    await a.c('Monthly')
    const monthly = await readBlobPdfText(a, 'monthly', /SUMMARY: MAR 1 - 31/)
    assert.equal(monthly.includes('SUMMARY: FEB 1 - 28, 2026') && monthly.includes('SUMMARY: MAR 1 - 31, 2026'), true)
    await a.snap('Inspect monthly PDF')
    await a.c('Delete')
    await a.ck('Confirm delete', 'Delete statement?', /can.t be undone/i)
    await a.during(
      async () => a.page.getByRole('button', { name: 'Delete', exact: true }).last().click(),
      /Statement deleted/,
    )
    await a.url('/statements')
    await a.snap('Deleted from list')
    await a.nav(targetUrl)
    await a.ck('Visit deleted ID', /Statement not found/)
    await a.nav('/statements/not-an-id')
    await a.ck('Visit invalid ID', /Invalid statement ID provided in URL/)
    const rows = await a.q()
    assert.equal(
      rows.some((row) => targetUrl.endsWith(String(row['id'] ?? ''))),
      false,
    )
    assert.equal(
      rows.some(
        (row) =>
          (row['user_name'] === null || row['user_name'] === '') &&
          (row['user_address'] === null || row['user_address'] === '') &&
          String(row['opening_date'] ?? '').includes('2026-04-01'),
      ),
      true,
    )
  },

  'statements-list': async (a) => {
    await a.l('Statements')
    const views = a.B(/View statement created/)
    const deletes = a.B(/Delete statement created/)
    await a.seen(views)
    const count = await views.count()
    assert.equal(count >= 2 && count === (await deletes.count()), true)
    await a.ck('Inspect card controls', a.B('List view'), a.B('Card view'))
    await a.c('List view')
    await a.ck('Switch to list', 'Generation Date', 'Requester', 'Status', 'Actions', /Self-initiated/, /Completed/i)
    await a.reload()
    await a.ck('Reload restores cards', deletes)
    await deletes.first().click()
    await a.ck('Open card deletion confirmation', 'Delete statement?', /can.t be undone/i)
    await a.during(async () => a.B('Delete').click(), /Statement deleted/)
    await a.snap('Delete newest statement')
    assert.equal((await a.q()).length, count - 1)
  },

  'statements-failed': async (a) => runStatementFaultVariant(a, 'failed'),
  'statements-slow': async (a) => runStatementFaultVariant(a, 'slow'),
  'statements-list-pending': async (a) => runStatementFaultVariant(a, 'pending'),

  'statement-details-failed': async (a) => {
    await a.l('Statements')
    await a.seen(a.T(/^failed$/i))
    const card = a
      .T(/^failed$/i)
      .first()
      .locator('xpath=ancestor::*[.//button[starts-with(@aria-label,"View statement created")]][1]')
    await card.getByRole('button', { name: /View statement created/ }).click()
    await a.ck(
      'Open failed card',
      'Statement Details',
      /Couldn't load all transactions/,
      /Feb 1 - Mar 31, 2026/,
      /Currency: USD/,
    )
    await a.disabled(a.B('Download'))
    assert.equal(await a.page.locator('iframe[src^="blob:"]').count(), 0)
    const rows = await a.q()
    assert.equal(
      rows.some((row) => row['status'] === 'failed'),
      true,
    )
  },
} satisfies Readonly<Record<string, RecipeDriverFn>>
