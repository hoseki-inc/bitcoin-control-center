import { Box } from '@chakra-ui/react'
import type { ReactNode } from 'react'
import { trpc } from '../../trpc'
import { needsExchangeReconnect } from '../../utils/exchange-connection-status'
import { useAccountsWithNewStacks } from '../claims/strike/new-stack-pulse'

/** "Accounts" in the menu, with a dot when an account needs something: red to reconnect, orange for a new Stack. */
export function AccountsMenuLabel({ children }: { children: ReactNode }): JSX.Element {
  const exchanges = trpc.portalProve.exchanges.list.useQuery()
  const accountsWithNewStacks = useAccountsWithNewStacks()
  const color =
    exchanges.data?.some(needsExchangeReconnect) === true
      ? 'error.500'
      : accountsWithNewStacks.size > 0
        ? 'warning.500'
        : null

  return (
    <Box as="span" position="relative">
      {children}
      {color !== null && (
        <Box
          as="span"
          position="absolute"
          top="-2px"
          right="-10px"
          boxSize="8px"
          borderRadius="full"
          bg={color}
          boxShadow="0 0 0 2px white"
          aria-hidden
        />
      )}
    </Box>
  )
}
