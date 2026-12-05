import {
  Alert,
  AlertDescription,
  AlertIcon,
  Checkbox,
  HStack,
  Stack,
  Table,
  Tbody,
  Td,
  Text,
  Tfoot,
  Th,
  Thead,
  Tr,
} from '@chakra-ui/react'
import Decimal from 'decimal.js'
import { LayersIcon } from 'lucide-react'
import { useState } from 'react'
import { BitcoinAmount } from '../../bitcoin-amount'

export interface StrikeBalanceRow {
  kind: 'main' | 'stack'
  name: string
  balanceSats: string
  /** A Stack that appeared while new Stacks weren't counted automatically, until a choice is saved. */
  isNew?: boolean
  /** A Stack the app couldn't match to one the account had, until a choice is saved. */
  isUnresolved?: boolean
}

export interface StrikeSelection {
  includeMain: boolean
  includedStacks: string[]
  excludedStacks: string[]
  includeNewStacks: boolean
}

export const STRIKE_PICKER_TITLE = 'Choose what counts toward your balance'
export const STRIKE_PICKER_DESCRIPTION =
  'Strike splits your bitcoin between a main balance and any Stacks you create. Choose which ones count toward your balance in Control Center.'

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
      {balances.some((row) => row.isUnresolved === true) && (
        <Alert status="warning" borderRadius="md">
          <AlertIcon />
          <AlertDescription textStyle="text/sm">
            We couldn&apos;t reconcile your Stacks because some names changed in Strike. Select the Stacks you want
            reflected in your balance.
          </AlertDescription>
        </Alert>
      )}
      <Table variant="simple">
        <Thead>
          <Tr>
            <Th px={0}>
              <Text textStyle="overline/sm" fontWeight={600} color="neutral.600">
                Balances
              </Text>
            </Th>
            <Th px={0} isNumeric w="1%">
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
                <Td px={0} maxW={0}>
                  <HStack>
                    <Checkbox
                      id={id}
                      isChecked={choice.included.has(rowKey(row))}
                      onChange={() => {
                        choice.toggle(row)
                      }}
                    />
                    <Text
                      as="label"
                      htmlFor={id}
                      title={row.kind === 'main' ? undefined : row.name}
                      textStyle="text/sm"
                      fontWeight="medium"
                      color="neutral.600"
                      minW={0}
                      isTruncated
                    >
                      {row.kind === 'main' ? 'Bitcoin balance' : row.name}
                    </Text>
                    {row.kind === 'stack' && (
                      <HStack
                        flexShrink={0}
                        gap={1}
                        color="neutral.500"
                        bg="neutral.100"
                        borderRadius="full"
                        px={2}
                        py="1px"
                      >
                        <LayersIcon size={12} aria-hidden />
                        <Text textStyle="text/xs">Stack</Text>
                      </HStack>
                    )}
                    {row.isUnresolved === true && <StackTag>Unresolved</StackTag>}
                    {row.isNew === true && <StackTag>New</StackTag>}
                  </HStack>
                </Td>
                <Td px={0} isNumeric w="1%">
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
            <Th px={0} isNumeric w="1%" whiteSpace="nowrap">
              <Text textTransform="none" textStyle="text/md" fontWeight="medium" color="neutral.900">
                <BitcoinAmount btc={toBtc(includedTotal)} />
              </Text>
              <Text textTransform="none" textStyle="text/sm" color="neutral.500">
                of <BitcoinAmount btc={toBtc(total)} />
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

/** A small orange tag beside a Stack that's waiting for a choice. */
function StackTag({ children }: { children: string }): JSX.Element {
  return (
    <Text
      as="span"
      flexShrink={0}
      textStyle="text/xs"
      fontWeight="semibold"
      color="warning.700"
      bg="warning.50"
      borderRadius="full"
      px={2}
      py="1px"
    >
      {children}
    </Text>
  )
}
