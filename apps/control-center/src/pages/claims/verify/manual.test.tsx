// @vitest-environment node
import { TestChakraProvider } from '@hoseki/packages/testing/chakra-provider'
import { QueryClient, notifyManager } from '@tanstack/react-query'
import { MotionGlobalConfig } from 'framer-motion'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { assert, expect, it, onTestFinished, vi } from 'vitest'
import { TestTrpcProvider, createTestTrpcClient } from '../../../testing/trpc'
import { ClaimsVerifyManualPage } from './manual'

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

async function renderVerifyManual() {
  const dom = browser.acquire()
  MotionGlobalConfig.skipAnimations = true
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  notifyManager.setNotifyFunction((callback) => {
    act(callback)
  })
  const requests: Array<{ path: string; input: unknown }> = []
  const rpc = createTestTrpcClient(async (operation) => {
    requests.push({ path: operation.path, input: operation.input })
    if (operation.path === 'portalProve.manual.create') {
      return {
        id: 'acct_manual_new',
        displayName: 'Paper wallet',
        currency: 'BTC' as const,
        balance: '29000000',
        balanceAsOf: '2026-10-01T16:00:00.000Z',
        createdAt: '2026-10-01T16:00:00.000Z',
      }
    }
    return null
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: console.log, warn: console.warn, error: () => undefined },
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  onTestFinished(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    await client.cancelQueries()
    client.clear()
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
    })
    notifyManager.setNotifyFunction((callback) => {
      callback()
    })
    MotionGlobalConfig.skipAnimations = false
    vi.unstubAllGlobals()
    dom.window.close()
  })
  await act(async () => {
    root.render(
      <TestTrpcProvider client={client} rpc={rpc}>
        <TestChakraProvider>
          <MemoryRouter>
            <ClaimsVerifyManualPage />
          </MemoryRouter>
        </TestChakraProvider>
      </TestTrpcProvider>,
    )
  })

  const fill = async (element: HTMLInputElement, value: string): Promise<void> => {
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')
      assert(descriptor?.set !== undefined, 'Expected the value setter')
      descriptor.set.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const addButton = (): HTMLButtonElement => {
    const found = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === 'Add Holding')
    assert(found !== undefined, 'Expected the Add Holding button')
    return found
  }
  const inputByLabel = (label: string): HTMLInputElement => {
    const foundLabel = Array.from(container.querySelectorAll('label')).find((item) => item.textContent === label)
    assert(foundLabel !== undefined, `Expected the ${label} label`)
    const controlId = foundLabel.getAttribute('for')
    assert(controlId !== null, `Expected htmlFor on ${label} label`)
    const input = Array.from(container.querySelectorAll<HTMLInputElement>('input')).find(
      (item) => item.id === controlId,
    )
    assert(input !== undefined, `Expected the ${label} input`)
    return input
  }
  return {
    container,
    client,
    requests,
    fill,
    addButton,
    nameInput: inputByLabel('Display Name'),
    amountInput: inputByLabel('Balance (BTC)'),
    dateInput: inputByLabel('As of Date'),
  }
}

it('keeps Add Holding disabled while the date is cleared', async () => {
  const page = await renderVerifyManual()

  await page.fill(page.nameInput, 'Paper wallet')
  await page.fill(page.amountInput, '0.5')
  expect(page.addButton().disabled).toBe(false)

  await page.fill(page.dateInput, '')
  expect(page.addButton().disabled).toBe(true)
  await act(async () => {
    page.addButton().click()
  })
  expect(page.requests.map((request) => request.path)).not.toContain('portalProve.manual.create')
})

it('rejects invalid balances, allows zero, and reaches Holdings Added after valid correction', async () => {
  const page = await renderVerifyManual()

  expect(page.amountInput.getAttribute('aria-invalid')).toBeNull()
  expect(page.addButton().disabled).toBe(true)

  await page.fill(page.nameInput, 'Paper wallet')

  for (const invalid of ['-0.5', '1e25', 'abc', '0.123456789', '21000001']) {
    await page.fill(page.amountInput, invalid)
    expect(page.amountInput.getAttribute('aria-invalid')).toBe('true')
    expect(page.addButton().disabled).toBe(true)
    await act(async () => {
      page.addButton().click()
    })
  }
  expect(page.requests.map((request) => request.path)).not.toContain('portalProve.manual.create')
  expect(page.container.textContent).not.toContain('Holdings Added!')

  await page.fill(page.amountInput, '0')
  expect(page.amountInput.getAttribute('aria-invalid')).toBeNull()
  expect(page.addButton().disabled).toBe(false)

  await page.fill(page.amountInput, '0.29')
  expect(page.amountInput.getAttribute('aria-invalid')).toBeNull()
  expect(page.addButton().disabled).toBe(false)
  await act(async () => {
    page.addButton().click()
  })

  await vi.waitFor(
    () => {
      expect(page.container.textContent).toContain('Holdings Added!')
      expect(page.client.isFetching()).toBe(0)
      expect(page.client.isMutating()).toBe(0)
    },
    { timeout: 3000 },
  )
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
  })
  const createRequest = page.requests.find((request) => request.path === 'portalProve.manual.create')
  expect(createRequest?.input).toMatchObject({
    displayName: 'Paper wallet',
    balanceSats: '29000000',
  })
})
