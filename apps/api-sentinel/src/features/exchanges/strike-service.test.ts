import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asc, eq } from 'drizzle-orm'
import pino from 'pino'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { openDrizzleDatabase } from '../../db/drizzle'
import { exchangeBalanceSnapshots, strikeBalanceSnapshots } from '../../db/schema'
import { initEncryption } from '../../lib/encrypted'
import { ExchangeService } from './service'

initEncryption('11'.repeat(32))

type StrikeBtc = { current?: string; total?: string; stacks?: Array<{ name: string; amount: string }> }

async function setup(initial: StrikeBtc | null) {
  const directory = mkdtempSync(join(tmpdir(), 'sentinel-strike-'))
  const logger = pino({ level: 'silent' })
  const db = await openDrizzleDatabase(directory, logger)
  let btc = initial
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        btc
          ? [
              { currency: 'USD', current: '5' },
              { currency: 'BTC', ...btc },
            ]
          : [{ currency: 'USD' }],
      ),
    ),
  )
  onTestFinished(() => {
    vi.unstubAllGlobals()
    db.$client.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    db,
    service: new ExchangeService({ db, logger }),
    strike: (next: StrikeBtc | null) => {
      btc = next
    },
  }
}

const allIncluded = { includeMain: true, includedStacks: [], excludedStacks: [], includeNewStacks: true }

it('checks a key without saving an account', async () => {
  const { service } = await setup({ current: '0.001', stacks: [{ name: 'House', amount: '0.002' }] })
  expect((await service.checkStrike('key')).unwrap()).toEqual({
    mainSats: '100000',
    stacks: [{ name: 'House', balanceSats: '200000' }],
    looksAlreadyConnected: false,
  })
  await expect(service.listAccounts('strike')).resolves.toEqual([])
})

it("says when a key's balances match a Strike account already connected", async () => {
  const { service, strike } = await setup({ current: '0.001', stacks: [{ name: 'House', amount: '0.002' }] })
  ;(await service.connectStrike({ apiKey: 'key' })).unwrap()
  expect((await service.checkStrike('another key')).unwrap().looksAlreadyConnected).toBe(true)
  strike({ current: '0.001', stacks: [{ name: 'House', amount: '0.003' }] })
  expect((await service.checkStrike('another key')).unwrap().looksAlreadyConnected).toBe(false)
})

it('reads the deprecated total when current is missing, and an account without BTC as empty', async () => {
  const { service, strike } = await setup({ total: '0.5' })
  expect((await service.checkStrike('key')).unwrap()).toEqual({
    mainSats: '50000000',
    stacks: [],
    looksAlreadyConnected: false,
  })
  strike(null)
  expect((await service.checkStrike('key')).unwrap()).toEqual({
    mainSats: '0',
    stacks: [],
    looksAlreadyConnected: false,
  })
})

it('connects with the chosen balances and counts only those', async () => {
  const { service } = await setup({
    current: '0.001',
    stacks: [
      { name: 'House', amount: '0.002' },
      { name: 'Travel', amount: '0.0004' },
    ],
  })
  const account = (
    await service.connectStrike({
      apiKey: 'key',
      displayName: 'My Strike',
      selection: { includeMain: false, includedStacks: ['House'], excludedStacks: ['Travel'], includeNewStacks: false },
    })
  ).unwrap()
  expect(account.balanceSats).toBe('200000')
  expect((await service.listStrikeBalances(account.id)).unwrap()).toEqual({
    includeNewStacks: false,
    balances: [
      { kind: 'main', name: '', balanceSats: '100000', included: false, isNew: false, isUnresolved: false },
      { kind: 'stack', name: 'House', balanceSats: '200000', included: true, isNew: false, isUnresolved: false },
      { kind: 'stack', name: 'Travel', balanceSats: '40000', included: false, isNew: false, isUnresolved: false },
    ],
  })
})

it('includes every Stack on the first refresh of an account connected before Stacks', async () => {
  const { service, strike } = await setup({ current: '0.001' })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  strike({ current: '0.001', stacks: [{ name: 'House', amount: '0.002' }] })
  expect((await service.refreshBalance(account.id)).unwrap().balanceSats).toBe('300000')
})

it('marks a Stack new when new Stacks are left out, until a saved choice includes it', async () => {
  const { service, strike } = await setup({ current: '0.001' })
  const account = (
    await service.connectStrike({ apiKey: 'key', selection: { ...allIncluded, includeNewStacks: false } })
  ).unwrap()
  strike({ current: '0.001', stacks: [{ name: 'Vacation', amount: '0.0002' }] })
  expect((await service.refreshBalance(account.id)).unwrap().balanceSats).toBe('100000')
  await expect(service.listNewStrikeStacks()).resolves.toEqual([
    { accountId: account.id, displayName: 'Strike', stackNames: ['Vacation'], needsReview: false },
  ])

  const selection = { ...allIncluded, includedStacks: ['Vacation'], includeNewStacks: false }
  expect((await service.setStrikeSelection(account.id, selection)).unwrap().balanceSats).toBe('120000')
  await expect(service.listNewStrikeStacks()).resolves.toEqual([])
})

it('stops pointing at a new Stack once it has been seen, without counting it', async () => {
  const { service, strike } = await setup({ current: '0.001' })
  const account = (
    await service.connectStrike({ apiKey: 'key', selection: { ...allIncluded, includeNewStacks: false } })
  ).unwrap()
  strike({ current: '0.001', stacks: [{ name: 'Vacation', amount: '0.0002' }] })
  await service.refreshBalance(account.id)
  await service.markStrikeStacksSeen(account.id)
  await expect(service.listNewStrikeStacks()).resolves.toEqual([])
  expect((await service.refreshBalance(account.id)).unwrap().balanceSats).toBe('100000')
})

it('keeps a new Stack out of the balance once a saved choice leaves it out', async () => {
  const { service, strike } = await setup({ current: '0.001' })
  const account = (
    await service.connectStrike({ apiKey: 'key', selection: { ...allIncluded, includeNewStacks: false } })
  ).unwrap()
  strike({ current: '0.001', stacks: [{ name: 'Vacation', amount: '0.0002' }] })
  await service.refreshBalance(account.id)
  const selection = { ...allIncluded, excludedStacks: ['Vacation'], includeNewStacks: false }
  ;(await service.setStrikeSelection(account.id, selection)).unwrap()
  await expect(service.listNewStrikeStacks()).resolves.toEqual([])
  expect((await service.refreshBalance(account.id)).unwrap().balanceSats).toBe('100000')
})

it('changes the selection from stored amounts and records the new balance', async () => {
  const { db, service } = await setup({ current: '0.001', stacks: [{ name: 'House', amount: '0.002' }] })
  const account = (await service.connectStrike({ apiKey: 'key', selection: allIncluded })).unwrap()
  const changed = (
    await service.setStrikeSelection(account.id, {
      includeMain: true,
      includedStacks: [],
      excludedStacks: ['House'],
      includeNewStacks: false,
    })
  ).unwrap()
  expect(changed.balanceSats).toBe('100000')
  expect((await service.listStrikeBalances(account.id)).unwrap().includeNewStacks).toBe(false)
  const snapshots = await db
    .select({ balanceSats: exchangeBalanceSnapshots.balanceSats })
    .from(exchangeBalanceSnapshots)
    .where(eq(exchangeBalanceSnapshots.accountId, account.id))
    .orderBy(asc(exchangeBalanceSnapshots.timestamp))
  expect(snapshots.at(-1)?.balanceSats).toBe('100000')
  const parts = await db
    .select({ name: strikeBalanceSnapshots.name, included: strikeBalanceSnapshots.included })
    .from(strikeBalanceSnapshots)
    .where(eq(strikeBalanceSnapshots.accountId, account.id))
  expect(parts).toContainEqual({ name: 'House', included: false })
})

it('keeps earlier choices when reconnecting without a new selection', async () => {
  const { service } = await setup({ current: '0.001', stacks: [{ name: 'House', amount: '0.002' }] })
  const account = (
    await service.connectStrike({
      apiKey: 'key',
      selection: { includeMain: true, includedStacks: [], excludedStacks: ['House'], includeNewStacks: true },
    })
  ).unwrap()
  const reconnected = (await service.connectStrike({ apiKey: 'new key', replaceAccountId: account.id })).unwrap()
  expect(reconnected.balanceSats).toBe('100000')
})

it("doesn't change a refreshed balance when Strike returns no BTC", async () => {
  const { service, strike } = await setup({ current: '0.001' })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  strike(null)
  expect((await service.refreshBalance(account.id)).unwrapErr().message).toBe(
    "Couldn't refresh your Strike balance right now. Please try again.",
  )
  expect((await service.listAccounts('strike'))[0]?.balanceSats).toBe('100000')
})

it("redraws balance history with today's Stack choices", async () => {
  const { service } = await setup({ current: '0.001', stacks: [{ name: 'House', amount: '0.002' }] })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  expect((await service.listBalanceSnapshots(account.id)).map((row) => row.balance_sats)).toEqual(['300000'])
  ;(await service.setStrikeSelection(account.id, { ...allIncluded, excludedStacks: ['House'] })).unwrap()
  // Leaving House out redraws every recorded day without it, so the change isn't a withdrawal.
  expect((await service.listBalanceSnapshots(account.id)).map((row) => row.balance_sats)).toEqual(['100000', '100000'])
})

it("redraws a closed Stack by the choice it had, and an open one by today's choice", async () => {
  const { service, strike } = await setup({
    current: '0.001',
    stacks: [
      { name: 'House', amount: '0.002' },
      { name: 'Old', amount: '0.004' },
    ],
  })
  const account = (
    await service.connectStrike({ apiKey: 'key', selection: { ...allIncluded, excludedStacks: ['Old'] } })
  ).unwrap()
  strike({ current: '0.005', stacks: [{ name: 'House', amount: '0.002' }] })
  ;(await service.refreshBalance(account.id)).unwrap()
  ;(await service.setStrikeSelection(account.id, { ...allIncluded, excludedStacks: ['House'] })).unwrap()
  // Old stays left out on the day it was read; House is left out everywhere now.
  expect((await service.listBalanceSnapshots(account.id)).map((row) => row.balance_sats)).toEqual([
    '100000',
    '500000',
    '500000',
  ])
})

it("leaves out a Stack it can't match and asks for a review until it's seen", async () => {
  const { service, strike } = await setup({ current: '0.001', stacks: [{ name: 'Vacation', amount: '0.002' }] })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  expect(account.balanceSats).toBe('300000')
  // Renamed and topped up between reads: the app can't tell it from a new Stack.
  strike({ current: '0.001', stacks: [{ name: 'Japan trip', amount: '0.003' }] })
  expect((await service.refreshBalance(account.id)).unwrap().balanceSats).toBe('100000')
  await expect(service.listNewStrikeStacks()).resolves.toEqual([
    { accountId: account.id, displayName: 'Strike', stackNames: ['Japan trip'], needsReview: true },
  ])
  await service.markStrikeStacksSeen(account.id)
  await expect(service.listNewStrikeStacks()).resolves.toEqual([])
  expect((await service.refreshBalance(account.id)).unwrap().balanceSats).toBe('100000')
})

it("carries a renamed Stack's history to its new name, so leaving it out redraws its past", async () => {
  const { service, strike } = await setup({ current: '0.001', stacks: [{ name: 'Tokyo', amount: '0.002' }] })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  strike({ current: '0.001', stacks: [{ name: 'Japan', amount: '0.002' }] })
  ;(await service.refreshBalance(account.id)).unwrap()
  ;(await service.setStrikeSelection(account.id, { ...allIncluded, excludedStacks: ['Japan'] })).unwrap()
  const history = (await service.listBalanceSnapshots(account.id)).map((row) => row.balance_sats)
  expect(history.length).toBeGreaterThan(0)
  expect(history.every((sats) => sats === '100000')).toBe(true)
})

it('keeps refreshing when a Stack is renamed to the name of one closed earlier', async () => {
  const { service, strike } = await setup({
    current: '0.001',
    stacks: [
      { name: 'Spring', amount: '0.002' },
      { name: 'Trip', amount: '0.004' },
    ],
  })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  strike({ current: '0.001', stacks: [{ name: 'Spring', amount: '0.002' }] })
  ;(await service.refreshBalance(account.id)).unwrap()
  strike({ current: '0.001', stacks: [{ name: 'Trip', amount: '0.002' }] })
  ;(await service.refreshBalance(account.id)).unwrap()
  strike({ current: '0.002', stacks: [{ name: 'Trip', amount: '0.002' }] })
  expect((await service.refreshBalance(account.id)).unwrap().balanceSats).toBe('400000')
})

it('starts a reconnect from the earlier choices carried over to a renamed Stack', async () => {
  const { service, strike } = await setup({ current: '0.001', stacks: [{ name: 'Tokyo', amount: '0.002' }] })
  const account = (
    await service.connectStrike({
      apiKey: 'key',
      selection: { includeMain: true, includedStacks: [], excludedStacks: ['Tokyo'], includeNewStacks: true },
    })
  ).unwrap()
  strike({ current: '0.001', stacks: [{ name: 'Japan', amount: '0.002' }] })
  expect((await service.checkStrike('new key', account.id)).unwrap().reconnect).toEqual({
    includeNewStacks: true,
    balances: [
      { kind: 'main', name: '', balanceSats: '100000', included: true, isNew: false, isUnresolved: false },
      { kind: 'stack', name: 'Japan', balanceSats: '200000', included: false, isNew: false, isUnresolved: false },
    ],
  })
})

it('fails a refresh when Strike sends a BTC entry without an amount, keeping the last balance', async () => {
  const { service, strike } = await setup({ current: '0.001', stacks: [{ name: 'House', amount: '0.002' }] })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  strike({ stacks: [{ name: 'House', amount: '0.002' }] })
  expect((await service.refreshBalance(account.id)).isErr()).toBe(true)
  expect((await service.listAccounts('strike'))[0]?.balanceSats).toBe('300000')
})

it('counts moves into a left-out Stack as bitcoin leaving, in imported statement rows', async () => {
  const { service } = await setup({ current: '0.001', stacks: [{ name: 'Savings', amount: '0' }] })
  const account = (
    await service.connectStrike({ apiKey: 'key', selection: { ...allIncluded, excludedStacks: ['Savings'] } })
  ).unwrap()
  const tx = (externalId: string, amountBtc: string, description: string, type = 'stack transfer') => ({
    externalId,
    transactedAt: '2026-10-07T18:59:52.000Z',
    type,
    amountBtc,
    description,
    statementMonth: '2026-10',
  })
  ;(
    await service.importStatementTransactions({
      accountId: account.id,
      transactions: [
        tx('buy', '0.001', '', 'purchase'),
        tx('in-stack', '0.0002', 'To Savings'),
        tx('in-main', '-0.0002', 'From bitcoin balance'),
      ],
    })
  ).unwrap()
  // The account page still lists every imported row; statements and charts drop the left-out Stack's side.
  expect((await service.listStatementTransactions(account.id)).map((row) => row.externalId).sort()).toEqual([
    'buy',
    'in-main',
    'in-stack',
  ])
  expect((await service.listCountedStatementTransactions(account.id)).map((row) => row.externalId).sort()).toEqual([
    'buy',
    'in-main',
  ])
})

it('counts moves for a closed Stack by the last choice it had', async () => {
  const { service, strike } = await setup({ current: '0.001', stacks: [{ name: 'Savings', amount: '0' }] })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  // Left out after being counted, then closed: its later choice is the one that applies.
  ;(await service.setStrikeSelection(account.id, { ...allIncluded, excludedStacks: ['Savings'] })).unwrap()
  strike({ current: '0.001' })
  ;(await service.refreshBalance(account.id)).unwrap()
  const tx = (externalId: string, amountBtc: string, description: string) => ({
    externalId,
    transactedAt: '2026-10-07T18:59:52.000Z',
    type: 'stack transfer',
    amountBtc,
    description,
    statementMonth: '2026-10',
  })
  ;(
    await service.importStatementTransactions({
      accountId: account.id,
      transactions: [tx('in-stack', '0.0002', 'To Savings'), tx('in-main', '-0.0002', 'From bitcoin balance')],
    })
  ).unwrap()
  expect((await service.listCountedStatementTransactions(account.id)).map((row) => row.externalId)).toEqual(['in-main'])
})

it('reads a long Stack history without loading every past part', async () => {
  const { service, db } = await setup({
    current: '0.001',
    stacks: [
      { name: 'Savings', amount: '0.001' },
      { name: 'House', amount: '0.001' },
    ],
  })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  const reads = 200
  const timestamps = Array.from({ length: reads }, (_, i) => new Date(Date.UTC(2026, 0, 1, 0, 15 * i)).toISOString())
  await db
    .insert(exchangeBalanceSnapshots)
    .values(timestamps.map((timestamp) => ({ accountId: account.id, timestamp, balanceSats: '300000' })))
  await db.insert(strikeBalanceSnapshots).values(
    timestamps.flatMap((timestamp) =>
      (['main', 'Savings', 'House'] as const).map((name) => ({
        accountId: account.id,
        timestamp,
        kind: name === 'main' ? ('main' as const) : ('stack' as const),
        name: name === 'main' ? '' : name,
        balanceSats: '100000',
        included: true,
      })),
    ),
  )
  ;(
    await service.importStatementTransactions({
      accountId: account.id,
      transactions: [
        {
          externalId: 'in-stack',
          transactedAt: '2026-10-07T18:59:52.000Z',
          type: 'stack transfer',
          amountBtc: '0.0002',
          description: 'To Savings',
          statementMonth: '2026-10',
        },
      ],
    })
  ).unwrap()
  // Count the rows SQLite hands back, so a query that loads every past part fails here.
  let rowsRead = 0
  const execute = db.$client.execute.bind(db.$client)
  vi.spyOn(db.$client, 'execute').mockImplementation(async (...args: Parameters<typeof execute>) => {
    const result = await execute(...args)
    rowsRead += result.rows.length
    return result
  })
  await service.listCountedStatementTransactions(account.id)
  expect(rowsRead).toBeLessThan(20)
  rowsRead = 0
  await service.listBalanceSnapshots(account.id)
  // One row per snapshot and one per read, not one per part.
  expect(rowsRead).toBeLessThan(reads * 2 + 20)
})

it('drops main balance rows from imported history when the main balance is left out', async () => {
  const { service } = await setup({ current: '0.001', stacks: [{ name: 'Savings', amount: '0.0002' }] })
  const account = (
    await service.connectStrike({ apiKey: 'key', selection: { ...allIncluded, includeMain: false } })
  ).unwrap()
  const tx = (externalId: string, amountBtc: string, description: string, type = 'stack transfer') => ({
    externalId,
    transactedAt: '2026-10-07T18:59:52.000Z',
    type,
    amountBtc,
    description,
    statementMonth: '2026-10',
  })
  ;(
    await service.importStatementTransactions({
      accountId: account.id,
      transactions: [
        tx('buy', '0.001', '', 'purchase'),
        tx('in-stack', '0.0002', 'To Savings'),
        tx('in-main', '-0.0002', 'From bitcoin balance'),
      ],
    })
  ).unwrap()
  expect((await service.listCountedStatementTransactions(account.id)).map((row) => row.externalId)).toEqual([
    'in-stack',
  ])
})

it('summarizes each imported month by row count and net bitcoin, with fees already inside the amounts', async () => {
  const { service } = await setup({ current: '0.001' })
  const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
  const tx = (externalId: string, statementMonth: string, amountBtc: string, feeBtc?: string) => ({
    externalId,
    transactedAt: `${statementMonth}-15T12:00:00.000Z`,
    type: 'purchase',
    amountBtc,
    feeBtc,
    statementMonth,
  })
  ;(
    await service.importStatementTransactions({
      accountId: account.id,
      transactions: [tx('a', '2026-10', '0.05'), tx('b', '2026-10', '-0.01', '0.0001'), tx('c', '2026-11', '0.002')],
    })
  ).unwrap()
  await expect(service.listStatementMonths(account.id)).resolves.toEqual([
    { statementMonth: '2026-11', transactions: 1, netSats: '200000' },
    // Strike's statements total "Amount BTC" alone: a row's fee is already part of its amount.
    { statementMonth: '2026-10', transactions: 2, netSats: '4000000' },
  ])
})

describe('importedHistoryGap', () => {
  const tx = (externalId: string, day: string, amountBtc: string, type: string, description = '') => ({
    externalId,
    transactedAt: `2026-10-${day}T12:00:00.000Z`,
    type,
    amountBtc,
    description,
    statementMonth: '2026-10',
  })

  async function connectWithSavingsLeftOut() {
    const { service } = await setup({ current: '0.04', stacks: [{ name: 'Savings', amount: '0.02' }] })
    const account = (
      await service.connectStrike({ apiKey: 'key', selection: { ...allIncluded, excludedStacks: ['Savings'] } })
    ).unwrap()
    return { service, account }
  }

  it("is off by the left-out Stack when a monthly statement can't say which side was the Stack", async () => {
    const { service, account } = await connectWithSavingsLeftOut()
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [
          tx('buy', '02', '0.05', 'purchase'),
          tx('out', '07', '-0.02', 'stack transfer'),
          tx('in', '07', '0.02', 'stack transfer'),
          tx('buy2', '20', '0.01', 'purchase'),
        ],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toEqual({ gapSats: '-2000000', stackMoves: true })
  })

  it('ties when the activity export names the Stack', async () => {
    const { service, account } = await connectWithSavingsLeftOut()
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [
          tx('buy', '02', '0.05', 'purchase'),
          tx('out', '07', '-0.02', 'stack transfer', 'From bitcoin balance'),
          tx('in', '07', '0.02', 'stack transfer', 'To Savings'),
          tx('buy2', '20', '0.01', 'purchase'),
        ],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toBeNull()
  })

  it('ties once the activity export is imported over a monthly statement', async () => {
    const { service, account } = await connectWithSavingsLeftOut()
    const rows = (out: string, into: string) => [
      tx('buy', '02', '0.05', 'purchase'),
      tx('out', '07', '-0.02', 'stack transfer', out),
      tx('in', '07', '0.02', 'stack transfer', into),
      tx('buy2', '20', '0.01', 'purchase'),
    ]
    ;(await service.importStatementTransactions({ accountId: account.id, transactions: rows('', '') })).unwrap()
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: rows('From bitcoin balance', 'To Savings'),
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toBeNull()
  })

  // An account connected before this release first recorded only its main balance.
  async function connectedBeforeStacks(btc: { current: string; stacks?: Array<{ name: string; amount: string }> }) {
    const { service, db } = await setup(btc)
    const account = (await service.connectStrike({ apiKey: 'key' })).unwrap()
    await db
      .insert(exchangeBalanceSnapshots)
      .values({ accountId: account.id, timestamp: '2026-11-01T00:00:00.000Z', balanceSats: '4000000' })
    return { service, db, account }
  }

  it('skips an account connected before Stacks that has a Stack, since its first balance left the Stack out', async () => {
    const { service, account } = await connectedBeforeStacks({
      current: '0.04',
      stacks: [{ name: 'Savings', amount: '0.02' }],
    })
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [tx('buy', '02', '0.03', 'purchase')],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toBeNull()
  })

  it('still checks an account connected before Stacks that never had one', async () => {
    const { service, account } = await connectedBeforeStacks({ current: '0.04' })
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [tx('buy', '02', '0.03', 'purchase')],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toEqual({ gapSats: '1000000', stackMoves: false })
  })

  it('compares against the first recorded balance, not the first read after the update', async () => {
    // Connected with 0.04 before the update, bought 0.01 more, then the update read 0.05.
    const { service, account } = await connectedBeforeStacks({ current: '0.05' })
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [{ ...tx('buy', '02', '0.01', 'purchase'), transactedAt: '2026-11-15T12:00:00.000Z' }],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toBeNull()
  })

  it("skips an account whose Stacks haven't been read since the update", async () => {
    const { service, db, account } = await connectedBeforeStacks({ current: '0.04' })
    await db.delete(strikeBalanceSnapshots).where(eq(strikeBalanceSnapshots.accountId, account.id))
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [tx('buy', '02', '0.03', 'purchase')],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toBeNull()
  })

  it('finds a gap when every imported row belongs to a part that is left out', async () => {
    const { service } = await setup({ current: '0.04', stacks: [{ name: 'Savings', amount: '0.02' }] })
    const account = (
      await service.connectStrike({ apiKey: 'key', selection: { ...allIncluded, includeMain: false } })
    ).unwrap()
    // Only a main balance purchase: the move that funded Savings is missing.
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [tx('buy', '02', '0.06', 'purchase')],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toEqual({ gapSats: '2000000', stackMoves: false })
  })

  it("doesn't blame a later Stack move for a gap before the account was connected", async () => {
    const { service, account } = await connectWithSavingsLeftOut()
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [
          tx('buy', '02', '0.03', 'purchase'),
          { ...tx('later', '02', '-0.01', 'stack transfer'), transactedAt: '2099-01-02T12:00:00.000Z' },
        ],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toEqual({ gapSats: '1000000', stackMoves: false })
  })

  it('has nothing to compare when every imported row comes after the account was connected', async () => {
    const { service, account } = await connectWithSavingsLeftOut()
    ;(
      await service.importStatementTransactions({
        accountId: account.id,
        transactions: [{ ...tx('later', '02', '0.01', 'purchase'), transactedAt: '2099-01-02T12:00:00.000Z' }],
      })
    ).unwrap()
    await expect(service.importedHistoryGap(account.id)).resolves.toBeNull()
  })

  it('has nothing to compare without imported rows', async () => {
    const { service, account } = await connectWithSavingsLeftOut()
    await expect(service.importedHistoryGap(account.id)).resolves.toBeNull()
  })
})
