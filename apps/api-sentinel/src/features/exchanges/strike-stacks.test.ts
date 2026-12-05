import { describe, expect, it } from 'vitest'
import type { StrikeBalances } from './strike'
import {
  type StrikeBalancePart,
  countedStatementRows,
  includedSats,
  looksLikeSameStrikeAccount,
  partOfTransfer,
  reconcileStrikeBalances,
  redrawStrikeHistory,
  selectStrikeBalances,
  strikeRename,
} from './strike-stacks'

function fetched(...stacks: Array<[string, string]>): StrikeBalances {
  return { mainSats: '1000', stacks: stacks.map(([name, balanceSats]) => ({ name, balanceSats })) }
}

function main(included = true): StrikeBalancePart {
  return { kind: 'main', name: '', balanceSats: '1000', included, isNew: false, isUnresolved: false }
}

function stack(
  name: string,
  balanceSats: string,
  included = true,
  isNew = false,
  isUnresolved = false,
): StrikeBalancePart {
  return { kind: 'stack', name, balanceSats, included, isNew, isUnresolved }
}

function unresolved(name: string, balanceSats: string): StrikeBalancePart {
  return stack(name, balanceSats, false, false, true)
}

describe('selectStrikeBalances', () => {
  it('uses the choices made and lets unseen Stacks follow the new-Stack setting', () => {
    const parts = selectStrikeBalances(fetched(['House', '200'], ['Travel', '30'], ['Later', '5']), {
      includeMain: false,
      includedStacks: ['House'],
      excludedStacks: ['Travel'],
      includeNewStacks: false,
    })
    expect(parts).toEqual([
      main(false),
      stack('House', '200'),
      stack('Travel', '30', false),
      stack('Later', '5', false, true),
    ])
    expect(includedSats(parts).unwrap()).toBe('200')
  })

  it('includes a Stack opened after the check when new Stacks are included automatically', () => {
    const parts = selectStrikeBalances(fetched(['Later', '5']), {
      includeMain: true,
      includedStacks: [],
      excludedStacks: [],
      includeNewStacks: true,
    })
    expect(parts).toEqual([main(), stack('Later', '5')])
  })
})

describe('reconcileStrikeBalances', () => {
  it('includes everything on the first read, whatever the new-Stack setting', () => {
    const parts = reconcileStrikeBalances([], fetched(['House', '200']), false)
    expect(parts).toEqual([main(), stack('House', '200')])
    expect(includedSats(parts).unwrap()).toBe('1200')
  })

  it('keeps each choice by name and takes the new amounts', () => {
    const parts = reconcileStrikeBalances(
      [main(false), stack('House', '200'), stack('Travel', '30', false)],
      fetched(['House', '250'], ['Travel', '40']),
      true,
    )
    expect(parts).toEqual([main(false), stack('House', '250'), stack('Travel', '40', false)])
  })

  it('drops closed Stacks', () => {
    expect(reconcileStrikeBalances([main(), stack('House', '200')], fetched(), true)).toEqual([main()])
  })

  it('includes a new Stack automatically when the setting is on', () => {
    expect(reconcileStrikeBalances([main()], fetched(['House', '200']), true)).toEqual([main(), stack('House', '200')])
  })

  it('leaves out a new Stack and marks it new when the setting is off', () => {
    expect(reconcileStrikeBalances([main()], fetched(['House', '200']), false)).toEqual([
      main(),
      stack('House', '200', false, true),
    ])
  })

  it('keeps a new Stack marked until someone decides on it', () => {
    const previous = [main(), stack('House', '200', false, true)]
    expect(reconcileStrikeBalances(previous, fetched(['House', '210']), false)).toEqual([
      main(),
      stack('House', '210', false, true),
    ])
  })

  it('carries the choice across a rename with an unchanged amount', () => {
    const previous = [main(), stack('Travel', '30', false)]
    expect(reconcileStrikeBalances(previous, fetched(['Vacation', '30']), true)).toEqual([
      main(),
      stack('Vacation', '30', false),
    ])
  })

  it("can't tell a rename with a changed amount from a new Stack, so leaves it out unresolved", () => {
    const previous = [main(), stack('Travel', '30', true)]
    for (const includeNewStacks of [true, false]) {
      expect(reconcileStrikeBalances(previous, fetched(['Vacation', '35']), includeNewStacks)).toEqual([
        main(),
        unresolved('Vacation', '35'),
      ])
    }
  })

  it("doesn't guess when more than one Stack changed name, even with matching amounts", () => {
    const previous = [main(), stack('A', '30', false), stack('B', '30', false)]
    expect(reconcileStrikeBalances(previous, fetched(['C', '30'], ['D', '30']), true)).toEqual([
      main(),
      unresolved('C', '30'),
      unresolved('D', '30'),
    ])
  })

  it('leaves every new Stack unresolved when one closed in the same read', () => {
    const previous = [main(), stack('Old', '50'), stack('House', '200')]
    expect(reconcileStrikeBalances(previous, fetched(['House', '200'], ['Fresh', '10']), true)).toEqual([
      main(),
      stack('House', '200'),
      unresolved('Fresh', '10'),
    ])
  })

  it('keeps an unresolved Stack unresolved until someone decides on it', () => {
    const previous = [main(), unresolved('Vacation', '35')]
    expect(reconcileStrikeBalances(previous, fetched(['Vacation', '40']), true)).toEqual([
      main(),
      unresolved('Vacation', '40'),
    ])
  })
})

describe('looksLikeSameStrikeAccount', () => {
  it('matches the same main balance and Stacks, whatever their order or choices', () => {
    const stored = [main(false), stack('Travel', '30', false), stack('House', '200', true, true)]
    expect(looksLikeSameStrikeAccount(fetched(['House', '200'], ['Travel', '30']), stored)).toBe(true)
  })

  it("doesn't match when an amount, a name or the main balance differs", () => {
    const stored = [main(), stack('House', '200')]
    expect(looksLikeSameStrikeAccount(fetched(['House', '201']), stored)).toBe(false)
    expect(looksLikeSameStrikeAccount(fetched(['Home', '200']), stored)).toBe(false)
    expect(
      looksLikeSameStrikeAccount({ mainSats: '999', stacks: [{ name: 'House', balanceSats: '200' }] }, stored),
    ).toBe(false)
  })

  it('never matches an empty account, since every empty account looks alike', () => {
    const empty = {
      kind: 'main' as const,
      name: '',
      balanceSats: '0',
      included: true,
      isNew: false,
      isUnresolved: false,
    }
    expect(looksLikeSameStrikeAccount({ mainSats: '0', stacks: [] }, [empty])).toBe(false)
  })
})

describe('redrawStrikeHistory', () => {
  it('takes the latest read at or before each snapshot, and leaves earlier history alone', () => {
    const snapshots = [
      { timestamp: '2026-01-01T00:00:00.000Z', balanceSats: '500' },
      { timestamp: '2026-02-01T00:00:00.000Z', balanceSats: '1200' },
      { timestamp: '2026-02-15T00:00:00.000Z', balanceSats: '1200' },
    ]
    const reads = [{ timestamp: '2026-02-01T00:00:00.000Z', balanceSats: '1000' }]
    expect(redrawStrikeHistory(snapshots, reads)).toEqual([
      { timestamp: '2026-01-01T00:00:00.000Z', balanceSats: '500' },
      { timestamp: '2026-02-01T00:00:00.000Z', balanceSats: '1000' },
      { timestamp: '2026-02-15T00:00:00.000Z', balanceSats: '1000' },
    ])
  })
})

describe('partOfTransfer', () => {
  it("reads the Stack from either side of a move, as Strike's activity export words it", () => {
    expect(partOfTransfer('To Savings')).toEqual({ kind: 'stack', name: 'Savings' })
    expect(partOfTransfer('From Savings')).toEqual({ kind: 'stack', name: 'Savings' })
    expect(partOfTransfer("To Kids' college fund")).toEqual({ kind: 'stack', name: "Kids' college fund" })
  })

  it("reads the main balance's side, and nothing from rows Strike left blank", () => {
    expect(partOfTransfer('From bitcoin balance')).toEqual({ kind: 'main' })
    expect(partOfTransfer('To your bitcoin balance')).toEqual({ kind: 'main' })
    expect(partOfTransfer('')).toBeNull()
    expect(partOfTransfer(null)).toBeNull()
  })
})

describe('countedStatementRows', () => {
  const row = (amountBtc: string, description: string | null, type = 'stack transfer') => ({
    type,
    amountBtc,
    description,
  })
  // Strike's activity export lists each move as a pair: the Stack's side and the main balance's side.
  const intoSavings = [row('0.12', 'To Savings'), row('-0.12', 'From bitcoin balance')]
  const outOfSavings = [row('0.12', 'To your bitcoin balance'), row('-0.12', 'From Savings')]
  const leftOut = (...stacks: string[]) => ({ main: false, stacks: new Set(stacks) })

  it('keeps only the main balance side of moves into and out of a Stack that is left out', () => {
    const counted = countedStatementRows([...intoSavings, ...outOfSavings], leftOut('Savings'))
    expect(counted.map((r) => r.amountBtc)).toEqual(['-0.12', '0.12'])
  })

  it('keeps both sides of a move into a Stack that counts, so they cancel', () => {
    expect(countedStatementRows(intoSavings, leftOut('Other'))).toEqual(intoSavings)
  })

  it("keeps moves whose Stack the file doesn't name, and every other kind of row", () => {
    const rows = [row('-0.12', null), row('0.12', null), row('0.001', null, 'purchase')]
    expect(countedStatementRows(rows, leftOut('Savings'))).toEqual(rows)
  })

  it('drops main balance rows when the main balance is left out, keeping only the counted Stack side', () => {
    const purchase = row('0.06', null, 'purchase')
    const counted = countedStatementRows([purchase, ...intoSavings], { main: true, stacks: new Set() })
    expect(counted).toEqual([row('0.12', 'To Savings')])
  })
})

describe('strikeRename', () => {
  it('takes one Stack gone and one new with the same amount as a rename', () => {
    expect(strikeRename([main(), stack('Tokyo', '2000')], [{ name: 'Japan', balanceSats: '2000' }])).toEqual({
      from: 'Tokyo',
      to: 'Japan',
    })
  })

  it('finds no rename when the amounts differ or more than one Stack changed', () => {
    expect(strikeRename([stack('Tokyo', '2000')], [{ name: 'Japan', balanceSats: '2001' }])).toBeNull()
    expect(
      strikeRename(
        [stack('A', '1'), stack('B', '1')],
        [
          { name: 'C', balanceSats: '1' },
          { name: 'D', balanceSats: '1' },
        ],
      ),
    ).toBeNull()
  })
})
