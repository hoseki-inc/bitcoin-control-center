import { Checkbox, HStack, Stack, Table, Tbody, Td, Text, Tfoot, Th, Thead, Tr } from '@chakra-ui/react'
import Decimal from 'decimal.js'
import { LayersIcon } from 'lucide-react'
import { useState } from 'react'
import { BitcoinAmount } from '../../bitcoin-amount'

export interface StrikeBalanceRow {
  kind: 'main' | 'stack'
  name: string
  balanceSats: string
}

export interface StrikeSelection {
  includeMain: boolean
  includedStacks: string[]
  excludedStacks: string[]
  includeNewStacks: boolean
}

export const STRIKE_PICKER_TITLE = 'Choose what counts toward your balance'
export const STRIKE_PICKER_DESCRIPTION =
  'Strike lets you split your bitcoin into Stacks, separate balances inside one account. Select the ones you would like to include in your balance.'

function rowKey(row: StrikeBalanceRow): string {
  return `${row.kind}:${row.name}`
}

function toBtc(sats: string | bigint): Decimal {
  return new Decimal(sats.toString()).div(100_000_000)
}

export interface StrikeChoice {
  included: Set<string>
  toggle: (row: StrikeBalanceRow) => void
  includeNewStacks: boolean
  setIncludeNewStacks: (value: boolean) => void
  selection: () => StrikeSelection
}

/**
 * What someone has checked. Rows start checked unless `earlier` left them out, so a reconnect keeps
 * its choices and anything not seen before starts included.
 */
export function useStrikeChoice(
  balances: StrikeBalanceRow[],
  earlier?: { balances: Array<StrikeBalanceRow & { included: boolean }>; includeNewStacks: boolean },
): StrikeChoice {
  const excludedEarlier = new Set(earlier?.balances.filter((row) => !row.included).map(rowKey))
  const [included, setIncluded] = useState(
    () => new Set(balances.map(rowKey).filter((key) => !excludedEarlier.has(key))),
  )
  const [includeNewStacks, setIncludeNewStacks] = useState(earlier?.includeNewStacks ?? true)

  return {
    included,
    toggle: (row: StrikeBalanceRow): void => {
      setIncluded((previous) => {
        const next = new Set(previous)
        if (!next.delete(rowKey(row))) {
          next.add(rowKey(row))
        }
        return next
      })
    },
    includeNewStacks,
    setIncludeNewStacks,
    selection: (): StrikeSelection => {
      const stacks = balances.filter((row) => row.kind === 'stack')
      return {
        includeMain: balances.some((row) => row.kind === 'main' && included.has(rowKey(row))),
        includedStacks: stacks.filter((row) => included.has(rowKey(row))).map((row) => row.name),
        excludedStacks: stacks.filter((row) => !included.has(rowKey(row))).map((row) => row.name),
        includeNewStacks,
      }
    },
  }
}

/** The main balance and each Stack with a checkbox, the included total, and the new-Stack setting. */
export function StrikeBalancePicker({
  balances,
  choice,
}: {
  balances: StrikeBalanceRow[]
  choice: StrikeChoice
}): JSX.Element {
  const includedTotal = balances
    .filter((row) => choice.included.has(rowKey(row)))
    .reduce((total, row) => total + BigInt(row.balanceSats), 0n)
  const total = balances.reduce((sum, row) => sum + BigInt(row.balanceSats), 0n)

  return (
    <Stack gap={5}>
      <Table variant="simple">
        <Thead>
          <Tr>
            <Th px={0}>
              <Text textStyle="overline/sm" fontWeight={600} color="neutral.600">
                Balances
              </Text>
            </Th>
            <Th px={0} isNumeric>
              <Text textStyle="overline/sm" fontWeight={600} color="neutral.600">
                Bitcoin
              </Text>
            </Th>
          </Tr>
        </Thead>
        <Tbody>
          {balances.map((row) => {
            const id = `strike_balance_${rowKey(row)}`
            return (
              <Tr key={rowKey(row)}>
                <Td px={0}>
                  <HStack>
                    <Checkbox
                      id={id}
                      isChecked={choice.included.has(rowKey(row))}
                      onChange={() => {
                        choice.toggle(row)
                      }}
                    />
                    <Text as="label" htmlFor={id} textStyle="text/sm" fontWeight="medium" color="neutral.600">
                      {row.kind === 'main' ? 'Bitcoin balance' : row.name}
                    </Text>
                    {row.kind === 'stack' && (
                      <HStack gap={1} color="neutral.500" bg="neutral.100" borderRadius="full" px={2} py="1px">
                        <LayersIcon size={12} aria-hidden />
                        <Text textStyle="text/xs">Stack</Text>
                      </HStack>
                    )}
                  </HStack>
                </Td>
                <Td px={0} isNumeric>
                  <Text textStyle="text/sm" fontWeight="medium" whiteSpace="nowrap">
                    <BitcoinAmount btc={toBtc(row.balanceSats)} />
                  </Text>
                </Td>
              </Tr>
            )
          })}
        </Tbody>
        <Tfoot>
          <Tr>
            <Th px={0}>
              <Text textTransform="none" textStyle="text/md" fontWeight="medium" color="neutral.900">
                Included
              </Text>
            </Th>
            <Th px={0} isNumeric>
              <Text textTransform="none" textStyle="text/md" fontWeight="medium" color="neutral.900">
                <BitcoinAmount btc={toBtc(includedTotal)} />{' '}
                <Text as="span" color="neutral.500" fontWeight="regular">
                  of <BitcoinAmount btc={toBtc(total)} />
                </Text>
              </Text>
            </Th>
          </Tr>
        </Tfoot>
      </Table>
      <Checkbox
        isChecked={choice.includeNewStacks}
        onChange={(event) => {
          choice.setIncludeNewStacks(event.target.checked)
        }}
      >
        <Text textStyle="text/sm" color="neutral.900">
          Include new Stacks automatically
        </Text>
      </Checkbox>
    </Stack>
  )
}
