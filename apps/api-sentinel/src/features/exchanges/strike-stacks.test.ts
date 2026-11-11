import { describe, expect, it } from 'vitest'
import type { StrikeBalances } from './strike'
import { type StrikeBalancePart, includedSats, reconcileStrikeBalances, selectStrikeBalances } from './strike-stacks'

function fetched(...stacks: Array<[string, string]>): StrikeBalances {
  return { mainSats: '1000', stacks: stacks.map(([name, balanceSats]) => ({ name, balanceSats })) }
}

function main(included = true): StrikeBalancePart {
  return { kind: 'main', name: '', balanceSats: '1000', included, isNew: false }
}

function stack(name: string, balanceSats: string, included = true, isNew = false): StrikeBalancePart {
  return { kind: 'stack', name, balanceSats, included, isNew }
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

  it('treats a rename with a changed amount as a closed Stack and a new one', () => {
    const previous = [main(), stack('Travel', '30', true)]
    expect(reconcileStrikeBalances(previous, fetched(['Vacation', '35']), false)).toEqual([
      main(),
      stack('Vacation', '35', false, true),
    ])
  })

  it("doesn't guess when more than one Stack changed name", () => {
    const previous = [main(), stack('A', '30', false), stack('B', '30', false)]
    expect(reconcileStrikeBalances(previous, fetched(['C', '30'], ['D', '30']), true)).toEqual([
      main(),
      stack('C', '30'),
      stack('D', '30'),
    ])
  })
})
