import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { describe, it } from 'vitest'
import { bundleBrowserShim } from './bridge-core'
import {
  type BccVerifyTrezorMarker,
  SUITE_DESKTOP_WS_URL,
  type ShimGlobal,
  TREZOR_WS_ROUTE,
  installConnectWsShim,
} from './connect-ws-shim'

describe('connect-ws-shim', () => {
  it('rewrites only ws://127.0.0.1:21335/connect-ws to same-origin bridge route and leaves other URLs alone', () => {
    const seenUrls: string[] = []
    class FakeWebSocket {
      public readonly url: string
      public constructor(url: string | URL) {
        this.url = String(url)
        seenUrls.push(this.url)
      }
    }
    const opened: string[] = []
    const root: ShimGlobal = {
      WebSocket: FakeWebSocket,
      open: (url) => {
        opened.push(String(url))
        return { closed: false }
      },
      location: { protocol: 'http:', host: '127.0.0.1:45123' },
    }

    installConnectWsShim(root)
    const marker = root.__bccVerifyTrezor
    assert.ok(marker !== undefined)
    assert.equal(marker.wsRoute, TREZOR_WS_ROUTE)
    assert.equal(marker.rewritten, 0)

    const WS = root.WebSocket
    assert.ok(WS !== undefined)
    new WS(SUITE_DESKTOP_WS_URL)
    new WS('ws://127.0.0.1:9999/other')
    assert.deepEqual(seenUrls, [`ws://127.0.0.1:45123${TREZOR_WS_ROUTE}`, 'ws://127.0.0.1:9999/other'])
    assert.equal(marker.rewritten, 1)

    const openFn = root.open
    assert.ok(openFn !== undefined)
    assert.equal(openFn('about:blank'), null)
    assert.equal(marker.blockedPopups, 1)
    assert.deepEqual(openFn('https://example.com'), { closed: false })
    assert.deepEqual(opened, ['https://example.com'])
  })

  it('executes the bundled IIFE shim and sets window.__bccVerifyTrezor', async () => {
    const bundled = await bundleBrowserShim(
      "import { installConnectWsShim } from './connect-ws-shim'\ninstallConnectWsShim(globalThis)\n",
      'connect-ws-shim-entry.ts',
    )
    const sandbox: ShimGlobal & { globalThis?: object; window?: object } = {
      location: { protocol: 'http:', host: '127.0.0.1:50000' },
      WebSocket: class {
        public readonly url: string
        public constructor(url: string | URL) {
          this.url = String(url)
        }
      },
      open: () => ({ closed: false }),
    }
    sandbox.globalThis = sandbox
    sandbox.window = sandbox
    runInNewContext(bundled, sandbox)
    const marker: BccVerifyTrezorMarker | undefined = sandbox.__bccVerifyTrezor
    assert.ok(marker !== undefined)
    assert.equal(marker.wsRoute, TREZOR_WS_ROUTE)
  })
})
