import {
  Alert,
  AlertDescription,
  AlertIcon,
  Box,
  Button,
  Flex,
  FormControl,
  FormErrorMessage,
  FormLabel,
  Heading,
  Input,
  Stack,
  Text,
} from '@chakra-ui/react'
import { zodResolver } from '@hookform/resolvers/zod'
import { ClaimConnectionWrapper, WizardFooter } from '@hoseki/packages/ui/wallet-ui'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { useLocation, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { z } from 'zod'
import { parseNavigationState } from '../../../lib/navigation-state'
import { type RouterOutput, trpc } from '../../../trpc'
import { ExchangeConnected, ExchangeConnecting } from '../exchange-connection'
import {
  STRIKE_PICKER_DESCRIPTION,
  STRIKE_PICKER_TITLE,
  StrikeBalancePicker,
  type StrikeSelection,
  useStrikeChoice,
} from './strike-balance-picker'

type ConnectedAccount = RouterOutput['portalProve']['exchanges']['strike']['connect']
type CheckedBalances = RouterOutput['portalProve']['exchanges']['strike']['check']
type EarlierBalances = RouterOutput['portalProve']['exchanges']['strike']['balances']

const strikeFormSchema = z.object({
  apiKey: z.string().min(1, 'API Key is required'),
  displayName: z.string().min(1, 'Display name is required'),
})

type StrikeFormData = z.infer<typeof strikeFormSchema>

// The key is checked before anything is saved, so someone can choose Stacks first.
type Step = 'form' | 'checking' | 'choose' | 'loading' | 'success'

export function ConnectStrike(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const routeState = parseNavigationState(location.state)
  const returnTo = routeState?.returnTo ?? '/accounts'
  const replaceAccountId = routeState?.replaceAccountId
  const isReconnect = Boolean(replaceAccountId)
  const [step, setStep] = useState<Step>('form')
  const [connectedAccount, setConnectedAccount] = useState<ConnectedAccount | null>(null)
  const [submitted, setSubmitted] = useState<{ form: StrikeFormData; balances: CheckedBalances } | null>(null)

  const utils = trpc.useUtils()
  const checkMutation = trpc.portalProve.exchanges.strike.check.useMutation()
  const connectMutation = trpc.portalProve.exchanges.strike.connect.useMutation()
  // A reconnect starts from the account's earlier choices.
  const earlierQuery = trpc.portalProve.exchanges.strike.balances.useQuery(
    { accountId: replaceAccountId ?? '' },
    { enabled: isReconnect },
  )

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<StrikeFormData>({
    resolver: zodResolver(strikeFormSchema),
    defaultValues: { apiKey: '', displayName: routeState?.displayName ?? '' },
  })

  async function connect(data: StrikeFormData, selection?: StrikeSelection): Promise<void> {
    setStep('loading')
    try {
      const account = await connectMutation.mutateAsync({
        apiKey: data.apiKey,
        displayName: data.displayName,
        replaceAccountId,
        selection,
      })
      setConnectedAccount(account)
      setStep('success')
      // Invalidate cached control center data so charts refresh with new exchange data
      void utils.portalProve.portfolio.getData.invalidate()
      void utils.portalProve.exchanges.list.invalidate()
      void utils.portalProve.exchanges.strike.invalidate()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to connect Strike account'
      toast.error(message)
      setStep(selection ? 'choose' : 'form')
    }
  }

  async function onSubmit(data: StrikeFormData): Promise<void> {
    setStep('checking')
    try {
      const balances = await checkMutation.mutateAsync({ apiKey: data.apiKey })
      // A likely duplicate stops at the picker so the warning is seen before anything is saved.
      if (balances.stacks.length === 0 && (isReconnect || !balances.looksAlreadyConnected)) {
        await connect(data)
        return
      }
      setSubmitted({ form: data, balances })
      setStep('choose')
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to connect Strike account'
      toast.error(message)
      setStep('form')
    }
  }

  // A reconnect waits for the earlier choices so the picker can start from them.
  if (step === 'checking' || (step === 'choose' && isReconnect && earlierQuery.isLoading)) {
    return <ExchangeConnecting exchange="strike" />
  }

  if (step === 'choose' && submitted) {
    return (
      <ChooseStrikeBalances
        balances={submitted.balances}
        earlier={earlierQuery.data}
        isReconnect={isReconnect}
        looksAlreadyConnected={!isReconnect && submitted.balances.looksAlreadyConnected}
        onBack={() => {
          setStep('form')
        }}
        onConnect={(selection) => {
          void connect(submitted.form, selection)
        }}
      />
    )
  }

  if (step === 'loading') {
    return <ExchangeConnecting exchange="strike" />
  }

  if (step === 'success' && connectedAccount) {
    return (
      <ExchangeConnected exchange="strike" account={connectedAccount} isReconnect={isReconnect} returnTo={returnTo} />
    )
  }

  return (
    <ClaimConnectionWrapper>
      <form
        onSubmit={(event) => {
          handleSubmit(onSubmit)(event).catch(() => {
            toast.error('Unable to submit the connection form. Please try again.')
          })
        }}
      >
        <Stack gap={6} pt={8} pb={WizardFooter.padding}>
          {/* Header */}
          <Flex align="center" gap={3}>
            <img src="/images/exchanges/strike-icon.svg" alt="Strike" style={{ height: '32px' }} />
            <Heading as="h1" textStyle="text/2xl" fontWeight="medium" color="neutral.900">
              {isReconnect ? 'Reconnect Strike Account' : 'Connect Strike Account'}
            </Heading>
          </Flex>
          <Text textStyle="text/md" color="neutral.600">
            Enter your Strike API key to import your Bitcoin balance. Only read-only access is required.
          </Text>

          {/* Form fields */}
          <Stack gap={4}>
            <FormControl isInvalid={!!errors.displayName}>
              <FormLabel textStyle="text/sm" color="neutral.600">
                Account Name
              </FormLabel>
              <Input {...register('displayName')} placeholder="e.g. My Strike Account" />
              <FormErrorMessage>{errors.displayName?.message}</FormErrorMessage>
            </FormControl>

            <FormControl isInvalid={!!errors.apiKey}>
              <FormLabel textStyle="text/sm" color="neutral.600">
                API Key
              </FormLabel>
              <Input {...register('apiKey')} placeholder="Paste your Strike API key" fontFamily="mono" />
              <FormErrorMessage>{errors.apiKey?.message}</FormErrorMessage>
            </FormControl>
          </Stack>

          {/* Instructions */}
          <Box bg="neutral.50" borderRadius="md" p={4}>
            <Text textStyle="text/sm" fontWeight="semibold" color="neutral.900" mb={2}>
              How to create a Strike API key
            </Text>
            <Stack gap={2} as="ol" listStyleType="decimal" pl={4}>
              <Text as="li" textStyle="text/sm" color="neutral.700">
                Go to{' '}
                <Text
                  as="a"
                  href="https://dashboard.strike.me/developer/api-keys"
                  target="_blank"
                  rel="noopener noreferrer"
                  color="neutral.900"
                  textDecoration="underline"
                >
                  Strike Developer Dashboard
                </Text>{' '}
                and sign in.
              </Text>
              <Text as="li" textStyle="text/sm" color="neutral.700">
                Click &ldquo;Create API key&rdquo; and give it a descriptive name like &ldquo;Bitcoin Control
                Center&rdquo;.
              </Text>
              <Text as="li" textStyle="text/sm" color="neutral.700">
                Under &ldquo;Account&rdquo;, turn on &ldquo;Read account balances&rdquo;. Strike doesn&rsquo;t turn this
                on by default, and Control Center can&rsquo;t read your balance without it.
              </Text>
              <Text as="li" textStyle="text/sm" color="neutral.700">
                Copy the API key and paste it above. Your key will be encrypted and stored securely.
              </Text>
            </Stack>
          </Box>

          {/* Info box */}
          <Box border="1px solid" borderColor="neutral.200" borderRadius="md" p={4} bg="shades.0">
            <Text textStyle="text/sm" fontWeight="semibold" color="neutral.900" mb={1}>
              What is being accessed?
            </Text>
            <Text textStyle="text/sm" color="neutral.600">
              Only your balance is read. Control Center needs &ldquo;Read account balances&rdquo; and nothing that
              creates invoices, sends payments or trades.
            </Text>
          </Box>
        </Stack>

        <WizardFooter
          leftButton={
            <Button
              variant="outline"
              onClick={() => {
                void navigate(returnTo)
              }}
            >
              Cancel
            </Button>
          }
          rightButton={<Button type="submit">Continue</Button>}
        />
      </form>
    </ClaimConnectionWrapper>
  )
}

function ChooseStrikeBalances({
  balances,
  earlier,
  isReconnect,
  looksAlreadyConnected,
  onBack,
  onConnect,
}: {
  balances: CheckedBalances
  earlier: EarlierBalances | undefined
  isReconnect: boolean
  looksAlreadyConnected: boolean
  onBack: () => void
  onConnect: (selection: StrikeSelection) => void
}): JSX.Element {
  const rows = [
    { kind: 'main' as const, name: '', balanceSats: balances.mainSats },
    ...balances.stacks.map((stack) => ({ kind: 'stack' as const, ...stack })),
  ]
  const choice = useStrikeChoice(rows, earlier)

  return (
    <ClaimConnectionWrapper>
      <Stack gap={6} pt={8} pb={WizardFooter.padding}>
        <Flex align="center" gap={3}>
          <img src="/images/exchanges/strike-icon.svg" alt="Strike" style={{ height: '32px' }} />
          <Heading as="h1" textStyle="text/2xl" fontWeight="medium" color="neutral.900">
            {STRIKE_PICKER_TITLE}
          </Heading>
        </Flex>
        <Text textStyle="text/md" color="neutral.600">
          {STRIKE_PICKER_DESCRIPTION}
        </Text>
        {looksAlreadyConnected && (
          <Alert status="warning" borderRadius="md">
            <AlertIcon />
            <AlertDescription textStyle="text/sm">
              This looks like a Strike account you&apos;ve already connected.
            </AlertDescription>
          </Alert>
        )}
        <StrikeBalancePicker balances={rows} choice={choice} />
      </Stack>
      <WizardFooter
        leftButton={
          <Button variant="outline" onClick={onBack}>
            Back
          </Button>
        }
        rightButton={
          <Button
            isDisabled={choice.included.size === 0}
            onClick={() => {
              onConnect(choice.selection())
            }}
          >
            {isReconnect ? 'Reconnect Account' : 'Connect Account'}
          </Button>
        }
      />
    </ClaimConnectionWrapper>
  )
}
