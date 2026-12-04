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
  /**
   * A Stack that appeared in a read where another disappeared, so it may be new or renamed. It stays out of the
   * balance until someone decides on it.
   */
  isUnresolved: boolean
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
    return { kind: 'stack', ...stack, included, isNew: !chosen && !included, isUnresolved: false }
  })
  return [mainPart(fetched, selection.includeMain), ...stacks]
}

/**
 * Carries each part's choice over to a fresh read. Stacks have no ID, so they match by name; when exactly
 * one Stack disappeared and one appeared with the same amount, that's taken as a rename. Any other Stack that
 * appears in a read where one disappeared can't be told apart from a renamed one, so it stays out and is marked
 * unresolved. An account that has never stored parts includes everything.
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
      return {
        kind: 'stack',
        ...stack,
        included: earlier.included,
        isNew: earlier.isNew,
        isUnresolved: earlier.isUnresolved,
      }
    }
    if (!isFirstRead && closed.length > 0) {
      return { kind: 'stack', ...stack, included: false, isNew: false, isUnresolved: true }
    }
    const included = isFirstRead || includeNewStacks
    return { kind: 'stack', ...stack, included, isNew: !included, isUnresolved: false }
  })
  return [mainPart(fetched, previousMain?.included ?? true), ...stacks]
}

/**
 * Whether a fresh read has exactly the main balance and Stacks an account last showed. Strike gives no account ID,
 * so this is the best hint that a key belongs to an account already connected. Empty accounts all look alike, so
 * they never match.
 */
export function looksLikeSameStrikeAccount(fetched: StrikeBalances, stored: StrikeBalancePart[]): boolean {
  if (fetched.mainSats === '0' && fetched.stacks.length === 0) {
    return false
  }
  const fingerprint = (main: string, stacks: Array<{ name: string; balanceSats: string }>): string =>
    JSON.stringify([main, stacks.map((stack) => `${stack.name}:${stack.balanceSats}`).sort()])
  const storedMain = stored.find((part) => part.kind === 'main')
  if (!storedMain) {
    return false
  }
  return (
    fingerprint(fetched.mainSats, fetched.stacks) ===
    fingerprint(
      storedMain.balanceSats,
      stored.filter((part) => part.kind === 'stack'),
    )
  )
}

/** One part of a Strike account as recorded at a refresh. */
export interface StrikePartSnapshot {
  timestamp: string
  kind: 'main' | 'stack'
  name: string
  balanceSats: string
  included: boolean
}

/**
 * A Strike account's balance history redrawn with today's choices, back to when its parts were first recorded.
 * Each snapshot from then on counts the parts as last read at or before it: open parts by today's choice, Stacks
 * closed since then by the choice recorded at the time. Earlier snapshots stay as they were.
 */
export function redrawStrikeHistory(
  snapshots: Array<{ timestamp: string; balanceSats: string }>,
  parts: StrikePartSnapshot[],
  current: StrikeBalancePart[],
): Array<{ timestamp: string; balanceSats: string }> {
  const choices = new Map(current.map((part) => [`${part.kind}:${part.name}`, part.included]))
  const reads = new Map<string, StrikePartSnapshot[]>()
  for (const part of parts) {
    reads.set(part.timestamp, [...(reads.get(part.timestamp) ?? []), part])
  }
  const readTimes = [...reads.keys()].sort()
  let latest: StrikePartSnapshot[] | undefined
  let next = 0
  return [...snapshots]
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .map((snapshot) => {
      while (next < readTimes.length && (readTimes[next] ?? '') <= snapshot.timestamp) {
        latest = reads.get(readTimes[next] ?? '')
        next++
      }
      if (!latest) {
        return snapshot
      }
      const counted = latest.filter((part) => choices.get(`${part.kind}:${part.name}`) ?? part.included)
      const redrawn = sumStoredSats(counted.map((part) => part.balanceSats))
      return redrawn.isOk() ? { timestamp: snapshot.timestamp, balanceSats: redrawn.unwrap() } : snapshot
    })
}

/**
 * The Stack a "Stack transfer" row moved bitcoin into or out of, from its description ("To Savings",
 * "From Savings"). Null for the main balance's side of the move ("From bitcoin balance", "To your bitcoin
 * balance") and for rows whose description is blank, as in Strike's monthly statements.
 */
export function stackOfTransfer(description: string | null): string | null {
  const match = /^(?:To|From) (.+)$/.exec(description?.trim() ?? '')
  const name = match?.[1]
  if (name === undefined || name === 'bitcoin balance' || name === 'your bitcoin balance') {
    return null
  }
  return name
}

/**
 * Imported Strike rows as the balance counts them: the Stack side of each move into or out of a Stack that's
 * left out is dropped, so the main balance's side reads as bitcoin leaving or arriving. Everything else stays,
 * including moves whose Stack the file doesn't name.
 */
export function countedStatementRows<T extends { type: string; description: string | null }>(
  rows: T[],
  leftOutStacks: Set<string>,
): T[] {
  return rows.filter((row) => {
    if (row.type !== 'stack transfer') {
      return true
    }
    const stack = stackOfTransfer(row.description)
    return stack === null || !leftOutStacks.has(stack)
  })
}

/** The account's balance: the sum of the parts it includes. */
export function includedSats(parts: StrikeBalancePart[]): Result<ValidatedSats, InvalidProviderAmountError> {
  return sumStoredSats(parts.filter((part) => part.included).map((part) => part.balanceSats))
}

function mainPart(fetched: StrikeBalances, included: boolean): StrikeBalancePart {
  return { kind: 'main', name: '', balanceSats: fetched.mainSats, included, isNew: false, isUnresolved: false }
}
