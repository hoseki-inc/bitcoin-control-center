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

  const closed = previousStacks.filter((stack) => !fetchedNames.has(stack.name))
  const found = strikeRename(previous, fetched.stacks)
  const renamed = found ? { from: previousStacks.find((stack) => stack.name === found.from), to: found.to } : null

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
 * The Stack taken as renamed between two reads: exactly one name gone and one new, with the same amount. Its
 * earlier choice and history carry over to the new name.
 */
export function strikeRename(
  previous: Array<{ kind: 'main' | 'stack'; name: string; balanceSats: string }>,
  stacks: Array<{ name: string; balanceSats: string }>,
): { from: string; to: string } | null {
  const previousStacks = previous.filter((part) => part.kind === 'stack')
  const names = new Set(stacks.map((stack) => stack.name))
  const previousNames = new Set(previousStacks.map((stack) => stack.name))
  const [closed, ...moreClosed] = previousStacks.filter((stack) => !names.has(stack.name))
  const [opened, ...moreOpened] = stacks.filter((stack) => !previousNames.has(stack.name))
  if (!closed || !opened || moreClosed.length > 0 || moreOpened.length > 0) {
    return null
  }
  return closed.balanceSats === opened.balanceSats ? { from: closed.name, to: opened.name } : null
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

/**
 * A Strike account's balance history redrawn with today's choices, back to when its parts were first recorded.
 * `reads` holds each refresh's total with today's choices applied, oldest first; each snapshot from then on takes
 * the latest read at or before it. Earlier snapshots stay as they were.
 */
export function redrawStrikeHistory(
  snapshots: Array<{ timestamp: string; balanceSats: string }>,
  reads: Array<{ timestamp: string; balanceSats: string }>,
): Array<{ timestamp: string; balanceSats: string }> {
  let latest: string | undefined
  let next = 0
  return snapshots.map((snapshot) => {
    while (next < reads.length && (reads[next]?.timestamp ?? '') <= snapshot.timestamp) {
      latest = reads[next]?.balanceSats
      next++
    }
    return latest === undefined ? snapshot : { timestamp: snapshot.timestamp, balanceSats: latest }
  })
}

/**
 * Which part a "Stack transfer" row moved bitcoin into or out of, from its description: a Stack ("To Savings",
 * "From Savings"), the main balance ("From bitcoin balance", "To your bitcoin balance"), or unknown when the
 * description is blank, as in Strike's monthly statements.
 */
export function partOfTransfer(description: string | null): { kind: 'main' } | { kind: 'stack'; name: string } | null {
  const name = /^(?:To|From) (.+)$/.exec(description?.trim() ?? '')?.[1]
  if (name === undefined) {
    return null
  }
  return name === 'bitcoin balance' || name === 'your bitcoin balance' ? { kind: 'main' } : { kind: 'stack', name }
}

/**
 * Imported Strike rows as the balance counts them. Rows belong to the main balance except the Stack side of a
 * move, and rows for a part that's left out are dropped, so a move between a counted and a left-out part reads
 * as bitcoin arriving or leaving. Moves whose part the file doesn't name always stay.
 */
export function countedStatementRows<T extends { type: string; description: string | null }>(
  rows: T[],
  leftOut: { main: boolean; stacks: Set<string> },
): T[] {
  return rows.filter((row) => {
    if (row.type !== 'stack transfer') {
      return !leftOut.main
    }
    const part = partOfTransfer(row.description)
    if (part === null) {
      return true
    }
    return part.kind === 'main' ? !leftOut.main : !leftOut.stacks.has(part.name)
  })
}

/** The account's balance: the sum of the parts it includes. */
export function includedSats(parts: StrikeBalancePart[]): Result<ValidatedSats, InvalidProviderAmountError> {
  return sumStoredSats(parts.filter((part) => part.included).map((part) => part.balanceSats))
}

function mainPart(fetched: StrikeBalances, included: boolean): StrikeBalancePart {
  return { kind: 'main', name: '', balanceSats: fetched.mainSats, included, isNew: false, isUnresolved: false }
}
