import { Box, CloseButton, HStack, Link, Text } from '@chakra-ui/react'
import { LayersIcon } from 'lucide-react'
import { toast } from 'sonner'
import { trpc } from '../../trpc'

/**
 * A strip above the header while a Strike account has Stacks that opened while new Stacks weren't
 * included automatically. Applying includes them; closing leaves them out. Either way it stops asking.
 */
export function NewStackNotice(): JSX.Element {
  const utils = trpc.useUtils()
  const newStacks = trpc.portalProve.exchanges.strike.newStacks.useQuery()
  const settle = trpc.portalProve.exchanges.strike.settleNewStacks.useMutation()
  const shown = (newStacks.data?.length ?? 0) > 0

  async function settleAll(include: boolean): Promise<void> {
    try {
      await settle.mutateAsync({ include })
      await Promise.all([
        utils.portalProve.exchanges.strike.invalidate(),
        utils.portalProve.exchanges.list.invalidate(),
        utils.portalProve.portfolio.getData.invalidate(),
      ])
    } catch {
      toast.error("Couldn't save that", { description: 'Try again in a moment.' })
    }
  }

  return (
    <Box as="output" display="block">
      {shown && (
        <Box bg="neutral.100" borderBottom="1px solid" borderColor="neutral.200" color="neutral.900">
          <HStack maxW="928px" mx="auto" px={{ base: 4, md: 6 }} py={2} gap={3}>
            <Box flexShrink={0} color="neutral.600" aria-hidden>
              <LayersIcon size={16} />
            </Box>
            <Text textStyle="text/sm" flex={1} minW={0}>
              Found a new Stack in your Strike account.{' '}
              <Link
                as="button"
                fontWeight="semibold"
                disabled={settle.isLoading}
                onClick={() => {
                  void settleAll(true)
                }}
              >
                Apply it now
              </Link>
            </Text>
            <CloseButton
              size="sm"
              color="neutral.500"
              borderRadius="full"
              aria-label="Dismiss"
              isDisabled={settle.isLoading}
              onClick={() => {
                void settleAll(false)
              }}
            />
          </HStack>
        </Box>
      )}
    </Box>
  )
}
