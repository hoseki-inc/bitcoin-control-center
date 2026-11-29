import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ElectrumClient } from '@hoseki/packages/clients/electrum'
import { registerCustomSerializers } from '@hoseki/packages/custom-serializers'
import { MANUAL_BALANCE_ERROR, MANUAL_TRANSACTION_ERROR, MAX_MANUAL_SATS } from '@hoseki/packages/lib/manual-amounts'
import { Ok, asyncFn } from '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { type FastifyTRPCPluginOptions, fastifyTRPCPlugin } from '@trpc/server/adapters/fastify'
import Fastify from 'fastify'
import pino from 'pino'
import superjson from 'superjson'
import { expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { createAppContext } from '../../context'
import { manualBalanceSnapshots } from '../../db/schema'
import * as env from '../../env'
import type { TRPCContext } from '../../modules/trpc/init'
import { type AppRouter, appRouter } from '../../modules/trpc/router'

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'sentinel-manual-router-'))
  vi.stubEnv('DATA_DIR', directory)
  vi.stubEnv('ELECTRUM_HOST', 'localhost')
  vi.spyOn(env, 'loadEnv').mockReturnValue({ ...env.loadEnv(), DATA_DIR: directory })
  vi.spyOn(ElectrumClient.prototype, 'connect').mockImplementation(asyncFn(async () => Ok(['test', '1.4'])))
  onTestFinished(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  })
  const app = (await createAppContext(pino({ level: 'silent' }), {})).unwrap()
  onTestFinished(() => {
    app.database.$client.close()
    app.electrumClient.disconnect()
  })
  return { app, manual: appRouter.createCaller({ app }).portalProve.manual }
}

const trpcTransformer = registerCustomSerializers(superjson)
const trpcErrorResponseSchema = z.object({
  error: z.object({
    json: z.object({
      message: z.string(),
      code: z.number(),
      data: z.object({
        code: z.string(),
        httpStatus: z.number(),
      }),
    }),
  }),
})

it('rejects invalid create, updateBalance, and transaction amounts with BAD_REQUEST and writes nothing', async () => {
  const { app, manual } = await setup()
  const invalidValues = ['-50000000', '-0', '1e25', 'NaN', 'abc', '007', (MAX_MANUAL_SATS + 1n).toString(), '']

  for (const balanceSats of invalidValues) {
    await expect(
      manual.create({ displayName: 'Cold', balanceSats, balanceAsOf: '2026-09-01T12:00:00.000Z' }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: { issues: [expect.objectContaining({ message: MANUAL_BALANCE_ERROR })] },
    })
  }
  await expect(manual.list()).resolves.toEqual([])
  await expect(app.database.select().from(manualBalanceSnapshots)).resolves.toEqual([])

  const zeroAccount = await manual.create({
    displayName: 'Zero',
    balanceSats: '0',
    balanceAsOf: '2026-09-01T12:00:00.000Z',
  })
  expect(zeroAccount.balance).toBe('0')

  const updated = await manual.updateBalance({
    accountId: zeroAccount.id,
    balanceSats: '50000000',
    balanceAsOf: '2026-09-02T12:00:00.000Z',
  })
  expect(updated.balance).toBe('50000000')
  const snapshotsBefore = await app.database.select().from(manualBalanceSnapshots)

  for (const balanceSats of invalidValues) {
    await expect(
      manual.updateBalance({
        accountId: zeroAccount.id,
        balanceSats,
        balanceAsOf: '2026-09-03T12:00:00.000Z',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: { issues: [expect.objectContaining({ message: MANUAL_BALANCE_ERROR })] },
    })
  }

  for (const amountSats of ['0', ...invalidValues]) {
    await expect(
      manual.transactions.add({
        accountId: zeroAccount.id,
        type: 'sell',
        amountSats,
        transactedAt: '2026-09-03T12:00:00.000Z',
        addToBalance: true,
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: { issues: [expect.objectContaining({ message: MANUAL_TRANSACTION_ERROR })] },
    })
  }

  for (const addToBalance of [false, true]) {
    await expect(
      manual.transactions.add({
        accountId: zeroAccount.id,
        type: 'buy',
        amountSats: '-50000000',
        transactedAt: '2026-09-03T12:00:00.000Z',
        addToBalance,
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: { issues: [expect.objectContaining({ message: MANUAL_TRANSACTION_ERROR })] },
    })
  }

  await expect(manual.get({ accountId: zeroAccount.id })).resolves.toMatchObject({ balance: '50000000' })
  await expect(manual.transactions.list({ accountId: zeroAccount.id })).resolves.toEqual([])
  await expect(app.database.select().from(manualBalanceSnapshots)).resolves.toEqual(snapshotsBefore)
})

it('returns HTTP 400 over Fastify for a crafted negative checked sell and does not credit the account', async () => {
  const { app, manual } = await setup()
  const account = await manual.create({
    displayName: 'Cold',
    balanceSats: '50000000',
    balanceAsOf: '2026-09-01T12:00:00.000Z',
  })
  const snapshotsBefore = await app.database.select().from(manualBalanceSnapshots)

  const server = Fastify({ logger: false })
  await server.register(fastifyTRPCPlugin, {
    prefix: '/trpc',
    trpcOptions: {
      router: appRouter,
      batching: { enabled: false },
      createContext: async (): Promise<TRPCContext> => ({ app }),
    } satisfies FastifyTRPCPluginOptions<AppRouter>['trpcOptions'],
  })
  onTestFinished(async () => {
    await server.close()
  })

  const response = await server.inject({
    method: 'POST',
    url: '/trpc/portalProve.manual.transactions.add',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(
      trpcTransformer.serialize({
        accountId: account.id,
        type: 'sell',
        amountSats: '-50000000',
        transactedAt: '2026-09-02T12:00:00.000Z',
        addToBalance: true,
      }),
    ),
  })

  expect(response.statusCode).toBe(400)
  const parsed = parseUnknown(trpcErrorResponseSchema, JSON.parse(response.body)).expect(
    'tRPC error response must match schema',
  )
  expect(parsed.error.json.data).toMatchObject({ code: 'BAD_REQUEST', httpStatus: 400 })
  expect(parsed.error.json.message).toBe(MANUAL_TRANSACTION_ERROR)
  await expect(manual.get({ accountId: account.id })).resolves.toMatchObject({ balance: '50000000' })
  await expect(manual.transactions.list({ accountId: account.id })).resolves.toEqual([])
  await expect(app.database.select().from(manualBalanceSnapshots)).resolves.toEqual(snapshotsBefore)
})
