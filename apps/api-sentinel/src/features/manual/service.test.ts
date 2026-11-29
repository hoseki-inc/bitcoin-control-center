import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MANUAL_BALANCE_ERROR, MANUAL_TRANSACTION_ERROR, MAX_MANUAL_SATS } from '@hoseki/packages/lib/manual-amounts'
import pino from 'pino'
import { describe, expect, it, onTestFinished } from 'vitest'
import { openDrizzleDatabase } from '../../db/drizzle'
import { manualAccounts, manualBalanceSnapshots, settings } from '../../db/schema'
import { ManualService } from './service'

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'sentinel-concurrency-'))
  const logger = pino({ level: 'silent' })
  const database = await openDrizzleDatabase(directory, logger)
  onTestFinished(() => {
    database.$client.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { db: database, service: new ManualService({ db: database, logger }) }
}

it('allows concurrent account creation without dropping accounts or snapshots', async () => {
  const { db, service } = await setup()
  const results = await Promise.all(
    ['A', 'B', 'C'].map(async (displayName) =>
      service.createAccount({ displayName, balanceSats: '0', balanceAsOf: '2026-01-01' }),
    ),
  )
  expect(results.every((result) => result.isOk())).toBe(true)
  await expect(service.listAccounts()).resolves.toHaveLength(3)
  await expect(db.select().from(manualBalanceSnapshots)).resolves.toHaveLength(3)
})

it('serializes balance reads and writes with concurrent queries and native batches', async () => {
  const { db, service } = await setup()
  const account = (
    await service.createAccount({ displayName: 'Wallet', balanceSats: '0', balanceAsOf: '2026-01-01' })
  ).unwrap()
  const results = await Promise.all([
    service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '10',
      transactedAt: '2026-01-02',
      addToBalance: true,
    }),
    service.listAccounts(),
    db.batch([db.insert(settings).values({ key: 'test', value: 'value' })]),
    service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '20',
      transactedAt: '2026-01-03',
      addToBalance: true,
    }),
  ])
  expect(results[0].isOk()).toBe(true)
  expect(results[3].isOk()).toBe(true)
  expect((await service.getAccount(account.id))?.balanceSats).toBe('30')
  await expect(service.listTransactions(account.id)).resolves.toHaveLength(2)
})

it('does not let concurrent transactions exceed the stored balance', async () => {
  const { service } = await setup()
  const account = (
    await service.createAccount({ displayName: 'Wallet', balanceSats: '10', balanceAsOf: '2026-01-01' })
  ).unwrap()
  const results = await Promise.all(
    [1, 2].map(async () =>
      service.addTransaction({
        accountId: account.id,
        type: 'buy',
        amountSats: '10',
        transactedAt: '2026-01-02',
      }),
    ),
  )
  expect(results.map((result) => result.isOk())).toEqual([true, false])
  await expect(service.listTransactions(account.id)).resolves.toHaveLength(1)
})

it('releases queued work after a transaction rolls back and hides its partial writes', async () => {
  const { db, service } = await setup()
  const results = await Promise.allSettled([
    db.transaction(async (tx) => {
      await tx.insert(manualAccounts).values({ id: 'rolled-back', displayName: 'Rollback' })
      throw new Error('Synthetic rollback')
    }),
    db.select({ id: manualAccounts.id }).from(manualAccounts).execute(),
    service.createAccount({ displayName: 'Survives', balanceSats: '1', balanceAsOf: '2026-01-01' }),
  ])
  expect(results[0]).toMatchObject({ status: 'rejected', reason: new Error('Synthetic rollback') })
  expect(results[1]).toEqual({ status: 'fulfilled', value: [] })
  expect((await service.listAccounts()).map((account) => account.displayName)).toEqual(['Survives'])
})

it('returns the renamed row and reports not found when a concurrent deletion wins', async () => {
  const { service } = await setup()
  const account = (
    await service.createAccount({ displayName: 'Wallet', balanceSats: '10', balanceAsOf: '2026-01-01' })
  ).unwrap()
  const renamed = await service.renameAccount({ accountId: account.id, displayName: 'Renamed' })
  expect(renamed.unwrap()).toEqual({ ...account, displayName: 'Renamed' })
  const [removed, missing] = await Promise.all([
    service.removeAccount(account.id),
    service.renameAccount({ accountId: account.id, displayName: 'Too late' }),
  ])
  expect(removed.isOk()).toBe(true)
  expect(missing.unwrapErr().message).toBe('Manual account not found')
})

describe('portfolio history entries', () => {
  const history = async (service: ManualService, accountIds?: string[]): Promise<Array<[string, string]>> =>
    (await service.getHistoryEntries(accountIds)).map(({ timestamp, value }) => [
      timestamp.toISOString(),
      value.toString(),
    ])

  it('starts the balance on the date it was entered', async () => {
    const { service } = await setup()
    await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-02T12:00:00.000Z' })
    await expect(history(service)).resolves.toEqual([['2026-09-02T12:00:00.000Z', '5000']])
  })

  it('moves the balance on the dates it was updated or added to', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-02T12:00:00.000Z' })
    ).unwrap()
    await service.updateBalance({ accountId: account.id, balanceSats: '8000', balanceAsOf: '2026-09-04T12:00:00.000Z' })
    await service.addTransaction({
      accountId: account.id,
      type: 'sell',
      amountSats: '1000',
      transactedAt: '2026-09-05T12:00:00.000Z',
      addToBalance: true,
    })
    await expect(history(service)).resolves.toEqual([
      ['2026-09-02T12:00:00.000Z', '5000'],
      ['2026-09-04T12:00:00.000Z', '3000'],
      ['2026-09-05T12:00:00.000Z', '-1000'],
    ])
  })

  it('shows transactions logged before the entered date as part of that balance', async () => {
    const { db, service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-02T12:00:00.000Z' })
    ).unwrap()
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '2000',
      transactedAt: '2026-08-01T12:00:00.000Z',
    })
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-03T12:00:00.000Z',
    })
    await expect(db.select().from(manualBalanceSnapshots)).resolves.toHaveLength(1)
    await expect(history(service)).resolves.toEqual([
      ['2026-08-01T12:00:00.000Z', '2000'],
      ['2026-09-02T12:00:00.000Z', '3000'],
    ])
  })

  it('lets a balance entered for an earlier date replace the ones saved after it', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    for (const day of ['02', '03', '04', '05', '06', '07', '08']) {
      await service.recordSnapshot(account.id, `2026-09-${day}T15:00:00.000Z`)
    }
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-05T12:00:00.000Z',
      addToBalance: true,
    })
    await service.updateBalance({ accountId: account.id, balanceSats: '9000', balanceAsOf: '2026-09-07T12:00:00.000Z' })
    await expect(history(service)).resolves.toEqual([
      ['2026-09-01T12:00:00.000Z', '5000'],
      ['2026-09-05T12:00:00.000Z', '1000'],
      ['2026-09-07T12:00:00.000Z', '3000'],
    ])
  })

  it('adds a back-dated amount to the balances saved after it instead of replacing them', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    await service.updateBalance({ accountId: account.id, balanceSats: '9000', balanceAsOf: '2026-09-08T12:00:00.000Z' })
    const buy = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-05T12:00:00.000Z',
      addToBalance: true,
    })
    expect((await service.getAccount(account.id))?.balanceSats).toBe('10000')
    await expect(history(service)).resolves.toEqual([
      ['2026-09-01T12:00:00.000Z', '5000'],
      ['2026-09-05T12:00:00.000Z', '1000'],
      ['2026-09-08T12:00:00.000Z', '4000'],
    ])

    // Deleting it takes the amount back out of the same dates.
    expect((await service.deleteTransaction({ transactionId: buy.unwrap().id, removeFromBalance: true })).isOk()).toBe(
      true,
    )
    expect((await service.getAccount(account.id))?.balanceSats).toBe('9000')
    await expect(history(service)).resolves.toEqual([
      ['2026-09-01T12:00:00.000Z', '5000'],
      ['2026-09-08T12:00:00.000Z', '4000'],
    ])
  })

  it('adds a back-dated amount once to a balance saved at the same time', async () => {
    const { db, service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-01T12:00:00.000Z',
      addToBalance: true,
    })
    await expect(
      db
        .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
        .from(manualBalanceSnapshots),
    ).resolves.toEqual([{ timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '6000' }])
  })

  it('does not save a balance when deleting a transaction from before the first one', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-10T12:00:00.000Z' })
    ).unwrap()
    const first = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-01T12:00:00.000Z',
    })
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '2000',
      transactedAt: '2026-09-05T12:00:00.000Z',
    })
    await service.deleteTransaction({ transactionId: first.unwrap().id, removeFromBalance: true })
    await expect(history(service)).resolves.toEqual([
      ['2026-09-05T12:00:00.000Z', '2000'],
      ['2026-09-10T12:00:00.000Z', '2000'],
    ])
  })

  it('takes a deleted amount out from its date after a correction dated before it', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    const buy = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-05T12:00:00.000Z',
      addToBalance: true,
    })
    await service.updateBalance({ accountId: account.id, balanceSats: '7000', balanceAsOf: '2026-09-03T12:00:00.000Z' })
    await service.deleteTransaction({ transactionId: buy.unwrap().id, removeFromBalance: true })
    expect((await service.getAccount(account.id))?.balanceSats).toBe('6000')
    await expect(history(service)).resolves.toEqual([
      ['2026-09-01T12:00:00.000Z', '5000'],
      ['2026-09-03T12:00:00.000Z', '2000'],
      ['2026-09-05T12:00:00.000Z', '-1000'],
    ])
  })

  it('keeps earlier logged transactions when a buy before the first balance is added and deleted', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-02T12:00:00.000Z' })
    ).unwrap()
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '2000',
      transactedAt: '2026-08-10T12:00:00.000Z',
    })
    const buy = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-08-01T12:00:00.000Z',
      addToBalance: true,
    })
    await expect(history(service)).resolves.toEqual([
      ['2026-08-01T12:00:00.000Z', '1000'],
      ['2026-08-10T12:00:00.000Z', '2000'],
      ['2026-09-02T12:00:00.000Z', '3000'],
    ])
    await service.deleteTransaction({ transactionId: buy.unwrap().id, removeFromBalance: true })
    await expect(history(service)).resolves.toEqual([
      ['2026-08-10T12:00:00.000Z', '2000'],
      ['2026-09-02T12:00:00.000Z', '3000'],
    ])
  })

  it('keeps a balance saved while background collection was running', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    // Collection starts just before midnight; the user saves 8000 just after it.
    await service.updateBalance({ accountId: account.id, balanceSats: '8000', balanceAsOf: '2026-09-05T00:00:05.000Z' })
    await service.recordSnapshot(account.id, '2026-09-04T23:59:50.000Z')
    await expect(history(service)).resolves.toEqual([
      ['2026-09-01T12:00:00.000Z', '5000'],
      ['2026-09-05T00:00:05.000Z', '3000'],
    ])

    // Later collections save the current balance, not a stale one.
    await service.recordSnapshot(account.id, '2026-09-05T00:15:00.000Z')
    await expect(history(service)).resolves.toHaveLength(2)
  })

  it.each(['sell', 'transfer_out'] as const)(
    'refuses a checked %s that exceeds the live balance and writes nothing',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '50000000',
          balanceAsOf: '2026-11-10T12:00:00.000Z',
        })
      ).unwrap()
      await service.recordSnapshot(account.id, '2026-11-12T15:00:00.000Z')

      const result = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '80000000',
        transactedAt: '2026-11-15T12:00:00.000Z',
        addToBalance: true,
      })

      expect(result.unwrapErr().message).toBe(
        'This would take the balance below zero. Update the balance first, then log the sell.',
      )
      const after = await service.getAccount(account.id)
      expect(after?.balanceSats).toBe('50000000')
      expect(after?.balanceAsOf).toBe('2026-11-10T12:00:00.000Z')
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([
        { timestamp: '2026-11-10T12:00:00.000Z', balanceSats: '50000000' },
        { timestamp: '2026-11-12T15:00:00.000Z', balanceSats: '50000000' },
      ])
      await expect(history(service)).resolves.toEqual([['2026-11-10T12:00:00.000Z', '50000000']])
    },
  )

  it.each(['sell', 'transfer_out'] as const)(
    'returns the dated message for a back-dated checked %s even when the live balance would also go below zero',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '6000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '2000',
        balanceAsOf: '2026-09-03T12:00:00.000Z',
      })
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '4000',
        balanceAsOf: '2026-09-05T12:00:00.000Z',
      })

      const result = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '5000',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      })

      expect(result.unwrapErr().message).toBe(
        'This would take the balance on Sep 3, 2026 below zero. Update the balance first, then log the sell.',
      )
      const after = await service.getAccount(account.id)
      expect(after?.balanceSats).toBe('4000')
      expect(after?.balanceAsOf).toBe('2026-09-05T12:00:00.000Z')
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([
        { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '6000' },
        { timestamp: '2026-09-03T12:00:00.000Z', balanceSats: '2000' },
        { timestamp: '2026-09-05T12:00:00.000Z', balanceSats: '4000' },
      ])
    },
  )

  it.each(['sell', 'transfer_out'] as const)(
    'names the earliest failing date when multiple later saved balances would go below zero on a checked %s',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '5000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '1000',
        balanceAsOf: '2026-09-03T12:00:00.000Z',
      })
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '2000',
        balanceAsOf: '2026-09-04T12:00:00.000Z',
      })
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '10000',
        balanceAsOf: '2026-09-05T12:00:00.000Z',
      })

      const result = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '3000',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      })

      expect(result.unwrapErr().message).toBe(
        'This would take the balance on Sep 3, 2026 below zero. Update the balance first, then log the sell.',
      )
      const after = await service.getAccount(account.id)
      expect(after?.balanceSats).toBe('10000')
      expect(after?.balanceAsOf).toBe('2026-09-05T12:00:00.000Z')
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([
        { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '5000' },
        { timestamp: '2026-09-03T12:00:00.000Z', balanceSats: '1000' },
        { timestamp: '2026-09-04T12:00:00.000Z', balanceSats: '2000' },
        { timestamp: '2026-09-05T12:00:00.000Z', balanceSats: '10000' },
      ])
    },
  )

  it.each(['sell', 'transfer_out'] as const)(
    'accepts a valid checked %s dated before the first saved balance and restores it on ticked delete',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '5000',
          balanceAsOf: '2026-09-10T12:00:00.000Z',
        })
      ).unwrap()

      const added = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '2000',
        transactedAt: '2026-09-01T12:00:00.000Z',
        addToBalance: true,
      })

      expect(added.isOk()).toBe(true)
      expect((await service.getAccount(account.id))?.balanceSats).toBe('3000')
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([{ timestamp: '2026-09-10T12:00:00.000Z', balanceSats: '3000' }])

      const deleted = await service.deleteTransaction({ transactionId: added.unwrap().id, removeFromBalance: true })
      expect(deleted.isOk()).toBe(true)
      expect((await service.getAccount(account.id))?.balanceSats).toBe('5000')
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([{ timestamp: '2026-09-10T12:00:00.000Z', balanceSats: '5000' }])
      await expect(history(service)).resolves.toEqual([['2026-09-10T12:00:00.000Z', '5000']])
    },
  )

  it.each(['sell', 'transfer_out'] as const)(
    'refuses a back-dated checked %s when a later saved balance would go below zero',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '5000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '2000',
        balanceAsOf: '2026-09-03T12:00:00.000Z',
      })
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '10000',
        balanceAsOf: '2026-09-05T12:00:00.000Z',
      })

      const result = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '5000',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      })

      expect(result.unwrapErr().message).toBe(
        'This would take the balance on Sep 3, 2026 below zero. Update the balance first, then log the sell.',
      )
      const after = await service.getAccount(account.id)
      expect(after?.balanceSats).toBe('10000')
      expect(after?.balanceAsOf).toBe('2026-09-05T12:00:00.000Z')
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([
        { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '5000' },
        { timestamp: '2026-09-03T12:00:00.000Z', balanceSats: '2000' },
        { timestamp: '2026-09-05T12:00:00.000Z', balanceSats: '10000' },
      ])
    },
  )

  it.each(['sell', 'transfer_out'] as const)(
    'refuses a back-dated checked %s when the saved balance at or before its date would go below zero',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '2000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '10000',
        balanceAsOf: '2026-09-05T12:00:00.000Z',
      })

      const between = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '5000',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      })
      expect(between.unwrapErr().message).toBe(
        'This would take the balance on Sep 2, 2026 below zero. Update the balance first, then log the sell.',
      )

      const sameTimestamp = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '5000',
        transactedAt: '2026-09-01T12:00:00.000Z',
        addToBalance: true,
      })
      expect(sameTimestamp.unwrapErr().message).toBe(
        'This would take the balance on Sep 1, 2026 below zero. Update the balance first, then log the sell.',
      )

      const beforeFirst = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '5000',
        transactedAt: '2026-08-25T12:00:00.000Z',
        addToBalance: true,
      })
      expect(beforeFirst.unwrapErr().message).toBe(
        'This would take the balance on Sep 1, 2026 below zero. Update the balance first, then log the sell.',
      )

      const after = await service.getAccount(account.id)
      expect(after?.balanceSats).toBe('10000')
      expect(after?.balanceAsOf).toBe('2026-09-05T12:00:00.000Z')
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([
        { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '2000' },
        { timestamp: '2026-09-05T12:00:00.000Z', balanceSats: '10000' },
      ])
    },
  )

  it.each(['sell', 'transfer_out'] as const)(
    'accepts a checked %s equal to the balance and restores it exactly on ticked delete',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '5000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      await service.recordSnapshot(account.id, '2026-09-03T15:00:00.000Z')

      const added = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '5000',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      })
      expect(added.isOk()).toBe(true)
      expect((await service.getAccount(account.id))?.balanceSats).toBe('0')
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([
        { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '5000' },
        { timestamp: '2026-09-02T12:00:00.000Z', balanceSats: '0' },
        { timestamp: '2026-09-03T15:00:00.000Z', balanceSats: '0' },
      ])

      const deleted = await service.deleteTransaction({ transactionId: added.unwrap().id, removeFromBalance: true })
      expect(deleted.isOk()).toBe(true)
      expect((await service.getAccount(account.id))?.balanceSats).toBe('5000')
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([
        { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '5000' },
        { timestamp: '2026-09-02T12:00:00.000Z', balanceSats: '5000' },
        { timestamp: '2026-09-03T15:00:00.000Z', balanceSats: '5000' },
      ])
      await expect(history(service)).resolves.toEqual([['2026-09-01T12:00:00.000Z', '5000']])
    },
  )

  it.each(['sell', 'transfer_out'] as const)(
    'accepts a back-dated checked %s equal to a smaller later saved balance and restores it on ticked delete',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '5000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '2000',
        balanceAsOf: '2026-09-03T12:00:00.000Z',
      })
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '10000',
        balanceAsOf: '2026-09-05T12:00:00.000Z',
      })

      const added = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '2000',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      })
      expect(added.isOk()).toBe(true)
      expect((await service.getAccount(account.id))?.balanceSats).toBe('8000')
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots)
          .orderBy(manualBalanceSnapshots.timestamp),
      ).resolves.toEqual([
        { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '5000' },
        { timestamp: '2026-09-02T12:00:00.000Z', balanceSats: '3000' },
        { timestamp: '2026-09-03T12:00:00.000Z', balanceSats: '0' },
        { timestamp: '2026-09-05T12:00:00.000Z', balanceSats: '8000' },
      ])

      const deleted = await service.deleteTransaction({ transactionId: added.unwrap().id, removeFromBalance: true })
      expect(deleted.isOk()).toBe(true)
      expect((await service.getAccount(account.id))?.balanceSats).toBe('10000')
      await expect(history(service)).resolves.toEqual([
        ['2026-09-01T12:00:00.000Z', '5000'],
        ['2026-09-03T12:00:00.000Z', '-3000'],
        ['2026-09-05T12:00:00.000Z', '8000'],
      ])
    },
  )

  it.each(['sell', 'transfer_out'] as const)(
    'still accepts an unticked %s larger than the balance without moving the balance',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '5000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()

      const added = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '8000',
        transactedAt: '2026-09-02T12:00:00.000Z',
      })
      expect(added.isOk()).toBe(true)
      const after = await service.getAccount(account.id)
      expect(after?.balanceSats).toBe('5000')
      expect(after?.balanceAsOf).toBe('2026-09-01T12:00:00.000Z')
      await expect(service.listTransactions(account.id)).resolves.toHaveLength(1)
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots),
      ).resolves.toEqual([{ timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '5000' }])
    },
  )

  it('clamps saved balances at zero when a ticked delete removes more than they hold', async () => {
    const { db, service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '3000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    await service.addTransaction({
      accountId: account.id,
      type: 'sell',
      amountSats: '4000',
      transactedAt: '2026-09-01T13:00:00.000Z',
    })
    const buy = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '4000',
      transactedAt: '2026-09-02T12:00:00.000Z',
    })
    await service.updateBalance({
      accountId: account.id,
      balanceSats: '2000',
      balanceAsOf: '2026-09-03T12:00:00.000Z',
    })

    const deleted = await service.deleteTransaction({ transactionId: buy.unwrap().id, removeFromBalance: true })
    expect(deleted.isOk()).toBe(true)
    expect((await service.getAccount(account.id))?.balanceSats).toBe('0')
    await expect(
      db
        .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
        .from(manualBalanceSnapshots)
        .orderBy(manualBalanceSnapshots.timestamp),
    ).resolves.toEqual([
      { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '3000' },
      { timestamp: '2026-09-02T12:00:00.000Z', balanceSats: '0' },
      { timestamp: '2026-09-03T12:00:00.000Z', balanceSats: '0' },
    ])
    await expect(history(service)).resolves.toEqual([
      ['2026-09-01T12:00:00.000Z', '3000'],
      ['2026-09-02T12:00:00.000Z', '-3000'],
    ])
  })

  it('does not let concurrent checked sells take the balance below zero', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    const results = await Promise.all(
      [1, 2].map(async () =>
        service.addTransaction({
          accountId: account.id,
          type: 'sell',
          amountSats: '3000',
          transactedAt: '2026-09-02T12:00:00.000Z',
          addToBalance: true,
        }),
      ),
    )
    expect(results.map((result) => result.isOk())).toEqual([true, false])
    expect(results[1]?.unwrapErr().message).toBe(
      'This would take the balance below zero. Update the balance first, then log the sell.',
    )
    expect((await service.getAccount(account.id))?.balanceSats).toBe('2000')
    await expect(service.listTransactions(account.id)).resolves.toHaveLength(1)
  })

  it('counts a transaction logged at the same time as the first balance as part of it', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-01T12:00:00.000Z',
    })
    const total = (await service.getHistoryEntries()).reduce((sum, entry) => sum + entry.value, 0n)
    expect(total).toBe(5000n)
  })

  it('collects nothing for an account that no longer exists', async () => {
    const { db, service } = await setup()
    await service.recordSnapshot('missing', '2026-09-01T12:00:00.000Z')
    await expect(db.select().from(manualBalanceSnapshots)).resolves.toEqual([])
  })

  it('shifts later balances without saving one at the date when nothing is saved before it', async () => {
    const { db, service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-10T12:00:00.000Z' })
    ).unwrap()
    await service.recordSnapshot(account.id, '2026-09-11T15:00:00.000Z')
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-01T12:00:00.000Z',
      addToBalance: true,
    })
    await expect(
      db
        .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
        .from(manualBalanceSnapshots)
        .orderBy(manualBalanceSnapshots.timestamp),
    ).resolves.toEqual([
      { timestamp: '2026-09-10T12:00:00.000Z', balanceSats: '6000' },
      { timestamp: '2026-09-11T15:00:00.000Z', balanceSats: '6000' },
    ])
  })

  it('keeps one saved balance per time, with the latest value', async () => {
    const { db, service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    await service.updateBalance({ accountId: account.id, balanceSats: '7000', balanceAsOf: '2026-09-03T12:00:00.000Z' })
    await service.updateBalance({ accountId: account.id, balanceSats: '8000', balanceAsOf: '2026-09-03T12:00:00.000Z' })
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '500',
      transactedAt: '2026-09-04T12:00:00.000Z',
      addToBalance: true,
    })
    // Collection at an existing saved balance's time saves the current balance there.
    await service.recordSnapshot(account.id, '2026-09-04T12:00:00.000Z')
    await expect(
      db
        .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
        .from(manualBalanceSnapshots)
        .orderBy(manualBalanceSnapshots.timestamp),
    ).resolves.toEqual([
      { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '5000' },
      { timestamp: '2026-09-03T12:00:00.000Z', balanceSats: '8000' },
      { timestamp: '2026-09-04T12:00:00.000Z', balanceSats: '8500' },
    ])
  })

  it('rejects a balance below the logged transactions and leaves saved balances alone', async () => {
    const { db, service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '3000',
      transactedAt: '2026-08-01T12:00:00.000Z',
    })
    const result = await service.updateBalance({
      accountId: account.id,
      balanceSats: '2000',
      balanceAsOf: '2026-08-15T12:00:00.000Z',
    })
    expect(result.unwrapErr().message).toBe('Balance cannot be less than net transaction total (3000 sats)')
    await expect(
      db.select({ balanceSats: manualBalanceSnapshots.balanceSats }).from(manualBalanceSnapshots),
    ).resolves.toEqual([{ balanceSats: '5000' }])
  })

  it('rejects a logged transaction that would exceed the balance and stores nothing', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    const result = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '6000',
      transactedAt: '2026-08-01T12:00:00.000Z',
    })
    expect(result.unwrapErr().message).toBe(
      'Transaction total would exceed the current balance. Check "Add this amount to balance" or update the balance first.',
    )
    await expect(service.listTransactions(account.id)).resolves.toEqual([])
  })

  it.each(['buy', 'sell', 'transfer_out'] as const)(
    'leaves the balance alone when a %s is deleted without changing it',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '100000000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      const transaction = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '10000000',
        transactedAt: '2026-09-05T12:00:00.000Z',
      })

      const deleted = await service.deleteTransaction({
        transactionId: transaction.unwrap().id,
        removeFromBalance: false,
      })
      expect(deleted.isOk()).toBe(true)
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      expect((await service.getAccount(account.id))?.balanceSats).toBe('100000000')
      await expect(
        db
          .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
          .from(manualBalanceSnapshots),
      ).resolves.toEqual([{ timestamp: '2026-09-01T12:00:00.000Z', balanceSats: '100000000' }])
    },
  )

  it.each([
    ['buy', '90000000'],
    ['sell', '110000000'],
  ] as const)('moves the balance back when a %s is deleted with the box checked', async (type, expected) => {
    const { service } = await setup()
    const account = (
      await service.createAccount({
        displayName: 'Cold',
        balanceSats: '100000000',
        balanceAsOf: '2026-09-01T12:00:00.000Z',
      })
    ).unwrap()
    const transaction = await service.addTransaction({
      accountId: account.id,
      type,
      amountSats: '10000000',
      transactedAt: '2026-09-05T12:00:00.000Z',
    })

    await service.deleteTransaction({ transactionId: transaction.unwrap().id, removeFromBalance: true })
    expect((await service.getAccount(account.id))?.balanceSats).toBe(expected)
    await expect(history(service)).resolves.toEqual([
      ['2026-09-01T12:00:00.000Z', '100000000'],
      ['2026-09-05T12:00:00.000Z', (BigInt(expected) - 100000000n).toString()],
    ])
  })

  it('rejects a delete that would leave the transactions above the balance and keeps the transaction', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '5000', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '5000',
      transactedAt: '2026-08-01T12:00:00.000Z',
    })
    const sell = await service.addTransaction({
      accountId: account.id,
      type: 'sell',
      amountSats: '2000',
      transactedAt: '2026-09-05T12:00:00.000Z',
      addToBalance: true,
    })

    const deleted = await service.deleteTransaction({ transactionId: sell.unwrap().id, removeFromBalance: false })
    expect(deleted.unwrapErr().message).toBe(
      'Deleting this would leave more in transactions than the balance. Tick the box or update the balance first.',
    )
    await expect(service.listTransactions(account.id)).resolves.toHaveLength(2)
    expect((await service.getAccount(account.id))?.balanceSats).toBe('3000')
  })

  it('never takes the balance below zero when a deleted amount is removed from it', async () => {
    const { service } = await setup()
    const account = (
      await service.createAccount({ displayName: 'Cold', balanceSats: '500', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    await service.addTransaction({
      accountId: account.id,
      type: 'sell',
      amountSats: '1000',
      transactedAt: '2026-09-02T12:00:00.000Z',
    })
    const buy = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '1000',
      transactedAt: '2026-09-03T12:00:00.000Z',
    })

    await service.deleteTransaction({ transactionId: buy.unwrap().id, removeFromBalance: true })
    expect((await service.getAccount(account.id))?.balanceSats).toBe('0')
  })

  it('keeps each account separate and respects the selection', async () => {
    const { service } = await setup()
    const first = (
      await service.createAccount({ displayName: 'A', balanceSats: '100', balanceAsOf: '2026-09-01T12:00:00.000Z' })
    ).unwrap()
    const second = (
      await service.createAccount({ displayName: 'B', balanceSats: '50', balanceAsOf: '2026-09-02T12:00:00.000Z' })
    ).unwrap()
    await service.recordSnapshot(first.id, '2026-09-03T00:00:00.000Z')
    await expect(history(service)).resolves.toEqual([
      ['2026-09-01T12:00:00.000Z', '100'],
      ['2026-09-02T12:00:00.000Z', '50'],
    ])
    await expect(history(service, [second.id])).resolves.toEqual([['2026-09-02T12:00:00.000Z', '50']])
    await expect(history(service, [])).resolves.toEqual([])
  })
})

describe('manual amount validation', () => {
  const invalidBalanceValues = [
    '',
    ' ',
    '-0',
    '-1',
    '-50000000',
    '+1',
    '007',
    '1.5',
    '1e25',
    'NaN',
    'Infinity',
    'abc',
    '0x10',
    (MAX_MANUAL_SATS + 1n).toString(),
    '9'.repeat(1000),
  ]

  it.each(invalidBalanceValues)('refuses invalid createAccount balance %j and writes nothing', async (balanceSats) => {
    const { db, service } = await setup()
    const result = await service.createAccount({
      displayName: 'Cold',
      balanceSats,
      balanceAsOf: '2026-09-01T12:00:00.000Z',
    })
    expect(result.isErr()).toBe(true)
    expect(result.unwrapErr().message).toBe(MANUAL_BALANCE_ERROR)
    await expect(service.listAccounts()).resolves.toEqual([])
    await expect(db.select().from(manualBalanceSnapshots)).resolves.toEqual([])
  })

  it('allows zero balance on createAccount and updateBalance when net total allows', async () => {
    const { service } = await setup()
    const created = await service.createAccount({
      displayName: 'Empty',
      balanceSats: '0',
      balanceAsOf: '2026-09-01T12:00:00.000Z',
    })
    expect(created.isOk()).toBe(true)
    expect(created.unwrap().balanceSats).toBe('0')

    const updated = await service.updateBalance({
      accountId: created.unwrap().id,
      balanceSats: '0',
      balanceAsOf: '2026-09-02T12:00:00.000Z',
    })
    expect(updated.isOk()).toBe(true)
    expect(updated.unwrap().balanceSats).toBe('0')
  })

  it.each(invalidBalanceValues)(
    'refuses invalid updateBalance %j and leaves all rows unchanged',
    async (balanceSats) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '50000000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      const beforeAccount = await service.getAccount(account.id)
      const beforeSnapshots = await db.select().from(manualBalanceSnapshots)

      const result = await service.updateBalance({
        accountId: account.id,
        balanceSats,
        balanceAsOf: '2026-09-02T12:00:00.000Z',
      })
      expect(result.isErr()).toBe(true)
      expect(result.unwrapErr().message).toBe(MANUAL_BALANCE_ERROR)
      await expect(service.getAccount(account.id)).resolves.toEqual(beforeAccount)
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      await expect(db.select().from(manualBalanceSnapshots)).resolves.toEqual(beforeSnapshots)
    },
  )

  it.each(['0', ...invalidBalanceValues])(
    'refuses invalid addTransaction amount %j and leaves all rows unchanged',
    async (amountSats) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Cold',
          balanceSats: '50000000',
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      const beforeAccount = await service.getAccount(account.id)
      const beforeSnapshots = await db.select().from(manualBalanceSnapshots)

      for (const type of ['buy', 'sell'] as const) {
        for (const addToBalance of [false, true]) {
          const result = await service.addTransaction({
            accountId: account.id,
            type,
            amountSats,
            transactedAt: '2026-09-02T12:00:00.000Z',
            addToBalance,
          })
          expect(result.isErr()).toBe(true)
          expect(result.unwrapErr().message).toBe(MANUAL_TRANSACTION_ERROR)
        }
      }

      await expect(service.getAccount(account.id)).resolves.toEqual(beforeAccount)
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      await expect(db.select().from(manualBalanceSnapshots)).resolves.toEqual(beforeSnapshots)
    },
  )

  it.each(['buy', 'transfer_in'] as const)(
    'accepts a checked %s reaching exact 21M BTC and refuses one sat over',
    async (type) => {
      const { db, service } = await setup()
      const account = (
        await service.createAccount({
          displayName: 'Whale',
          balanceSats: (MAX_MANUAL_SATS - 10n).toString(),
          balanceAsOf: '2026-09-01T12:00:00.000Z',
        })
      ).unwrap()
      const beforeAccount = await service.getAccount(account.id)
      const beforeSnapshots = await db.select().from(manualBalanceSnapshots)

      const refused = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '11',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      })
      expect(refused.isErr()).toBe(true)
      expect(refused.unwrapErr().message).toBe('Balance cannot exceed 21,000,000 BTC')
      await expect(service.getAccount(account.id)).resolves.toEqual(beforeAccount)
      await expect(service.listTransactions(account.id)).resolves.toEqual([])
      await expect(db.select().from(manualBalanceSnapshots)).resolves.toEqual(beforeSnapshots)

      const exact = await service.addTransaction({
        accountId: account.id,
        type,
        amountSats: '10',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      })
      expect(exact.isOk()).toBe(true)
      expect((await service.getAccount(account.id))?.balanceSats).toBe(MAX_MANUAL_SATS.toString())
    },
  )

  it('refuses a backdated checked credit when an inserted or later snapshot would exceed 21M BTC and allows exact ceiling', async () => {
    const { db, service } = await setup()
    const account = (
      await service.createAccount({
        displayName: 'Whale',
        balanceSats: (MAX_MANUAL_SATS - 100n).toString(),
        balanceAsOf: '2026-09-01T12:00:00.000Z',
      })
    ).unwrap()
    ;(
      await service.updateBalance({
        accountId: account.id,
        balanceSats: '1000',
        balanceAsOf: '2026-09-05T12:00:00.000Z',
      })
    ).unwrap()
    const beforeAccount = await service.getAccount(account.id)
    const beforeSnapshots = await db
      .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
      .from(manualBalanceSnapshots)
      .orderBy(manualBalanceSnapshots.timestamp)

    const insertedOverflow = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '101',
      transactedAt: '2026-09-02T12:00:00.000Z',
      addToBalance: true,
    })
    expect(insertedOverflow.isErr()).toBe(true)
    expect(insertedOverflow.unwrapErr().message).toBe('Balance cannot exceed 21,000,000 BTC')

    const laterOverflow = await service.addTransaction({
      accountId: account.id,
      type: 'transfer_in',
      amountSats: '101',
      transactedAt: '2026-08-25T12:00:00.000Z',
      addToBalance: true,
    })
    expect(laterOverflow.isErr()).toBe(true)
    expect(laterOverflow.unwrapErr().message).toBe('Balance cannot exceed 21,000,000 BTC')

    await expect(service.getAccount(account.id)).resolves.toEqual(beforeAccount)
    await expect(service.listTransactions(account.id)).resolves.toEqual([])
    await expect(
      db
        .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
        .from(manualBalanceSnapshots)
        .orderBy(manualBalanceSnapshots.timestamp),
    ).resolves.toEqual(beforeSnapshots)

    const exactBackdated = await service.addTransaction({
      accountId: account.id,
      type: 'buy',
      amountSats: '100',
      transactedAt: '2026-09-02T12:00:00.000Z',
      addToBalance: true,
    })
    expect(exactBackdated.isOk()).toBe(true)
    expect((await service.getAccount(account.id))?.balanceSats).toBe('1100')
    await expect(
      db
        .select({ timestamp: manualBalanceSnapshots.timestamp, balanceSats: manualBalanceSnapshots.balanceSats })
        .from(manualBalanceSnapshots)
        .orderBy(manualBalanceSnapshots.timestamp),
    ).resolves.toEqual([
      { timestamp: '2026-09-01T12:00:00.000Z', balanceSats: (MAX_MANUAL_SATS - 100n).toString() },
      { timestamp: '2026-09-02T12:00:00.000Z', balanceSats: MAX_MANUAL_SATS.toString() },
      { timestamp: '2026-09-05T12:00:00.000Z', balanceSats: '1100' },
    ])
  })
})
