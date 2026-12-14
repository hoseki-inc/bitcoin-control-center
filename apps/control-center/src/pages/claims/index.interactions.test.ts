import { Wallets } from '@hoseki/packages/testing'
// @vitest-environment node
import { TestChakraProvider } from '@hoseki/packages/testing/chakra-provider'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import { claimFixture } from '../../testing/claims'
import type { ClaimDto, KeystoreDto } from '../../trpc/server-types'
import type { AccountsDataSource, ExchangeAccountDto } from './accounts-data'
import { ClaimsPage } from './index'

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

/** An empty list query, or one that failed to load, with a refetch the test can watch. */
function listQuery(isError = false) {
  return {
    data: isError ? undefined : [],
    isLoading: false,
    isError,
    refetch: vi.fn(async () => Promise.resolve({ isError: false })),
  }
}

it('asks again for only the account lists that failed', async () => {
  const dom = browser.acquire()
  const lists = {
    claims: listQuery(),
    exchanges: listQuery(true),
    manual: listQuery(),
    etfs: listQuery(),
  }
  const dataSource: AccountsDataSource = {
    useLists: () => ({
      claimsQuery: lists.claims,
      exchangeAccountsQuery: lists.exchanges,
      manualAccountsQuery: lists.manual,
      etfAccountsQuery: lists.etfs,
      archivedClaimsQuery: listQuery(),
      btcPriceQuery: { data: undefined, isLoading: false },
    }),
    useWalletBalances: () => ({ rows: [], isError: false }),
    useRestore: () => ({ restore: () => undefined, restoringId: null }),
    useAutoRefresh: () => undefined,
    useStackSignals: () => new Map(),
  }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  onTestFinished(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    dom.window.close()
  })
  await act(async () => {
    root.render(
      createElement(
        TestChakraProvider,
        null,
        createElement(MemoryRouter, null, createElement(ClaimsPage, { dataSource })),
      ),
    )
  })

  const retry = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Try Again')
  assert.exists(retry, 'Expected a Try Again button')
  await act(async () => {
    retry.click()
  })
  expect(lists.exchanges.refetch).toHaveBeenCalledTimes(1)
  expect(lists.claims.refetch).not.toHaveBeenCalled()
  expect(lists.manual.refetch).not.toHaveBeenCalled()
  expect(lists.etfs.refetch).not.toHaveBeenCalled()
})

it('counts only wallets waiting to be proven as pending, not tracked ones', async () => {
  const dom = browser.acquire()
  const claims = [
    claimFixture('re_clmx_verified', 'Verified wallet'),
    { ...claimFixture('re_clmx_pending', 'Pending wallet'), status: 'pending' as const, isVerified: false },
    { ...claimFixture('re_clmx_tracked', 'Tracked wallet'), status: 'unverified' as const, isVerified: false },
  ]
  const dataSource: AccountsDataSource = {
    useLists: () => ({
      claimsQuery: { ...listQuery(), data: claims },
      exchangeAccountsQuery: listQuery(),
      manualAccountsQuery: listQuery(),
      etfAccountsQuery: listQuery(),
      archivedClaimsQuery: listQuery(),
      btcPriceQuery: { data: undefined, isLoading: false },
    }),
    useWalletBalances: () => ({ rows: [], isError: false }),
    useRestore: () => ({ restore: () => undefined, restoringId: null }),
    useAutoRefresh: () => undefined,
    useStackSignals: () => new Map(),
  }
  vi.stubGlobal('Image', document.defaultView?.Image)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  onTestFinished(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.unstubAllGlobals()
    dom.window.close()
  })
  await act(async () => {
    root.render(
      createElement(
        TestChakraProvider,
        null,
        createElement(MemoryRouter, null, createElement(ClaimsPage, { dataSource })),
      ),
    )
  })

  expect(container.textContent).toContain('1 Verified')
  expect(container.textContent).toContain('1 Pending')
})

it('drops only the Connected count when Strike expires', async () => {
  const dom = browser.acquire()
  vi.stubGlobal('Image', document.defaultView?.Image)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  onTestFinished(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.unstubAllGlobals()
    dom.window.close()
  })

  const claims: ClaimDto[] = [
    claimFixture('re_clmx_verified', 'Savings'),
    { ...claimFixture('re_clmx_pending', 'Pending wallet'), status: 'pending', isVerified: false },
    { ...claimFixture('re_clmx_tracked', 'Tracked wallet'), status: 'unverified', isVerified: false },
  ]
  const strike: ExchangeAccountDto = {
    id: 'exchange-1',
    exchange: 'strike',
    displayName: 'My Strike',
    currency: 'BTC',
    balance: '1250000',
    balanceAsOf: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    connectionStatus: 'connected',
  }
  const renderCounts = async (exchange: ExchangeAccountDto) => {
    const dataSource: AccountsDataSource = {
      useLists: () => ({
        claimsQuery: { ...listQuery(), data: claims },
        exchangeAccountsQuery: { ...listQuery(), data: [exchange] },
        manualAccountsQuery: listQuery(),
        etfAccountsQuery: listQuery(),
        archivedClaimsQuery: listQuery(),
        btcPriceQuery: { data: undefined, isLoading: false },
      }),
      useWalletBalances: () => ({ rows: [], isError: false }),
      useRestore: () => ({ restore: () => undefined, restoringId: null }),
      useAutoRefresh: () => undefined,
      useStackSignals: () => new Map(),
    }
    await act(async () => {
      root.render(
        createElement(
          TestChakraProvider,
          null,
          createElement(MemoryRouter, null, createElement(ClaimsPage, { dataSource })),
        ),
      )
    })
    return container.textContent.match(/\d+ (Verified|Connected|Pending|Unverified)/g)
  }

  await expect(renderCounts(strike)).resolves.toEqual(['1 Verified', '1 Connected', '1 Pending', '1 Unverified'])
  await expect(renderCounts({ ...strike, connectionStatus: 'needs_reconnect' })).resolves.toEqual([
    '1 Verified',
    '1 Pending',
    '1 Unverified',
  ])
  expect(container.querySelector('a[href="/accounts/strike/exchange-1"]')?.textContent).toContain('Expired')
})

it('explains the Unverified badge with Bitkey’s reason only on a Bitkey', async () => {
  const dom = browser.acquire()
  const keystore: KeystoreDto = {
    id: 're_ks_1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    wallet: null,
    derivationPath: null,
    xpub: Wallets.nativeSegwitXpub,
    model: null,
    label: 'Default Keystore',
    isIdentified: false,
  }
  const claims: ClaimDto[] = [
    {
      ...claimFixture('re_clmx_tracked', 'Tracked wallet'),
      status: 'unverified' as const,
      isVerified: false,
      keystores: [keystore],
    },
    {
      ...claimFixture('re_clmx_bitkey', 'Bitkey'),
      status: 'unverified' as const,
      isVerified: false,
      keystores: [{ ...keystore, wallet: 'bitkey', model: 'app' }],
    },
  ]
  const dataSource: AccountsDataSource = {
    useLists: () => ({
      claimsQuery: { ...listQuery(), data: claims },
      exchangeAccountsQuery: listQuery(),
      manualAccountsQuery: listQuery(),
      etfAccountsQuery: listQuery(),
      archivedClaimsQuery: listQuery(),
      btcPriceQuery: { data: undefined, isLoading: false },
    }),
    useWalletBalances: () => ({ rows: [], isError: false }),
    useRestore: () => ({ restore: () => undefined, restoringId: null }),
    useAutoRefresh: () => undefined,
    useStackSignals: () => new Map(),
  }
  vi.stubGlobal('Image', document.defaultView?.Image)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  onTestFinished(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.unstubAllGlobals()
    dom.window.close()
  })
  await act(async () => {
    root.render(
      createElement(
        TestChakraProvider,
        null,
        createElement(MemoryRouter, null, createElement(ClaimsPage, { dataSource })),
      ),
    )
  })

  /** Hovers the named card's Unverified badge and returns the tooltip it opens, if any. */
  async function hoverBadge(name: string): Promise<string | null> {
    const card = [...container.querySelectorAll('a')].find((link) => link.textContent.includes(name))
    // The badge's label is lowercase in the markup; the theme capitalizes it.
    const badge = [...(card?.querySelectorAll('span') ?? [])].find(
      (span) => span.textContent.toLowerCase() === 'unverified',
    )
    assert(badge, `${name} has an Unverified badge`)
    await act(async () => {
      badge.dispatchEvent(new dom.window.MouseEvent('pointerover', { bubbles: true }))
      await new Promise((resolve) => {
        setTimeout(resolve, 400)
      })
    })
    const tooltip = document.querySelector('[role="tooltip"]')?.textContent ?? null
    await act(async () => {
      badge.dispatchEvent(new dom.window.MouseEvent('pointerout', { bubbles: true }))
      await new Promise((resolve) => {
        setTimeout(resolve, 400)
      })
    })
    return tooltip
  }

  await expect(hoverBadge('Tracked wallet')).resolves.toBeNull()
  await expect(hoverBadge('Bitkey')).resolves.toContain('Bitkey doesn’t support proving ownership')
})
