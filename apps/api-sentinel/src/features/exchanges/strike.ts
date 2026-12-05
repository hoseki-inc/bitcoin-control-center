import { Err, Ok, asyncFn } from '@hoseki/packages/result'
import type { Result } from '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import type { Logger } from 'pino'
import { z } from 'zod'
import { type ValidatedSats, parseBtcBalanceSats } from './amounts'

const REQUEST_TIMEOUT_MS = 30_000

// Strike deprecated `total` for `current` in July 2024; older responses may only have `total`.
// Funds in Stacks are not part of `current` or any other top-level property.
const StrikeBalanceSchema = z.array(
  z.object({
    currency: z.string(),
    current: z.string().optional(),
    total: z.string().optional(),
    stacks: z.array(z.object({ name: z.string(), amount: z.string() })).optional(),
  }),
)

type StrikeBalance = z.infer<typeof StrikeBalanceSchema>[number]

export interface StrikeStack {
  name: string
  balanceSats: ValidatedSats
}

/** The BTC held on Strike: the main bitcoin balance and each open Stack. */
export interface StrikeBalances {
  mainSats: ValidatedSats
  stacks: StrikeStack[]
}

export class StrikeApiError extends Error {
  public readonly status: number

  public constructor(status: number, message: string) {
    super(message)
    this.name = 'StrikeApiError'
    this.status = status
  }
}

export class StrikeTransportError extends Error {
  public readonly tag = 'StrikeTransportError'

  public constructor(message = 'Strike API request failed') {
    super(message)
    this.name = 'StrikeTransportError'
  }
}

export class StrikeResponseError extends Error {
  public readonly tag = 'StrikeResponseError'

  public constructor(message = 'Invalid Strike API response') {
    super(message)
    this.name = 'StrikeResponseError'
  }
}

async function fetchStrikeBalances(apiKey: string, apiUrl: string): Promise<Result<StrikeBalance[], Error>> {
  let response: Response
  try {
    response = await fetch(`${apiUrl}/v1/balances`, {
      method: 'GET',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
    })
  } catch {
    return Err(new StrikeTransportError())
  }

  if (!response.ok) {
    return Err(new StrikeApiError(response.status, `Strike API error: ${response.status}`))
  }

  let json: unknown
  try {
    json = await response.json()
  } catch {
    return Err(new StrikeResponseError())
  }
  const parsed = parseUnknown(StrikeBalanceSchema, json)
  if (parsed.isErr()) {
    return Err(new StrikeResponseError())
  }
  return Ok(parsed.unwrap())
}

/** Reads the main BTC balance and each open Stack, or null when the response has no BTC entry. */
export const getStrikeBalances = asyncFn(
  async (apiKey: string, logger: Logger, apiUrl: string): Promise<Result<StrikeBalances | null, Error>> => {
    const balances = await fetchStrikeBalances(apiKey, apiUrl)
    if (balances.isErr()) {
      return Err(balances.unwrapErr())
    }

    const btc = balances.unwrap().find((balance) => balance.currency === 'BTC')
    if (!btc) {
      return Ok(null)
    }
    const main = btc.current ?? btc.total
    if (main === undefined) {
      return Err(new StrikeResponseError())
    }
    const mainSats = parseBtcBalanceSats(main)
    if (mainSats.isErr()) {
      return Err(mainSats.unwrapErr())
    }
    const stacks: StrikeStack[] = []
    for (const stack of btc.stacks ?? []) {
      const sats = parseBtcBalanceSats(stack.amount)
      if (sats.isErr()) {
        return Err(sats.unwrapErr())
      }
      stacks.push({ name: stack.name, balanceSats: sats.unwrap() })
    }
    logger.debug({ sats: mainSats.unwrap(), stackCount: stacks.length }, 'Fetched Strike BTC balances')
    return Ok({ mainSats: mainSats.unwrap(), stacks })
  },
)
