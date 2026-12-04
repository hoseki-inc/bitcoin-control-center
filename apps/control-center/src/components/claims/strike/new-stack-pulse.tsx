import { Box, keyframes } from '@chakra-ui/react'
import { LayersIcon } from 'lucide-react'
import { trpc } from '../../../trpc'

const ring = keyframes`
  0% { transform: scale(1); opacity: 0.6; }
  70%, 100% { transform: scale(3); opacity: 0; }
`

/** The Strike accounts with a Stack that waits to be counted or left out. */
export function useAccountsWithNewStacks(): Set<string> {
  const newStacks = trpc.portalProve.exchanges.strike.newStacks.useQuery()
  return new Set(newStacks.data?.map((account) => account.accountId))
}

/** A small orange dot that pulses at the top-right corner of its positioned parent. */
export function PulseDot(): JSX.Element {
  return (
    <Box
      as="span"
      position="absolute"
      top="-3px"
      right="-3px"
      boxSize="7px"
      borderRadius="full"
      bg="warning.500"
      boxShadow="0 0 0 2px white"
      aria-hidden
      _after={{
        content: '""',
        position: 'absolute',
        inset: 0,
        borderRadius: 'full',
        bg: 'warning.500',
        animation: `${ring} 1.8s ease-out infinite`,
      }}
      sx={{ '@media (prefers-reduced-motion: reduce)': { '&::after': { animation: 'none', opacity: 0 } } }}
    />
  )
}

/** The layers icon, orange with a pulsing dot while the account has a new Stack. */
export function StacksIcon({ hasNewStack }: { hasNewStack: boolean }): JSX.Element {
  return (
    <Box as="span" position="relative" display="inline-flex" color={hasNewStack ? 'warning.600' : undefined}>
      <LayersIcon size={14} aria-hidden />
      {hasNewStack && <PulseDot />}
    </Box>
  )
}
