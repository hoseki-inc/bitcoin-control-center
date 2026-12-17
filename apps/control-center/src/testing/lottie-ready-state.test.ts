// @vitest-environment node
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createBrowserDom, installBrowserDom } from '@hoseki/packages/testing/browser-dom'
import { expect, it, onTestFinished, vi } from 'vitest'

const lottieReactPackage = realpathSync(createRequire(import.meta.url).resolve('lottie-react/package.json'))
const lottieReactRequire = createRequire(lottieReactPackage)
const lottieWebEntry = lottieReactRequire.resolve('lottie-web')

function evictLottieWeb(): void {
  Reflect.deleteProperty(lottieReactRequire.cache, lottieWebEntry)
}

function loadFreshLottieWeb(): void {
  evictLottieWeb()
  lottieReactRequire(lottieWebEntry)
}

it('clears the lottie-web ready-state timer cleanly if document disappears before load completes', () => {
  const dom = createBrowserDom()
  installBrowserDom(dom)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  onTestFinished(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    dom.window.close()
    evictLottieWeb()
  })

  expect(dom.window.document.readyState).toBe('interactive')
  loadFreshLottieWeb()
  expect(vi.getTimerCount()).toBeGreaterThan(0)

  vi.unstubAllGlobals()
  dom.window.close()
  expect(vi.getTimerCount()).toBeGreaterThan(0)

  expect(() => {
    vi.advanceTimersToNextTimer()
  }).not.toThrow()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not schedule a ready-state polling interval when document is already complete on import', async () => {
  const dom = createBrowserDom()
  installBrowserDom(dom)
  onTestFinished(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    dom.window.close()
    evictLottieWeb()
  })

  await vi.waitFor(() => {
    expect(dom.window.document.readyState).toBe('complete')
  })

  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  loadFreshLottieWeb()

  expect(vi.getTimerCount()).toBe(0)
})
