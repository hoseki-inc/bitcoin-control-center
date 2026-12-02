import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { CORE_CALL, POPUP } from '@trezor/connect-common'
import { describe, it } from 'vitest'
import WebSocket from 'ws'
import { z } from 'zod'
import { closeServers, listenLoopback } from './bridge-core'
import {
  TREZOR_SHIM_FILE,
  TREZOR_WS_ROUTE,
  bundleTrezorShim,
  startTrezorBridge,
  trezorBridgeControl,
} from './trezor-bridge'
import type { TrezorAgentApi, TrezorLayout } from './trezor-driver'

const IDLE_LAYOUT: TrezorLayout = {
  layout_type: 'Homescreen',
  main_component: 'Homescreen',
  title: '',
  subtitle: '',
  text_content: '',
  all_components: ['Homescreen'],
  page_count: 1,
}

const CONFIRM_LAYOUT: TrezorLayout = {
  layout_type: 'Delizia',
  main_component: 'PromptScreen',
  title: 'Confirm',
  subtitle: '',
  text_content: '',
  all_components: ['PromptScreen', 'HoldToConfirm'],
  page_count: 1,
}

interface BridgeApiFixture {
  api: TrezorAgentApi
  setScreen: (l: TrezorLayout) => void
  pressed: string[]
}

const WsReplySchema = z.object({ id: z.string(), success: z.boolean() })
type WsReply = z.infer<typeof WsReplySchema>

function makeBridgeApi(): BridgeApiFixture {
  let screen = IDLE_LAYOUT
  const pressed: string[] = []
  const api: TrezorAgentApi = {
    health: async () => ({ ok: true, model: 'T3T1', screen }),
    features: async () => ({
      vendor: 'trezor.io',
      major_version: 2,
      minor_version: 13,
      patch_version: 1,
      device_id: 'BRIDGE-TEST-1',
      label: 'Verify Trezor',
      initialized: true,
      pin_protection: false,
      passphrase_protection: false,
      model: 'T',
      internal_model: 'T3T1',
      fw_vendor: 'SatoshiLabs',
      unlocked: true,
      session_id: 'abcd',
    }),
    load: async () => ({ ok: true }),
    publicKey: async () => ({
      xpub: 'xpub6test',
      root_fingerprint: '12345678',
      descriptor: null,
      node: {
        depth: 3,
        fingerprint: 1,
        child_num: 0,
        chain_code: '00'.repeat(32),
        public_key: `02${'11'.repeat(32)}`,
      },
    }),
    signMessage: async () => ({
      address: 'bc1qbridge',
      signature: Buffer.from('sig').toString('base64'),
      signature_hex: Buffer.from('sig').toString('hex'),
    }),
    screen: async () => screen,
    press: async (btn) => {
      pressed.push(btn)
      screen = IDLE_LAYOUT
      return screen
    },
    screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    cancel: async () => {
      screen = IDLE_LAYOUT
    },
  }
  return {
    api,
    setScreen: (l) => {
      screen = l
    },
    pressed,
  }
}

describe('trezor-bridge', () => {
  it('injects the shim at head-start, serves it, refuses missing-<head> HTML with 502, and enforces same-origin WS', async () => {
    const sentinel = createServer((req, res) => {
      if (req.url === '/no-head') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<body>broken</body>')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head><title>BCC</title></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const { api } = makeBridgeApi()
    const shim = await bundleTrezorShim()
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim,
      api,
      log: () => {},
    })
    try {
      const pageRes = await fetch(`http://127.0.0.1:${bridge.drivePort}/`)
      assert.equal(pageRes.status, 200)
      const html = await pageRes.text()
      assert.ok(html.includes(`<head><script src="${TREZOR_SHIM_FILE}"></script><title>BCC</title>`))

      const shimRes = await fetch(`http://127.0.0.1:${bridge.drivePort}${TREZOR_SHIM_FILE}`)
      assert.equal(shimRes.status, 200)
      assert.ok((await shimRes.text()).includes('__bccVerifyTrezor'))

      const noHead = await fetch(`http://127.0.0.1:${bridge.drivePort}/no-head`)
      assert.equal(noHead.status, 502)

      // Cross-origin WebSocket upgrade must be rejected with 403.
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${bridge.drivePort}${TREZOR_WS_ROUTE}`, {
            headers: { origin: 'https://evil.example' },
          })
          ws.once('open', () => {
            ws.close()
            resolve()
          })
          ws.once('error', reject)
        }),
      )

      // Same-origin WebSocket works and logs the call in control /status.
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.drivePort}${TREZOR_WS_ROUTE}`, {
        headers: { origin: `http://127.0.0.1:${bridge.drivePort}` },
      })
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
          resolve()
        })
        ws.once('error', reject)
      })
      const sendAndRecv = async (msg: { id: string; type: string; payload?: { method: string } }): Promise<WsReply> =>
        new Promise((resolve, reject) => {
          ws.once('message', (data) => {
            const text = Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Array.isArray(data)
                ? Buffer.concat(data).toString('utf8')
                : Buffer.from(data).toString('utf8')
            const parsed = parseUnknown(WsReplySchema, JSON.parse(text))
            if (parsed.isErr()) {
              reject(parsed.unwrapErr())
              return
            }
            resolve(parsed.unwrap())
          })
          ws.send(JSON.stringify(msg))
        })
      const hs = await sendAndRecv({ id: '1', type: POPUP.HANDSHAKE })
      assert.equal(hs.success, true)
      const feat = await sendAndRecv({ id: '2', type: CORE_CALL, payload: { method: 'getFeatures' } })
      assert.equal(feat.success, true)
      ws.close()

      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const status = await control.status()
      assert.equal(status.model, 'safe5')
      assert.equal(status.mode, 'auto')
      assert.equal(status.calls.length, 1)
      const [firstCall] = status.calls
      assert.ok(firstCall !== undefined)
      assert.equal(firstCall.method, 'getFeatures')
      assert.equal(firstCall.success, true)
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('switches auto mode to manual on first manual press and serves screenshot and pick over control API', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const { api, setScreen, pressed } = makeBridgeApi()
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      log: () => {},
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      assert.equal((await control.status()).mode, 'auto')

      const png = await control.screenshot()
      assert.deepEqual(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

      setScreen(CONFIRM_LAYOUT)
      const outcome = await control.press()
      assert.equal(outcome.kind, 'decided')
      assert.deepEqual(pressed, ['yes'])
      assert.equal((await control.status()).mode, 'manual')

      await assert.rejects(control.pick({ accountType: 'normal' }), /409/)
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })
})
