import type { Result } from '@hoseki/packages/result'
import { type InvalidProviderAmountError, type ValidatedSats, sumStoredSats } from './amounts'
import type { StrikeBalances } from './strike'

/** One part of a Strike account's BTC: the main balance (named '') or a Stack. */
export interface StrikeBalancePart {
  kind: 'main' | 'stack'
  name: string
  balanceSats: string
  /** Counts toward the account's balance. */
  included: boolean
  /** A Stack that appeared while new Stacks weren't included automatically, until someone decides on it. */
  isNew: boolean
}

export interface StrikeSelection {
  includeMain: boolean
  /** Stacks someone chose to include or leave out; any other Stack follows `includeNewStacks`. */
  includedStacks: string[]
  excludedStacks: string[]
  includeNewStacks: boolean
}

/** Builds the parts for a new connection from what someone chose. */
export function selectStrikeBalances(fetched: StrikeBalances, selection: StrikeSelection): StrikeBalancePart[] {
  const stacks = fetched.stacks.map((stack): StrikeBalancePart => {
    const chosen = selection.includedStacks.includes(stack.name) || selection.excludedStacks.includes(stack.name)
    const included = chosen ? selection.includedStacks.includes(stack.name) : selection.includeNewStacks
    return { kind: 'stack', ...stack, included, isNew: !chosen && !included }
  })
  return [mainPart(fetched, selection.includeMain), ...stacks]
}

/**
 * Carries each part's choice over to a fresh read. Stacks have no ID, so they match by name; when exactly
 * one Stack disappeared and one appeared with the same amount, that's taken as a rename. An account that
 * has never stored parts includes everything.
 */
export function reconcileStrikeBalances(
  previous: StrikeBalancePart[],
  fetched: StrikeBalances,
  includeNewStacks: boolean,
): StrikeBalancePart[] {
  const isFirstRead = previous.length === 0
  const previousMain = previous.find((part) => part.kind === 'main')
  const previousStacks = previous.filter((part) => part.kind === 'stack')
  const fetchedNames = new Set(fetched.stacks.map((stack) => stack.name))
  const previousNames = new Set(previousStacks.map((stack) => stack.name))

  const closed = previousStacks.filter((stack) => !fetchedNames.has(stack.name))
  const opened = fetched.stacks.filter((stack) => !previousNames.has(stack.name))
  const renamed =
    closed.length === 1 && opened.length === 1 && closed[0]?.balanceSats === opened[0]?.balanceSats
      ? { from: closed[0], to: opened[0]?.name }
      : null

  const stacks = fetched.stacks.map((stack): StrikeBalancePart => {
    const earlier =
      previousStacks.find((part) => part.name === stack.name) ?? (renamed?.to === stack.name ? renamed.from : undefined)
    if (earlier) {
      return { kind: 'stack', ...stack, included: earlier.included, isNew: earlier.isNew }
    }
    const included = isFirstRead || includeNewStacks
    return { kind: 'stack', ...stack, included, isNew: !included }
  })
  return [mainPart(fetched, previousMain?.included ?? true), ...stacks]
}

/** The account's balance: the sum of the parts it includes. */
export function includedSats(parts: StrikeBalancePart[]): Result<ValidatedSats, InvalidProviderAmountError> {
  return sumStoredSats(parts.filter((part) => part.included).map((part) => part.balanceSats))
}

function mainPart(fetched: StrikeBalances, included: boolean): StrikeBalancePart {
  return { kind: 'main', name: '', balanceSats: fetched.mainSats, included, isNew: false }
}
