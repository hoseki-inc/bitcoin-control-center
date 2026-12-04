import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { extractPdfText } from '../pdf-text'
import { type RecipeDriverApi, type RecipeDriverFn, nyDateOffset, statementDefaultOpeningDate } from './context'

const TxMapSchema = z.record(z.string(), z.number())
const AccountIdsSchema = z.array(z.string())

function pdfRow(
  date: string,
  amount: string,
  currency: string,
  closing: string,
  fiat = '[\\d,.]+',
  closingFiat = '[\\d,.]+',
): RegExp {
  return new RegExp(
    `${date} \\d{2}:\\d{2}:\\d{2} ${amount} BTC ${currency} ${fiat} ${closing} BTC ${currency} ${closingFiat}`,
  )
}

export async function detailStatus(a: RecipeDriverApi, status: RegExp): Promise<void> {
  await a.seen(
    a.R('main').getByText('Status', { exact: true }).locator('xpath=following::p[1]').filter({ hasText: status }),
  )
}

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
      // Generation can finish at any moment, so read the progress view in one pass before taking evidence.
      await a.seen(/^\d+%$/)
      const progress = await a.page.evaluate(() => document.body.innerText)
      assert.match(progress, /Generating Your Statement/)
      assert.match(progress, /This may take a few minutes/)
      const percent = /^(\d+)%$/m.exec(progress)?.[1]
      assert.ok(
        percent !== undefined && Number.parseInt(percent, 10) < 100,
        `Expected progress below 100%, got ${String(percent)}`,
      )
      await a.snap('Read generation progress')
      if (i === 0 && iterations === 2) {
        await a.seen('100%', 65_000)
        await detailStatus(a, /^completed$/i)
        await a.snap('Progress reaches completion')
      } else {
        await a.c('Close')
        await a.url('/statements')
        await a.seen(/^pending$/i)
        // Read the pending card in one pass: the statement may complete while evidence is captured.
        // A string, so the build's helper wrappers don't leak into the browser.
        const list: unknown = await a.page.evaluate(`(() => {
          const buttons = (prefix) =>
            [...document.querySelectorAll('button[aria-label]')].filter((el) =>
              (el.getAttribute('aria-label') ?? '').startsWith(prefix))
          const views = buttons('View statement created ')
          const deletes = buttons('Delete statement created ')
          const badge = [...document.querySelectorAll('body *')].find(
            (el) => el.children.length === 0 && /^pending$/i.test((el.textContent ?? "").trim()))
          let card = badge ?? null
          while (card !== null && !views.some((view) => card.contains(view))) card = card.parentElement
          const inCard = (el) => el !== undefined && card !== null && card.contains(el)
          return {
            pending: badge !== undefined,
            cardViews: views.filter(inCard).length,
            cardDeletes: deletes.filter(inCard).length,
            firstViewInCard: inCard(views[0]),
            otherCardsKeepDelete: deletes.length === views.length - 1,
          }
        })()`)
        assert.deepEqual(list, {
          pending: true,
          cardViews: 1,
          cardDeletes: 0,
          firstViewInCard: true,
          otherCardsKeepDelete: true,
        })
        await a.snap('Close to pending card')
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
  // One seeded statement plus one per run of the form.
  assert.equal(rows.length, 1 + iterations)
  assert.equal(
    rows.slice(-iterations).every((row) => row['status'] === (isFailed ? 'failed' : 'completed')),
    true,
  )
  await a.fault('mempool', 'ok')
}

export const STATEMENTS_RECIPES = {
  statements: async (a) => {
    await a.l('Statements')
    await a.ck('Open Statements', a.R('heading', 'Statements'), a.B(/View statement created/))
    await a.l('Generate Statement')
    await a.url('/statements/create')
    await a.ck('Start a statement', a.R('heading', 'Generate Statement'), 'Customize Your Statement')
    await fillDates(a)
    await a.val(a.page.getByLabel('Start Date', { exact: true }), '2026-02-01')
    await a.val(a.page.getByLabel('End Date', { exact: true }), '2026-03-31')
    await a.val(a.R('combobox', 'Currency'), 'USD')
    await a.c('Contact Information (optional)')
    await a.I('Name').fill('Verify Tester')
    await a.val(a.I(/^Address/), '')
    await a.checked(a.R('checkbox', 'Verify Savings'), true)
    assert.equal(await a.T('Verify Watch Segwit').count(), 0)
    assert.equal(await a.T('Verify Watch Taproot').count(), 0)
    await a.snap('Period, requester and verified account')
    await a.disabled(a.B('Generate Statement'), false)
    await generateStatement(a)
    await detailStatus(a, /^completed$/i)
    await a.ck(
      'Read completed statement',
      a.R('main').getByText('Verify Tester', { exact: true }),
      'Currency: USD',
      'Period: Feb 1 - Mar 31, 2026',
    )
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
    assert.match(text, pdfRow('2026-02-05', '0\\.25000000', 'USD', '0\\.75000000'))
    assert.match(text, pdfRow('2026-03-01', '0\\.10001000', 'USD', '0\\.64999000'))
    assert.equal(text.match(/20\d{2}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g)?.length, 2)
    await a.snap('Read generated PDF')
    await a.l('Statements')
    await a.ck('Find new card beside seed', /^Period: (Jan 31|Feb 1) - Mar 31, 2026$/, /^Period: .* - Jan 31, 2026$/)
    assert.equal(await a.B(/View statement created/).count(), 2)
    const rows = await a.q()
    const latest = rows[rows.length - 1]
    assert.ok(latest !== undefined)
    assert.equal(latest['status'], 'completed')
    assert.equal(latest['user_name'], 'Verify Tester')
    assert.equal(latest['quote_currency'], 'USD')
    assert.equal(latest['tx_source'], 'node_mempool')
    assert.equal(latest['error_message'], null)
    // Feb 1 to Mar 31 in New York, the browser's pinned zone: the whole first and last day.
    assert.equal(latest['opening_date'], '2026-02-01T05:00:00.000Z')
    assert.equal(latest['closing_date'], '2026-04-01T03:59:59.999Z')
    assert.equal(
      parseUnknown(AccountIdsSchema, JSON.parse(String(latest['account_ids']))).expect('account ids').length,
      1,
    )
    const txMap = parseUnknown(TxMapSchema, JSON.parse(String(latest['transactions'] ?? '{}'))).expect('tx map')
    assert.deepEqual(txMap, { 'Verify Savings': 4 })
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
    await a.ck(
      'Inspect EUR statement',
      'Currency: EUR',
      'Period: Feb 1 - Mar 31, 2026',
      a.R('main').getByText('Verify Owner', { exact: true }),
      /12 Verify Lane/,
      /Testville, TS 00000/,
    )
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
    assert.match(eurText, /APPROX\. EUR VALUE: EUR 1,307\.13/)
    assert.match(eurText, /EUR values are approximate, using saved Bitcoin-to- ?EUR rates/)
    assert.match(eurText, pdfRow('2026-02-05', '0\\.25000000', 'EUR', '0\\.75000000', '490\\.25', '1,470\\.75'))
    assert.match(eurText, pdfRow('2026-03-01', '0\\.10001000', 'EUR', '0\\.64999000', '198\\.32', '1,288\\.93'))
    await a.snap('Read EUR PDF')
    await a.nav('/statements/create')
    await fillDates(a, '2026-06-01', '2026-06-30')
    await generateStatement(a)
    await a.seen(/^completed$/i, 30_000)
    const quiet = await readBlobPdfText(a, 'quiet')
    assert.match(quiet, /No Transactions to Display/)
    assert.match(quiet, /There were no transactions or balance changes during this period\./)
    assert.match(quiet, /APPROX\. USD VALUE: USD/)
    assert.match(
      quiet,
      /0\.74999000 BTC USD [\d,.]+ 0\.00000000 BTC USD 0\.00 0\.00000000 BTC USD 0\.00 0\.74999000 BTC USD/,
    )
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
    assert.equal(await a.T('Statement').count(), count)
    assert.equal(await a.T(/^Period: /).count(), count)
    for (const label of await views.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''))) {
      const created = label.replace(/^View statement created /, '')
      await a.seen(a.T(`Created: ${created}`))
      await a.seen(a.B(`Delete statement created ${created}`))
    }
    await a.ck('Inspect card controls', a.B('List view'), a.B('Card view'))
    await a.c('List view')
    await a.ck('Switch to list', 'Generation Date', 'Requester', 'Status', 'Actions', /Self-initiated/, /Completed/i)
    const table = a.R('table', 'Statements')
    assert.equal((await table.getByRole('row').count()) - 1, count)
    assert.equal(await table.getByRole('link', { name: /^View statement created / }).count(), count)
    assert.equal(await table.getByText('Self-initiated', { exact: true }).count(), count)
    assert.equal(await table.getByText(/^completed$/i).count(), count)
    await a.reload()
    await a.att(a.B('Card view'), 'aria-pressed', 'true')
    await a.gone('Generation Date')
    await a.ck('Reload restores cards', deletes)
    // Cards list newest first; delete the first and prove that exact statement went, by period and by ID.
    const before = await a.q(0, 'before delete')
    const firstCard = deletes.first().locator('xpath=ancestor::*[.//*[starts-with(normalize-space(.),"Period: ")]][1]')
    const period = await firstCard.getByText(/^Period: /).innerText()
    const periodCards = await a.T(period).count()
    await deletes.first().click()
    await a.ck('Open card deletion confirmation', 'Delete statement?', "This can't be undone.")
    await a.during(async () => a.B('Delete').click(), 'Statement deleted')
    await a.pollEqual(async () => views.count(), count - 1)
    assert.equal(await a.T(period).count(), periodCards - 1)
    await a.snap('Delete newest statement')
    assert.deepEqual(
      (await a.q()).map((row) => row['id']),
      before.slice(0, -1).map((row) => row['id']),
    )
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
    await detailStatus(a, /^failed$/i)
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
