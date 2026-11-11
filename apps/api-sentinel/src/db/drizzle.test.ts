import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { Value } from '@libsql/client'
import { eq, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/libsql/migrator'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import pino from 'pino'
import { expect, it, onTestFinished } from 'vitest'
import { type SentinelDb, openDrizzleDatabase } from './drizzle'
import { migrationsTable } from './migration-journal'
import {
  accounts,
  balanceSnapshots,
  exchangeAccounts,
  exchangeBalanceSnapshots,
  exchangeStatementTxs,
  settings,
  statements,
} from './schema'

const logger = pino({ level: 'silent' })
const migrationFolder = new URL('../../drizzle/', import.meta.url)
const importedMigrations = readMigrationFiles({ migrationsFolder: fileURLToPath(migrationFolder) })

function testDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sentinel-libsql-'))
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

// Inspect every physical table, including Drizzle's journal, so migration tests
// detect changes outside the application's current schema too.
async function databaseState(db: SentinelDb): Promise<{
  schema: { name: string; sql: string | null }[]
  data: Record<string, Value>[][]
}> {
  const schema = await db.all<{ name: string; sql: string | null }>(
    sql`SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name`,
  )
  const data = await Promise.all(
    schema.map(async (row) =>
      db.all<Record<string, Value>>(sql`SELECT * FROM ${sql.identifier(row.name)} ORDER BY rowid`),
    ),
  )
  return { schema, data }
}

async function seedHistory(db: SentinelDb): Promise<void> {
  await db.insert(settings).values({ key: 'test', value: 'persisted' })
  await db.insert(exchangeAccounts).values({
    id: 'exchange',
    provider: 'coinbase',
    displayName: 'Test',
    encryptedCredentials: 'synthetic-ciphertext',
    balanceSats: '123',
  })
  await db.insert(exchangeBalanceSnapshots).values({
    accountId: 'exchange',
    timestamp: '2026-01-01',
    balanceSats: '123',
  })
  await db.insert(exchangeStatementTxs).values({
    id: 'transaction',
    accountId: 'exchange',
    externalId: 'external',
    transactedAt: '2026-01-01',
    type: 'buy',
    amountBtc: '1',
    statementMonth: '2026-01',
  })
  await db.insert(statements).values({
    id: 'statement',
    status: 'completed',
    openingDate: '2026-01-01',
    closingDate: '2026-01-31',
    accountIds: '[]',
    exchangeAccountIds: '["exchange"]',
    transactionMap: '{"exchange":["transaction"]}',
    dailyRates: '{"2026-01-01":"90000"}',
  })
}

function futureMigrations(migrationSql: string): string {
  const directory = testDirectory()
  cpSync(migrationFolder, directory, { recursive: true })
  const migration = join(directory, '20270101000000_rebuild_account_and_statement_tables')
  mkdirSync(migration)
  writeFileSync(join(migration, 'migration.sql'), migrationSql)
  return directory
}

function rebuildTable(table: string): string {
  const fixture = readFileSync(new URL('./fixtures/legacy-main.sql', import.meta.url), 'utf8')
  const create = new RegExp(`CREATE TABLE "?${table}"? \\([\\s\\S]*?\\);`).exec(fixture)?.[0]
  if (create === undefined) {
    throw new Error(`Missing table definition: ${table}`)
  }
  return [
    create.replace(new RegExp(`CREATE TABLE "?${table}"?`), `CREATE TABLE ${table}_new`),
    ...(table === 'statements'
      ? [
          `ALTER TABLE ${table}_new ADD COLUMN quote_currency TEXT NOT NULL DEFAULT 'USD' CHECK(quote_currency IN ('USD', 'CAD', 'GBP', 'EUR'));`,
          `ALTER TABLE ${table}_new ADD COLUMN error_message TEXT;`,
          `ALTER TABLE ${table}_new ADD COLUMN tx_source TEXT CHECK(tx_source IN ('electrum', 'node_mempool', 'public_mempool'));`,
        ]
      : []),
    ...(table === 'exchange_accounts'
      ? [`ALTER TABLE ${table}_new ADD COLUMN include_new_stacks INTEGER NOT NULL DEFAULT 1;`]
      : []),
    `INSERT INTO ${table}_new SELECT * FROM ${table};`,
    `DROP TABLE ${table};`,
    `ALTER TABLE ${table}_new RENAME TO ${table};`,
  ].join('\n--> statement-breakpoint\n')
}

it('initializes all 14 imported migrations and reopens without changing data or migration history', async () => {
  const directory = testDirectory()
  const first = await openDrizzleDatabase(directory, logger)
  let state: Awaited<ReturnType<typeof databaseState>>
  try {
    await first.insert(accounts).values({ id: 'wallet', descriptor: 'test-descriptor', displayName: 'Wallet' })
    await seedHistory(first)
    await expect(first.all(sql`PRAGMA foreign_keys`)).resolves.toEqual([{ foreign_keys: 1 }])
    await expect(first.all(sql`PRAGMA journal_mode`)).resolves.toEqual([{ journal_mode: 'wal' }])
    await expect(
      first.insert(balanceSnapshots).values({ accountId: 'missing', timestamp: '2026-01-01', balanceSats: '1' }),
    ).rejects.toHaveProperty('cause.message', expect.stringContaining('FOREIGN KEY constraint failed'))
    await expect(first.all(sql`SELECT name FROM ${sql.identifier(migrationsTable)} ORDER BY id`)).resolves.toEqual(
      importedMigrations.map((migration) => ({ name: migration.name })),
    )
    state = await databaseState(first)
  } finally {
    first.$client.close()
  }

  const second = await openDrizzleDatabase(directory, logger)
  try {
    await expect(databaseState(second)).resolves.toEqual(state)
    await expect(second.select().from(settings).where(eq(settings.key, 'test'))).resolves.toMatchObject([
      { key: 'test', value: 'persisted' },
    ])
  } finally {
    second.$client.close()
  }
})

it.each(['startup', 'reconnect'] as const)(
  'enforces foreign keys, WAL and the busy timeout after %s',
  async (phase) => {
    const database = await openDrizzleDatabase(testDirectory(), logger)
    try {
      await database.insert(accounts).values({ id: 'wallet', descriptor: 'test-descriptor', displayName: 'Wallet' })
      await database.insert(balanceSnapshots).values({ accountId: 'wallet', timestamp: '2026-01-01', balanceSats: '1' })
      if (phase === 'reconnect') {
        // Prove that enforcement comes from a fresh connection, not our old PRAGMA.
        await database.run(sql`PRAGMA foreign_keys = OFF`)
        await expect(database.all(sql`PRAGMA foreign_keys`)).resolves.toEqual([{ foreign_keys: 0 }])
        database.$client.reconnect()
      }
      await expect(database.all(sql`PRAGMA foreign_keys`)).resolves.toEqual([{ foreign_keys: 1 }])
      await expect(database.all(sql`PRAGMA journal_mode`)).resolves.toEqual([{ journal_mode: 'wal' }])
      await expect(database.all(sql`PRAGMA busy_timeout`)).resolves.toEqual([{ timeout: 5000 }])
      await expect(
        database.insert(balanceSnapshots).values({ accountId: 'missing', timestamp: '2026-01-01', balanceSats: '1' }),
      ).rejects.toHaveProperty('cause.message', expect.stringContaining('FOREIGN KEY constraint failed'))
      await database.insert(balanceSnapshots).values({ accountId: 'wallet', timestamp: '2026-01-02', balanceSats: '2' })
      await expect(database.select().from(balanceSnapshots)).resolves.toHaveLength(2)
      await database.delete(accounts).where(eq(accounts.id, 'wallet'))
      await expect(database.select().from(balanceSnapshots)).resolves.toEqual([])
      await expect(database.all(sql`PRAGMA foreign_key_check`)).resolves.toEqual([])
    } finally {
      database.$client.close()
    }
  },
)

it('restores foreign-key enforcement even when no migrations are pending', async () => {
  const database = await openDrizzleDatabase(testDirectory(), logger)
  try {
    const before = await databaseState(database)
    await database.run(sql`PRAGMA foreign_keys = OFF`)
    await expect(database.all(sql`PRAGMA foreign_keys`)).resolves.toEqual([{ foreign_keys: 0 }])

    await migrate(database, { migrationsFolder: fileURLToPath(migrationFolder), migrationsTable })

    await expect(database.all(sql`PRAGMA foreign_keys`)).resolves.toEqual([{ foreign_keys: 1 }])
    await expect(databaseState(database)).resolves.toEqual(before)
  } finally {
    database.$client.close()
  }
})

it('waits for an independently held write lock to be released', async () => {
  const directory = testDirectory()
  const database = await openDrizzleDatabase(directory, logger)
  // Native SQLite waits block this thread's event loop. The lock holder must
  // release from a separate thread, not a timer on the thread doing the write.
  const holder = new Worker(
    `
      const { parentPort, workerData } = require('node:worker_threads')
      const { createClient } = require('@libsql/client/sqlite3')
      async function holdLock() {
        const client = createClient({ url: workerData, concurrency: 1 })
        try {
          const tx = await client.transaction('write')
          await tx.execute("INSERT INTO settings (key, value) VALUES ('holder', 'committed')")
          parentPort.once('message', () => {
            setTimeout(async () => {
              await tx.commit()
              client.close()
              parentPort.postMessage('released')
              parentPort.close()
            }, 200)
          })
          parentPort.postMessage('locked')
        } catch (error) {
          client.close()
          throw error
        }
      }
      void holdLock()
    `,
    { eval: true, workerData: pathToFileURL(join(directory, 'sentinel.db')).href },
  )
  try {
    await expect(once(holder, 'message')).resolves.toEqual(['locked'])
    const released = once(holder, 'message')
    holder.postMessage('release')
    await Promise.all([database.insert(settings).values({ key: 'waiting', value: 'committed' }), released])
    await expect(database.select().from(settings).orderBy(settings.key)).resolves.toEqual([
      { key: 'holder', value: 'committed' },
      { key: 'waiting', value: 'committed' },
    ])
  } finally {
    await holder.terminate()
    database.$client.close()
  }
})

it('preserves statements and exchange history when Drizzle rebuilds populated tables', async () => {
  const database = await openDrizzleDatabase(testDirectory(), logger)
  try {
    await seedHistory(database)
    const before = await databaseState(database)
    const folder = futureMigrations(
      [rebuildTable('exchange_accounts'), rebuildTable('statements')].join('\n--> statement-breakpoint\n'),
    )
    await migrate(database, { migrationsFolder: folder, migrationsTable })
    const after = await databaseState(database)
    // Only the Drizzle journal gains a row; every application table keeps its data.
    const journalIndex = before.schema.findIndex((row) => row.name === migrationsTable)
    expect(after.data.filter((_, index) => index !== journalIndex)).toEqual(
      before.data.filter((_, index) => index !== journalIndex),
    )
    await expect(database.all(sql`SELECT name FROM ${sql.identifier(migrationsTable)}`)).resolves.toHaveLength(
      importedMigrations.length + 1,
    )
    await expect(database.all(sql`PRAGMA foreign_key_check`)).resolves.toEqual([])
    await expect(database.all(sql`PRAGMA foreign_keys`)).resolves.toEqual([{ foreign_keys: 1 }])
    await migrate(database, { migrationsFolder: folder, migrationsTable })
    await expect(databaseState(database)).resolves.toEqual(after)
  } finally {
    database.$client.close()
  }
})

it('rolls back failed migration data and journal changes, then permits retry', async () => {
  const database = await openDrizzleDatabase(testDirectory(), logger)
  try {
    await seedHistory(database)
    const before = await databaseState(database)
    const folder = futureMigrations(
      [
        "UPDATE settings SET value = 'changed' WHERE key = 'test';",
        rebuildTable('exchange_accounts'),
        'INSERT INTO missing_table VALUES (1);',
      ].join('\n--> statement-breakpoint\n'),
    )
    await expect(migrate(database, { migrationsFolder: folder, migrationsTable })).rejects.toThrow('no such table')
    await expect(databaseState(database)).resolves.toEqual(before)
    await expect(database.all(sql`PRAGMA foreign_keys`)).resolves.toEqual([{ foreign_keys: 1 }])
    writeFileSync(
      join(folder, '20270101000000_rebuild_account_and_statement_tables', 'migration.sql'),
      rebuildTable('exchange_accounts'),
    )
    await migrate(database, { migrationsFolder: folder, migrationsTable })
    await expect(database.all(sql`SELECT name FROM ${sql.identifier(migrationsTable)}`)).resolves.toHaveLength(
      importedMigrations.length + 1,
    )
    await expect(database.select().from(exchangeBalanceSnapshots)).resolves.toHaveLength(1)
  } finally {
    database.$client.close()
  }
})
