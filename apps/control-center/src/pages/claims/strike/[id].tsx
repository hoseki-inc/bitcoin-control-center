import {
  Box,
  Button,
  Flex,
  HStack,
  Heading,
  Icon,
  IconButton,
  Modal,
  ModalBody,
  ModalCloseButton,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  Spinner,
  Stack,
  Text,
  Tooltip,
  chakra,
} from '@chakra-ui/react'
import { ErrorBanner } from '@hoseki/packages/ui/design-system'
import { format } from 'date-fns'
import { Decimal } from 'decimal.js'
import { InfoIcon, TriangleAlertIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { ExchangeAccountDetails } from '../../../components/claims/exchange-account-details'
import { StacksIcon } from '../../../components/claims/strike/new-stack-pulse'
import {
  STRIKE_PICKER_DESCRIPTION,
  STRIKE_PICKER_TITLE,
  StrikeBalancePicker,
  useStrikeChoice,
} from '../../../components/claims/strike/strike-balance-picker'
import { AccountDetailsSkeleton } from '../../../components/loading/page-skeletons'
import { type ParsedStrikeTx, parseStrikeCsv } from '../../../lib/strike-csv'
import { type RouterOutput, trpc } from '../../../trpc'
import { needsExchangeReconnect } from '../../../utils/exchange-connection-status'

/** Rows per import request, well under Sentinel's 1 MB request limit at about 250 bytes a row. */
const IMPORT_BATCH_SIZE = 1000

export function StrikeAccountDetailsPage(): JSX.Element {
  const { accountId } = useParams<{ accountId: string }>()
  const navigate = useNavigate()
  const utils = trpc.useUtils()
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [isChoosingStacks, setIsChoosingStacks] = useState(false)
  const [statementToConfirm, setStatementToConfirm] = useState<ParsedStrikeTx[] | null>(null)
  const [isStacksTooltipOpen, setIsStacksTooltipOpen] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const listQuery = trpc.portalProve.exchanges.strike.list.useQuery()
  const balancesQuery = trpc.portalProve.exchanges.strike.balances.useQuery(
    { accountId: accountId ?? '' },
    { enabled: accountId != null && accountId !== '' },
  )
  const refreshMutation = trpc.portalProve.exchanges.refreshBalance.useMutation()
  const deleteMutation = trpc.portalProve.exchanges.delete.useMutation()
  const importMutation = trpc.portalProve.exchanges.strike.importStatement.useMutation()
  const deleteMonthMutation = trpc.portalProve.exchanges.strike.deleteStatementMonth.useMutation()

  const gapQuery = trpc.portalProve.exchanges.strike.historyGap.useQuery(
    { accountId: accountId ?? '' },
    { enabled: accountId != null && accountId !== '' },
  )
  const monthsQuery = trpc.portalProve.exchanges.strike.listStatementMonths.useQuery(
    { accountId: accountId ?? '' },
    { enabled: accountId != null && accountId !== '' },
  )

  if (listQuery.isLoading) {
    return <AccountDetailsSkeleton />
  }

  const account = listQuery.data?.find((a) => a.id === accountId)

  if (!account) {
    return <ErrorBanner mt={8} mb={4} message="Strike account not found." />
  }

  const needsReconnect = needsExchangeReconnect(account)
  const accountDisplayName = account.displayName
  const strikeBalances = balancesQuery.data
  // With the main balance left out and no Stack left, this is the only way to count the main balance again.
  const hasStacks = strikeBalances?.balances.some((row) => row.kind === 'stack' || !row.included) ?? false
  const hasNewStack = strikeBalances?.balances.some((row) => row.isNew || row.isUnresolved) ?? false

  function handleReconnect(): void {
    if (accountId == null || accountId === '') {
      return
    }
    void navigate('/accounts/verify/strike', {
      state: {
        returnTo: `/accounts/strike/${accountId}`,
        replaceAccountId: accountId,
        displayName: accountDisplayName,
      },
    })
  }

  async function handleRefresh(): Promise<void> {
    if (accountId == null || accountId === '') {
      return
    }
    setIsRefreshing(true)
    try {
      await refreshMutation.mutateAsync({ accountId })
      await utils.portalProve.exchanges.strike.invalidate()
      await utils.portalProve.exchanges.list.invalidate()
      await utils.portalProve.portfolio.invalidate()
      toast.success('Balance refreshed')
    } catch (err) {
      await utils.portalProve.exchanges.strike.list.invalidate()
      await utils.portalProve.exchanges.list.invalidate()
      await utils.portalProve.portfolio.invalidate()
      const message = err instanceof Error ? err.message : 'Failed to refresh balance'
      toast.error(message)
    } finally {
      setIsRefreshing(false)
    }
  }

  async function handleDelete(): Promise<void> {
    if (accountId == null || accountId === '') {
      return
    }
    setIsDeleting(true)
    try {
      await deleteMutation.mutateAsync({ accountId })
      await utils.portalProve.exchanges.strike.list.invalidate()
      await utils.portalProve.exchanges.list.invalidate()
      await utils.portalProve.portfolio.invalidate()
      void navigate('/accounts')
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to remove account'
      toast.error(message)
      setIsDeleting(false)
    }
  }

  async function handleCsvFile(file: File): Promise<void> {
    if (accountId == null || accountId === '') {
      return
    }
    if (!file.name.toLowerCase().endsWith('.csv')) {
      toast.error('Please upload the CSV export, not the PDF.')
      return
    }

    setIsImporting(true)
    try {
      const text = await file.text()
      const parsed = parseStrikeCsv(text)
      if (parsed.isErr()) {
        toast.error(parsed.unwrapErr().message)
        return
      }
      const transactions = parsed.unwrap()

      if (transactions.length === 0) {
        toast.error('No Bitcoin transactions found. Upload a CSV exported from Strike.')
        return
      }
      // A monthly statement lists Stack moves without saying which Stack. That only matters when a part is left
      // out; when everything counts, the moves cancel out.
      const hasUnnamedStackMoves = transactions.some(
        (tx) => tx.type === 'stack transfer' && (tx.description ?? '') === '',
      )
      const leavesPartOut = strikeBalances?.balances.some((row) => !row.included) ?? false
      if (hasUnnamedStackMoves && leavesPartOut) {
        setStatementToConfirm(transactions)
        return
      }
      await importRows(transactions)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to import statement'
      toast.error(message)
    } finally {
      setIsImporting(false)
    }
  }

  async function importRows(transactions: ParsedStrikeTx[]): Promise<void> {
    if (accountId == null || accountId === '') {
      return
    }
    setIsImporting(true)
    try {
      // Sentinel caps a request at 1 MB, and an activity export can hold years of rows.
      let imported = 0
      let skipped = 0
      for (let start = 0; start < transactions.length; start += IMPORT_BATCH_SIZE) {
        const batch = transactions.slice(start, start + IMPORT_BATCH_SIZE)
        const result = await importMutation.mutateAsync({ accountId, transactions: batch })
        imported += result.imported
        skipped += result.skipped
      }

      toast.success(
        `Imported ${imported} transaction${imported === 1 ? '' : 's'}${skipped > 0 ? ` (${skipped} duplicates skipped)` : ''}`,
      )
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to import statement'
      toast.error(message)
    } finally {
      // Batches that landed before an error stay; importing the file again skips them.
      await Promise.all([monthsQuery.refetch(), gapQuery.refetch()])
      setIsImporting(false)
    }
  }

  async function handleDeleteMonth(month: string): Promise<void> {
    if (accountId == null || accountId === '') {
      return
    }
    try {
      await deleteMonthMutation.mutateAsync({ accountId, statementMonth: month })
      await Promise.all([monthsQuery.refetch(), gapQuery.refetch()])
      toast.success(`Removed ${formatMonth(month)} statement`)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to delete statement'
      toast.error(message)
    }
  }

  return (
    <ExchangeAccountDetails
      exchangeName="Strike"
      logoSrc="/images/exchanges/strike-icon.svg"
      displayName={account.displayName}
      balance={account.balance}
      createdAt={account.createdAt}
      needsReconnect={needsReconnect}
      isRefreshing={isRefreshing}
      isDeleting={isDeleting}
      onReconnect={handleReconnect}
      onRefresh={() => {
        void handleRefresh()
      }}
      onDelete={() => {
        void handleDelete()
      }}
      amountAction={
        hasStacks ? (
          // Closing the window puts focus back on this button; show the tooltip then only for keyboard focus.
          <Tooltip label="Choose Stacks" hasArrow isOpen={isStacksTooltipOpen}>
            <IconButton
              aria-label="Choose Stacks"
              icon={<StacksIcon hasNewStack={hasNewStack} />}
              size="xs"
              h="20px"
              minW="20px"
              variant="ghost"
              color="neutral.500"
              onMouseEnter={() => {
                setIsStacksTooltipOpen(true)
              }}
              onMouseLeave={() => {
                setIsStacksTooltipOpen(false)
              }}
              onFocus={(event) => {
                setIsStacksTooltipOpen(event.currentTarget.matches(':focus-visible'))
              }}
              onBlur={() => {
                setIsStacksTooltipOpen(false)
              }}
              onClick={() => {
                setIsStacksTooltipOpen(false)
                setIsChoosingStacks(true)
              }}
            />
          </Tooltip>
        ) : null
      }
    >
      <hr />

      <Box maxW="640px" mx="auto" w="100%">
        <Heading textStyle="text/lg" fontWeight="semibold" mb={3}>
          Import Strike Activity
        </Heading>
        <HStack align="start" spacing={1.5} mb={4} px={3} py={2} bg="neutral.50" borderRadius="md" color="neutral.500">
          <Box as="span" mt="3px" flexShrink={0}>
            <InfoIcon size={12} aria-hidden />
          </Box>
          <Text textStyle="text/xs">
            Using Stacks? Import the activity export from your Strike dashboard for accurate portfolio history.
          </Text>
        </HStack>

        {gapQuery.data && (
          <HStack
            align="start"
            spacing={1.5}
            mb={4}
            px={3}
            py={2}
            bg="warning.50"
            borderRadius="md"
            color="warning.800"
          >
            <Box as="span" mt="3px" flexShrink={0}>
              <TriangleAlertIcon size={12} aria-hidden />
            </Box>
            <Text textStyle="text/xs">
              Your imported history is off from your balance by {formatBtc(gapQuery.data.gapSats)}
              {gapQuery.data.stackMoves ? ' because of Stack moves' : ''}. Import the activity export from the Activity
              screen in your Strike dashboard to {gapQuery.data.stackMoves ? 'fix it' : 'fill the gaps'}.
            </Text>
          </HStack>
        )}

        {/* CSV Drop Zone */}
        <CsvDropZone
          isDragging={isDragging}
          setIsDragging={setIsDragging}
          isImporting={isImporting}
          fileInputRef={fileInputRef}
          onFile={(file) => {
            void handleCsvFile(file)
          }}
        />

        {/* Imported months, one line each: a statement is hundreds of rows for anyone buying often. */}
        {monthsQuery.data && monthsQuery.data.length > 0 && (
          <Box mt={6}>
            <Text textStyle="label/sm" fontWeight="semibold" mb={2}>
              Imported Statements
            </Text>
            <Stack spacing={2}>
              {monthsQuery.data.map((month) => (
                <Flex
                  key={month.statementMonth}
                  align="center"
                  gap={3}
                  px={4}
                  py={2.5}
                  borderWidth="1px"
                  borderColor="neutral.200"
                  borderRadius="md"
                >
                  <Text textStyle="text/sm" fontWeight="medium" flex={1}>
                    {formatMonth(month.statementMonth)}
                  </Text>
                  <Text textStyle="text/sm" color="neutral.500" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                    {month.transactions} transaction{month.transactions === 1 ? '' : 's'} ·{' '}
                    {formatNetBtc(month.netSats)} net
                  </Text>
                  <Button
                    size="xs"
                    variant="ghost"
                    color="error.500"
                    onClick={() => {
                      void handleDeleteMonth(month.statementMonth)
                    }}
                  >
                    Remove
                  </Button>
                </Flex>
              ))}
            </Stack>
          </Box>
        )}
      </Box>

      <Modal
        isOpen={statementToConfirm !== null}
        onClose={() => {
          setStatementToConfirm(null)
        }}
        isCentered
      >
        <ModalOverlay />
        <ModalContent>
          <ModalHeader textStyle="text/lg">This looks like a monthly statement</ModalHeader>
          <ModalCloseButton />
          <ModalBody>
            <Text textStyle="text/sm" color="neutral.600">
              Monthly statements don&apos;t show which Stack each move belongs to. For accurate Stacks reporting, import
              the activity export from the Activity screen in your Strike dashboard.
            </Text>
          </ModalBody>
          <ModalFooter gap={2}>
            <Button
              variant="outline"
              onClick={() => {
                setStatementToConfirm(null)
              }}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                const rows = statementToConfirm
                setStatementToConfirm(null)
                if (rows) {
                  void importRows(rows)
                }
              }}
            >
              Import Anyway
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>

      <Modal
        isOpen={isChoosingStacks}
        onClose={() => {
          setIsChoosingStacks(false)
        }}
        size="lg"
        isCentered
      >
        <ModalOverlay />
        {isChoosingStacks && strikeBalances && (
          <ChooseStacksModalContent
            accountId={account.id}
            earlier={strikeBalances}
            onClose={() => {
              setIsChoosingStacks(false)
            }}
          />
        )}
      </Modal>
    </ExchangeAccountDetails>
  )
}

/** The connect step's picker, starting from the account's current choices; Save applies them. */
function ChooseStacksModalContent({
  accountId,
  earlier,
  onClose,
}: {
  accountId: string
  earlier: RouterOutput['portalProve']['exchanges']['strike']['balances']
  onClose: () => void
}): JSX.Element {
  const utils = trpc.useUtils()
  const setSelection = trpc.portalProve.exchanges.strike.setSelection.useMutation()
  const markStacksSeen = trpc.portalProve.exchanges.strike.markStacksSeen.useMutation()
  // Keep the rows as they were on opening, so new Stacks stay tagged while the window is open.
  const [balances] = useState(earlier.balances)
  const choice = useStrikeChoice(balances, earlier)
  const hasNewStack = balances.some((row) => row.isNew || row.isUnresolved)
  const markSeen = markStacksSeen.mutate

  // Opening the window counts as seeing the new Stacks, so the notice goes away everywhere.
  useEffect(() => {
    if (hasNewStack) {
      markSeen(
        { accountId },
        {
          onSuccess: () => {
            void utils.portalProve.exchanges.strike.newStacks.invalidate()
            void utils.portalProve.exchanges.strike.balances.invalidate({ accountId })
          },
        },
      )
    }
  }, [accountId, hasNewStack, markSeen, utils])

  async function save(): Promise<void> {
    try {
      await setSelection.mutateAsync({ accountId, selection: choice.selection() })
      await Promise.all([
        utils.portalProve.exchanges.strike.invalidate(),
        utils.portalProve.exchanges.list.invalidate(),
        utils.portalProve.portfolio.invalidate(),
      ])
      onClose()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save your choices")
    }
  }

  return (
    <ModalContent>
      <ModalHeader textStyle="text/lg">{STRIKE_PICKER_TITLE}</ModalHeader>
      <ModalCloseButton />
      <ModalBody>
        <Stack gap={5}>
          <Text textStyle="text/sm" color="neutral.600">
            {STRIKE_PICKER_DESCRIPTION}
          </Text>
          <StrikeBalancePicker balances={balances} choice={choice} />
        </Stack>
      </ModalBody>
      <ModalFooter gap={2}>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          isDisabled={choice.included.size === 0}
          isLoading={setSelection.isLoading}
          onClick={() => {
            void save()
          }}
        >
          Save
        </Button>
      </ModalFooter>
    </ModalContent>
  )
}

function CsvDropZone({
  isDragging,
  setIsDragging,
  isImporting,
  fileInputRef,
  onFile,
}: {
  isDragging: boolean
  setIsDragging: (v: boolean) => void
  isImporting: boolean
  fileInputRef: React.RefObject<HTMLInputElement>
  onFile: (file: File) => void
}): JSX.Element {
  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setIsDragging(true)
    },
    [setIsDragging],
  )

  const handleDragLeave = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setIsDragging(false)
    },
    [setIsDragging],
  )

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setIsDragging(false)
      const file = e.dataTransfer.files[0]
      if (file) {
        onFile(file)
      }
    },
    [setIsDragging, onFile],
  )

  return (
    <>
      <Flex
        as="button"
        type="button"
        width="full"
        _focusVisible={{ boxShadow: 'outline' }}
        direction="column"
        align="center"
        justify="center"
        py={8}
        px={4}
        borderWidth="2px"
        borderStyle="dashed"
        borderColor={isDragging ? 'primary.400' : 'neutral.200'}
        borderRadius="lg"
        bg={isDragging ? 'primary.50' : 'neutral.25'}
        cursor="pointer"
        transition="all 0.15s ease"
        _hover={{ borderColor: 'neutral.400', bg: 'neutral.50' }}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={() => fileInputRef.current?.click()}
      >
        <Icon viewBox="0 0 24 24" boxSize="28px" color="neutral.400" mb={2}>
          <path
            d="M12 16V4m0 0l-4 4m4-4l4 4M4 14v4a2 2 0 002 2h12a2 2 0 002-2v-4"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </Icon>
        {isImporting ? (
          <HStack as="span" spacing={2}>
            <Spinner as="span" size="sm" />
            <Text as="span" textStyle="text/sm" color="neutral.600">
              Importing...
            </Text>
          </HStack>
        ) : (
          <>
            <Text as="span" textStyle="text/sm" fontWeight="medium" color="neutral.700">
              Drop Strike CSV here or click to browse
            </Text>
            <Text as="span" textStyle="text/xs" color="neutral.400" mt={0.5}>
              CSV files only.
            </Text>
          </>
        )}
      </Flex>
      <chakra.input
        ref={fileInputRef}
        type="file"
        accept=".csv"
        display="none"
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) {
            onFile(file)
          }
          e.target.value = ''
        }}
      />
    </>
  )
}

function formatMonth(yyyymm: string): string {
  const [year, month] = yyyymm.split('-')
  const date = new Date(Number(year), Number(month) - 1)
  return format(date, 'MMMM yyyy')
}

function formatNetBtc(sats: string): string {
  const btc = new Decimal(sats).div(100_000_000).toFixed(8)
  return sats.startsWith('-') ? `−₿${btc.slice(1)}` : `+₿${btc}`
}

function formatBtc(sats: string): string {
  return `₿${new Decimal(sats).abs().div(100_000_000).toFixed(8)}`
}
