// @vitest-environment node
import { parseUnknown } from '@hoseki/packages/result'
import { TestChakraProvider as ChakraProvider } from '@hoseki/packages/testing/chakra-provider'
import { QueryClient, notifyManager } from '@tanstack/react-query'
import { type Operation, TRPCClientError } from '@trpc/client'
import { MotionGlobalConfig } from 'framer-motion'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { toast } from 'sonner'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { INITIAL_GATE, useGate } from '../../pin/gate'
import { TestTrpcProvider, createTestTrpcClient } from '../../testing/trpc'
import { CoinbaseAccountDetailsPage } from './coinbase/[id]'
import { StrikeAccountDetailsPage } from './strike/[id]'

const browser = await vi.hoisted(async () => {
  const { createBrowserDom, installBrowserDom } = await import('@hoseki/packages/testing/browser-dom')
  let initialDom: ReturnType<typeof createBrowserDom> | undefined = createBrowserDom()
  installBrowserDom(initialDom)
  return {
    acquire: () => {
      const dom = initialDom ?? createBrowserDom()
      initialDom = undefined
      installBrowserDom(dom)
      return dom
    },
  }
})

function ReconnectTargetProbe(): JSX.Element {
  const location = useLocation()
  return (
    <div data-testid="reconnect-target">
      {location.pathname}:{JSON.stringify(location.state)}
    </div>
  )
}

function trpcPreconditionFailed(message: string): TRPCClientError<never> {
  return TRPCClientError.from({
    error: { message, code: -32012, data: { code: 'PRECONDITION_FAILED', httpStatus: 412 } },
  })
}

async function mountDetailsPage(args: {
  initialPath: string
  routePattern: string
  element: JSX.Element
  verifyPath: string
  handle: (operation: Operation) => Promise<object | null>
}) {
  const dom = browser.acquire()
  MotionGlobalConfig.skipAnimations = true
  Object.defineProperty(dom.window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  notifyManager.setNotifyFunction((callback) => {
    act(callback)
  })
  useGate.setState({ ...INITIAL_GATE, phase: 'open' }, true)

  const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '')
  const rpc = createTestTrpcClient(args.handle)
  const client = new QueryClient({ logger: { log: console.log, warn: console.warn, error: () => undefined } })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)

  onTestFinished(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    client.clear()
    notifyManager.setNotifyFunction((callback) => {
      callback()
    })
    useGate.setState(INITIAL_GATE, true)
    MotionGlobalConfig.skipAnimations = false
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    dom.window.close()
  })

  await act(async () => {
    root.render(
      <TestTrpcProvider client={client} rpc={rpc}>
        <ChakraProvider>
          <MemoryRouter initialEntries={[args.initialPath]}>
            <Routes>
              <Route path={args.routePattern} element={args.element} />
              <Route path={args.verifyPath} element={<ReconnectTargetProbe />} />
              <Route path="/accounts" element={<div data-testid="accounts-list">Accounts</div>} />
            </Routes>
          </MemoryRouter>
        </ChakraProvider>
      </TestTrpcProvider>,
    )
  })

  const clickButton = async (label: string): Promise<void> => {
    const button = [...container.querySelectorAll('button')].find((node) => node.textContent.trim() === label)
    assert(button !== undefined, `Expected button "${label}"`)
    await act(async () => {
      button.click()
    })
  }

  const dialog = (): Element | null => document.body.querySelector('[role="dialog"]')

  const clickDialogButton = async (label: string): Promise<void> => {
    const activeDialog = dialog()
    assert(activeDialog !== null, 'Expected confirmation dialog to be open')
    const button = [...activeDialog.querySelectorAll('button')].find((node) => node.textContent.trim() === label)
    assert(button !== undefined, `Expected dialog button "${label}"`)
    await act(async () => {
      button.click()
    })
  }

  return {
    container,
    toastErrorSpy,
    clickButton,
    dialog,
    clickDialogButton,
    text: () => container.textContent,
  }
}

it('Coinbase: live Refresh Balance revocation transitions to Expired + Reconnect without locking the PIN gate', async () => {
  let connectionStatus: 'connected' | 'needs_reconnect' = 'connected'

  const view = await mountDetailsPage({
    initialPath: '/accounts/coinbase/cb-1',
    routePattern: '/accounts/coinbase/:accountId',
    element: <CoinbaseAccountDetailsPage />,
    verifyPath: '/accounts/verify/coinbase',
    handle: async (op) => {
      if (op.path === 'portalProve.exchanges.coinbase.list') {
        return [
          {
            id: 'cb-1',
            exchange: 'coinbase',
            displayName: 'Personal BTC Wallet',
            currency: 'BTC',
            balance: connectionStatus === 'connected' ? '50000000' : null,
            balanceAsOf: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            connectionStatus,
          },
        ]
      }
      if (op.path === 'portalProve.exchanges.refreshBalance') {
        connectionStatus = 'needs_reconnect'
        throw trpcPreconditionFailed('Your Coinbase API key was rejected. Reconnect your account.')
      }
      return null
    },
  })

  await vi.waitFor(() => {
    expect(view.text()).toContain('Personal BTC Wallet')
    expect(view.text()).toContain('Refresh Balance')
  })
  expect(view.text()).toContain('Connected')

  await view.clickButton('Refresh Balance')

  await vi.waitFor(() => {
    expect(view.text()).toContain('Expired')
    expect(view.text()).toContain('Reconnect Account')
  })
  expect(view.text()).not.toContain('Refresh Balance')
  expect(view.toastErrorSpy).toHaveBeenCalledWith('Your Coinbase API key was rejected. Reconnect your account.')
  expect(useGate.getState()).toMatchObject({ epoch: 0, phase: 'open' })

  await view.clickButton('Reconnect Account')
  await vi.waitFor(() => {
    expect(view.container.querySelector('[data-testid="reconnect-target"]')?.textContent).toBe(
      '/accounts/verify/coinbase:{"returnTo":"/accounts/coinbase/cb-1","replaceAccountId":"cb-1"}',
    )
  })
})

it('Strike: live Refresh Balance revocation transitions to Expired + Reconnect while preserving the Strike activity import', async () => {
  let connectionStatus: 'connected' | 'needs_reconnect' = 'connected'

  const view = await mountDetailsPage({
    initialPath: '/accounts/strike/st-1',
    routePattern: '/accounts/strike/:accountId',
    element: <StrikeAccountDetailsPage />,
    verifyPath: '/accounts/verify/strike',
    handle: async (op) => {
      if (op.path === 'portalProve.exchanges.strike.list') {
        return [
          {
            id: 'st-1',
            exchange: 'strike',
            displayName: 'My Strike',
            currency: 'BTC',
            balance: connectionStatus === 'connected' ? '25000000' : null,
            balanceAsOf: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            connectionStatus,
          },
        ]
      }
      if (op.path === 'portalProve.exchanges.strike.listStatementMonths') {
        return [{ statementMonth: '2026-01', transactions: 1, netSats: '0' }]
      }
      if (op.path === 'portalProve.exchanges.refreshBalance') {
        connectionStatus = 'needs_reconnect'
        throw trpcPreconditionFailed('Your Strike API key was rejected. Reconnect your account.')
      }
      return null
    },
  })

  await vi.waitFor(() => {
    expect(view.text()).toContain('My Strike')
    expect(view.text()).toContain('Refresh Balance')
    expect(view.text()).toContain('Import Strike Activity')
  })

  await view.clickButton('Refresh Balance')

  await vi.waitFor(() => {
    expect(view.text()).toContain('Expired')
    expect(view.text()).toContain('Reconnect Account')
  })
  expect(view.text()).not.toContain('Refresh Balance')
  expect(view.text()).toContain('Import Strike Activity')
  expect(view.toastErrorSpy).toHaveBeenCalledWith('Your Strike API key was rejected. Reconnect your account.')
  expect(useGate.getState()).toMatchObject({ epoch: 0, phase: 'open' })

  await view.clickButton('Reconnect Account')
  await vi.waitFor(() => {
    expect(view.container.querySelector('[data-testid="reconnect-target"]')?.textContent).toBe(
      '/accounts/verify/strike:{"returnTo":"/accounts/strike/st-1","replaceAccountId":"st-1","displayName":"My Strike"}',
    )
  })
})

function trpcInternalServerError(message: string): TRPCClientError<never> {
  return TRPCClientError.from({
    error: { message, code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } },
  })
}

it('Coinbase: transient Refresh Balance error shows safe copy, preserves balance and Connected state, and keeps PIN gate open', async () => {
  const safeMessage = "Couldn't refresh your Coinbase balance right now. Please try again."

  const view = await mountDetailsPage({
    initialPath: '/accounts/coinbase/cb-1',
    routePattern: '/accounts/coinbase/:accountId',
    element: <CoinbaseAccountDetailsPage />,
    verifyPath: '/accounts/verify/coinbase',
    handle: async (op) => {
      if (op.path === 'portalProve.exchanges.coinbase.list') {
        return [
          {
            id: 'cb-1',
            exchange: 'coinbase',
            displayName: 'Personal BTC Wallet',
            currency: 'BTC',
            balance: '50000000',
            balanceAsOf: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            connectionStatus: 'connected',
          },
        ]
      }
      if (op.path === 'portalProve.exchanges.refreshBalance') {
        throw trpcInternalServerError(safeMessage)
      }
      return null
    },
  })

  await vi.waitFor(() => {
    expect(view.text()).toContain('Personal BTC Wallet')
    expect(view.text()).toContain('Refresh Balance')
  })
  expect(view.text()).toContain('Connected')
  expect(view.text()).toContain('0.5')

  await view.clickButton('Refresh Balance')

  await vi.waitFor(() => {
    expect(view.toastErrorSpy).toHaveBeenCalledWith(safeMessage)
  })
  expect(view.text()).toContain('Connected')
  expect(view.text()).toContain('Refresh Balance')
  expect(view.text()).toContain('0.5')
  expect(view.text()).not.toContain('Expired')
  expect(view.container.querySelector('[data-testid="reconnect-target"]')).toBeNull()
  expect(useGate.getState()).toMatchObject({ epoch: 0, phase: 'open' })
})

it('Strike: transient Refresh Balance error shows safe copy, preserves balance and Connected state, and keeps PIN gate open', async () => {
  const safeMessage = "Couldn't refresh your Strike balance right now. Please try again."

  const view = await mountDetailsPage({
    initialPath: '/accounts/strike/st-1',
    routePattern: '/accounts/strike/:accountId',
    element: <StrikeAccountDetailsPage />,
    verifyPath: '/accounts/verify/strike',
    handle: async (op) => {
      if (op.path === 'portalProve.exchanges.strike.list') {
        return [
          {
            id: 'st-1',
            exchange: 'strike',
            displayName: 'My Strike',
            currency: 'BTC',
            balance: '25000000',
            balanceAsOf: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            connectionStatus: 'connected',
          },
        ]
      }
      if (op.path === 'portalProve.exchanges.strike.listStatementMonths') {
        return [{ statementMonth: '2026-01', transactions: 1, netSats: '0' }]
      }
      if (op.path === 'portalProve.exchanges.refreshBalance') {
        throw trpcInternalServerError(safeMessage)
      }
      return null
    },
  })

  await vi.waitFor(() => {
    expect(view.text()).toContain('My Strike')
    expect(view.text()).toContain('Refresh Balance')
  })
  expect(view.text()).toContain('Connected')
  expect(view.text()).toContain('0.25')

  await view.clickButton('Refresh Balance')

  await vi.waitFor(() => {
    expect(view.toastErrorSpy).toHaveBeenCalledWith(safeMessage)
  })
  expect(view.text()).toContain('Connected')
  expect(view.text()).toContain('Refresh Balance')
  expect(view.text()).toContain('0.25')
  expect(view.text()).not.toContain('Expired')
  expect(view.container.querySelector('[data-testid="reconnect-target"]')).toBeNull()
  expect(useGate.getState()).toMatchObject({ epoch: 0, phase: 'open' })
})

it('Coinbase: Remove Account confirms first — Cancel keeps the account, Remove deletes it', async () => {
  const deleteCalls: unknown[] = []

  const view = await mountDetailsPage({
    initialPath: '/accounts/coinbase/cb-1',
    routePattern: '/accounts/coinbase/:accountId',
    element: <CoinbaseAccountDetailsPage />,
    verifyPath: '/accounts/verify/coinbase',
    handle: async (op) => {
      if (op.path === 'portalProve.exchanges.coinbase.list') {
        return [
          {
            id: 'cb-1',
            exchange: 'coinbase',
            displayName: 'Personal BTC Wallet',
            currency: 'BTC',
            balance: '50000000',
            balanceAsOf: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            connectionStatus: 'connected',
          },
        ]
      }
      if (op.path === 'portalProve.exchanges.delete') {
        deleteCalls.push(op.input)
        return null
      }
      return null
    },
  })

  await vi.waitFor(() => {
    expect(view.text()).toContain('Personal BTC Wallet')
  })

  await view.clickButton('Remove Account')
  expect(deleteCalls).toEqual([])
  expect(view.dialog()?.textContent).toContain('Remove Personal BTC Wallet?')
  expect(view.dialog()?.textContent).toContain('Coinbase account')

  await view.clickDialogButton('Cancel')
  await vi.waitFor(() => {
    expect(view.dialog()).toBeNull()
  })
  expect(deleteCalls).toEqual([])
  expect(view.text()).toContain('Personal BTC Wallet')

  await view.clickButton('Remove Account')
  await view.clickDialogButton('Remove')

  await vi.waitFor(() => {
    expect(view.container.querySelector('[data-testid="accounts-list"]')).not.toBeNull()
  })
  expect(deleteCalls).toEqual([{ accountId: 'cb-1' }])
})

it('Strike: Remove Account warns about imported statements — Cancel keeps it, Remove deletes it', async () => {
  const deleteCalls: unknown[] = []

  const view = await mountDetailsPage({
    initialPath: '/accounts/strike/st-1',
    routePattern: '/accounts/strike/:accountId',
    element: <StrikeAccountDetailsPage />,
    verifyPath: '/accounts/verify/strike',
    handle: async (op) => {
      if (op.path === 'portalProve.exchanges.strike.list') {
        return [
          {
            id: 'st-1',
            exchange: 'strike',
            displayName: 'My Strike',
            currency: 'BTC',
            balance: '25000000',
            balanceAsOf: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            connectionStatus: 'connected',
          },
        ]
      }
      if (op.path === 'portalProve.exchanges.strike.listStatementMonths') {
        return [{ statementMonth: '2026-01', transactions: 1, netSats: '0' }]
      }
      if (op.path === 'portalProve.exchanges.delete') {
        deleteCalls.push(op.input)
        return null
      }
      return null
    },
  })

  await vi.waitFor(() => {
    expect(view.text()).toContain('My Strike')
  })

  await view.clickButton('Remove Account')
  expect(deleteCalls).toEqual([])
  expect(view.dialog()?.textContent).toContain('Remove My Strike?')
  expect(view.dialog()?.textContent).toContain('imported statements')

  await view.clickDialogButton('Cancel')
  await vi.waitFor(() => {
    expect(view.dialog()).toBeNull()
  })
  expect(deleteCalls).toEqual([])
  expect(view.text()).toContain('My Strike')

  await view.clickButton('Remove Account')
  await view.clickDialogButton('Remove')

  await vi.waitFor(() => {
    expect(view.container.querySelector('[data-testid="accounts-list"]')).not.toBeNull()
  })
  expect(deleteCalls).toEqual([{ accountId: 'st-1' }])
})

it('Strike: imports a large activity export in batches small enough for Sentinel', async () => {
  const batches: number[] = []
  const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => '')

  const view = await mountDetailsPage({
    initialPath: '/accounts/strike/st-1',
    routePattern: '/accounts/strike/:accountId',
    element: <StrikeAccountDetailsPage />,
    verifyPath: '/accounts/verify/strike',
    handle: async (op) => {
      if (op.path === 'portalProve.exchanges.strike.list') {
        return [
          {
            id: 'st-1',
            exchange: 'strike',
            displayName: 'My Strike',
            currency: 'BTC',
            balance: '25000000',
            balanceAsOf: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            connectionStatus: 'connected',
          },
        ]
      }
      if (op.path === 'portalProve.exchanges.strike.importStatement') {
        const rows = parseUnknown(z.object({ transactions: z.array(z.unknown()) }), op.input).expect('import batch')
          .transactions.length
        batches.push(rows)
        return { imported: rows, skipped: 0 }
      }
      if (op.path === 'portalProve.exchanges.strike.listStatementMonths') {
        return []
      }
      return null
    },
  })

  await vi.waitFor(() => {
    expect(view.text()).toContain('Import Strike Activity')
  })

  // An activity export of hourly purchases: 2,500 rows, newest first, as Strike writes it.
  const header =
    'Reference,Date & Time (UTC),Transaction Type,Amount USD,Fee USD,Amount BTC,Fee BTC,BTC Price,Destination,Description,Transaction Hash,Note'
  const rows = Array.from({ length: 2500 }, (_, i) => {
    const time = new Date(Date.UTC(2026, 10, 30, 23) - i * 3_600_000)
    const stamp = `${time.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${String(time.getUTCDate()).padStart(2, '0')} ${time.getUTCFullYear()} ${time.toISOString().slice(11, 19)}`
    return `ref-${i},${stamp},Purchase,-5.36,,0.00006900,,77681.16,,,,`
  })
  const file = new File([[header, ...rows].join('\n')], 'activity-export.csv', { type: 'text/csv' })
  const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')
  assert(input !== null, 'Expected the CSV file input')
  Object.defineProperty(input, 'files', { value: [file] })
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })

  await vi.waitFor(() => {
    expect(toastSuccessSpy).toHaveBeenCalledWith('Imported 2500 transactions')
  })
  expect(batches).toEqual([1000, 1000, 500])
})

// Strike's monthly statement: a Stack move is a pair of rows with no description.
const MONTHLY_STATEMENT_WITH_STACK_MOVES = [
  'Reference,Date & Time (UTC),Transaction Type,Amount USD,Fee USD,Amount BTC,Fee BTC,BTC Price,Destination,Description,Transaction Hash,Note',
  'a,Oct 07 2026 18:59:52,Stack transfer,,,-0.11998154,,,,,,',
  'b,Oct 07 2026 18:59:52,Stack transfer,,,0.11998154,,,,,,',
  'c,Oct 08 2026 16:26:32,Purchase,-73.00,,0.00085556,,85324.23,,,,',
].join('\n')

async function mountStrikeWithSavings(savingsIncluded: boolean | null, batches: number[], mainIncluded = true) {
  const view = await mountDetailsPage({
    initialPath: '/accounts/strike/st-1',
    routePattern: '/accounts/strike/:accountId',
    element: <StrikeAccountDetailsPage />,
    verifyPath: '/accounts/verify/strike',
    handle: async (op) => {
      if (op.path === 'portalProve.exchanges.strike.list') {
        return [
          {
            id: 'st-1',
            exchange: 'strike',
            displayName: 'My Strike',
            currency: 'BTC',
            balance: '25000000',
            balanceAsOf: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            connectionStatus: 'connected',
          },
        ]
      }
      if (op.path === 'portalProve.exchanges.strike.balances') {
        const part = { isNew: false, isUnresolved: false }
        return {
          includeNewStacks: true,
          balances: [
            { kind: 'main', name: '', balanceSats: '25000000', included: mainIncluded, ...part },
            ...(savingsIncluded === null
              ? []
              : [{ kind: 'stack', name: 'Savings', balanceSats: '0', included: savingsIncluded, ...part }]),
          ],
        }
      }
      if (op.path === 'portalProve.exchanges.strike.importStatement') {
        const rows = parseUnknown(z.object({ transactions: z.array(z.unknown()) }), op.input).expect('import batch')
          .transactions.length
        batches.push(rows)
        return { imported: rows, skipped: 0 }
      }
      if (op.path === 'portalProve.exchanges.strike.listStatementMonths') {
        return []
      }
      return null
    },
  })
  await vi.waitFor(() => {
    expect(view.text()).toContain('Import Strike Activity')
  })
  const upload = async (): Promise<void> => {
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')
    assert(input !== null, 'Expected the CSV file input')
    Object.defineProperty(input, 'files', {
      value: [new File([MONTHLY_STATEMENT_WITH_STACK_MOVES], 'statement.csv')],
      configurable: true,
    })
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }
  return { view, upload }
}

it('Strike: warns before importing a monthly statement with Stack moves when a Stack is left out', async () => {
  const batches: number[] = []
  const { view, upload } = await mountStrikeWithSavings(false, batches)

  await upload()
  await vi.waitFor(() => {
    expect(view.dialog()?.textContent).toContain('This looks like a monthly statement')
  })
  await view.clickDialogButton('Cancel')
  await vi.waitFor(() => {
    expect(view.dialog()).toBeNull()
  })
  expect(batches).toEqual([])

  await upload()
  await vi.waitFor(() => {
    expect(view.dialog()).not.toBeNull()
  })
  await view.clickDialogButton('Import Anyway')
  await vi.waitFor(() => {
    expect(batches).toEqual([3])
  })
})

it('Strike: warns before importing a monthly statement with Stack moves when the main balance is left out', async () => {
  const { view, upload } = await mountStrikeWithSavings(true, [], false)

  await upload()
  await vi.waitFor(() => {
    expect(view.dialog()?.textContent).toContain('This looks like a monthly statement')
  })
})

it('Strike: keeps Choose Stacks when the main balance is left out and no Stack is left', async () => {
  const { view } = await mountStrikeWithSavings(null, [], false)

  await vi.waitFor(() => {
    expect(view.container.querySelector('[aria-label="Choose Stacks"]')).not.toBeNull()
  })
})

it('Strike: imports a monthly statement without a warning when every Stack counts', async () => {
  const batches: number[] = []
  const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => '')
  const { view, upload } = await mountStrikeWithSavings(true, batches)

  await upload()
  await vi.waitFor(() => {
    expect(toastSuccessSpy).toHaveBeenCalledWith('Imported 3 transactions')
  })
  expect(view.dialog()).toBeNull()
  expect(batches).toEqual([3])
})

it.each([
  {
    stackMoves: true,
    text: 'Your imported history is off from your balance by ₿0.02000000 because of Stack moves. Import the activity export from the Activity screen in your Strike dashboard to fix it.',
  },
  {
    stackMoves: false,
    text: 'Your imported history is off from your balance by ₿0.02000000. Import the activity export from the Activity screen in your Strike dashboard to fill the gaps.',
  },
])(
  'Strike: says when imported history is off from the balance (Stack moves: $stackMoves)',
  async ({ stackMoves, text }) => {
    const view = await mountDetailsPage({
      initialPath: '/accounts/strike/st-1',
      routePattern: '/accounts/strike/:accountId',
      element: <StrikeAccountDetailsPage />,
      verifyPath: '/accounts/verify/strike',
      handle: async (op) => {
        if (op.path === 'portalProve.exchanges.strike.list') {
          return [
            {
              id: 'st-1',
              exchange: 'strike',
              displayName: 'My Strike',
              currency: 'BTC',
              balance: '4000000',
              balanceAsOf: '2026-01-01T00:00:00.000Z',
              createdAt: '2026-01-01T00:00:00.000Z',
              connectionStatus: 'connected',
            },
          ]
        }
        if (op.path === 'portalProve.exchanges.strike.historyGap') {
          return { gapSats: '-2000000', stackMoves }
        }
        if (op.path === 'portalProve.exchanges.strike.listStatementMonths') {
          return []
        }
        return null
      },
    })
    await vi.waitFor(() => {
      expect(view.text()).toContain(text)
    })
  },
)
