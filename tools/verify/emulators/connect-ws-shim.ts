export const TREZOR_SHIM_FILE = '/__bcc_verify/connect-ws-shim.js'
export const TREZOR_WS_ROUTE = '/__bcc_verify/trezor/connect-ws'
export const SUITE_DESKTOP_WS_URL = 'ws://127.0.0.1:21335/connect-ws'

export interface BccVerifyTrezorMarker {
  version: 1
  wsRoute: string
  rewritten: number
  blockedPopups: number
}

export interface ShimWebSocket {
  new (url: string | URL, protocols?: string | string[]): object
}

export type ShimOpenReturn = Window | { closed: boolean } | null

export interface ShimGlobal {
  __bccVerifyTrezor?: BccVerifyTrezorMarker
  WebSocket?: ShimWebSocket
  open?: (url?: string | URL, target?: string, features?: string) => ShimOpenReturn
  location?: { protocol: string; host: string }
}

export function installConnectWsShim(root: ShimGlobal): void {
  if (root.__bccVerifyTrezor !== undefined) {
    return
  }
  const marker: BccVerifyTrezorMarker = {
    version: 1,
    wsRoute: TREZOR_WS_ROUTE,
    rewritten: 0,
    blockedPopups: 0,
  }
  root.__bccVerifyTrezor = marker

  const NativeWebSocket = root.WebSocket
  if (NativeWebSocket !== undefined) {
    const rewriteUrl = (rawUrl: string | URL): string | URL => {
      const asString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl
      if (asString !== SUITE_DESKTOP_WS_URL) {
        return rawUrl
      }
      const loc = root.location
      if (loc === undefined || loc.host === '') {
        return rawUrl
      }
      const wsProto = loc.protocol === 'https:' ? 'wss:' : 'ws:'
      marker.rewritten += 1
      return `${wsProto}//${loc.host}${TREZOR_WS_ROUTE}`
    }

    class VerifyTrezorWebSocket extends NativeWebSocket {
      public constructor(url: string | URL, protocols?: string | string[]) {
        const target = rewriteUrl(url)
        if (protocols === undefined) {
          super(target)
        } else {
          super(target, protocols)
        }
      }
    }
    root.WebSocket = VerifyTrezorWebSocket
  }

  const nativeOpen = root.open
  if (nativeOpen !== undefined) {
    root.open = (url?: string | URL, target?: string, features?: string): ShimOpenReturn => {
      const asString = url === undefined ? '' : url instanceof URL ? url.toString() : url
      if (asString === 'about:blank' || asString === '') {
        marker.blockedPopups += 1
        return null
      }
      return nativeOpen.call(root, url, target, features)
    }
  }
}
