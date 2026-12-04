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
  TREZOR_SUITE_WS_PATH,
  TREZOR_WS_ROUTE,
  bundleTrezorShim,
  probeTrezorProxyNonce,
  startTrezorBridge,
  trezorBridgeControl,
} from './trezor-bridge'
import type { TrezorAgentApi, TrezorLayout } from './trezor-driver'

const IDLE_LAYOUT: TrezorLayout = {
  layout_type: 'Delizia',
  main_component: 'Homescreen',
  title: '',
  subtitle: '',
  text_content: '',
  all_components: ['Homescreen'],
  page_count: 1,
}

const REVIEW_LAYOUT: TrezorLayout = {
  layout_type: 'Delizia',
  main_component: 'Frame',
  title: 'Review',
  subtitle: '',
  text_content: '',
  all_components: ['Frame', 'SwipeContent'],
  page_count: 2,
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

function makeBridgeApi(overrides: Partial<TrezorAgentApi> = {}): BridgeApiFixture {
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
      model: 'Safe 5',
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
    ...overrides,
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
  it('injects the shim at real head-start, ignores commented head, and refuses missing-<head> or undecodable HTML with 502', async () => {
    const seenAcceptEncoding: string[] = []
    const sentinel = createServer((req, res) => {
      seenAcceptEncoding.push(req.headers['accept-encoding'] ?? '')
      if (req.url === '/no-head') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<body>broken</body>')
        return
      }
      if (req.url === '/comment-head') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<!-- <head> --><!doctype html><html><head><title>App</title></head><body>ok</body></html>')
        return
      }
      if (req.url === '/zstd') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'zstd' })
        res.end('raw-zstd-bytes')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><html><head><script src="/app.js"></script></head><body>ok</body></html>')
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
      assert.ok(html.includes(`<head><script src="${TREZOR_SHIM_FILE}"></script><script src="/app.js">`))
      assert.equal(seenAcceptEncoding[0], 'identity')

      const commentRes = await fetch(`http://127.0.0.1:${bridge.drivePort}/comment-head`)
      assert.equal(commentRes.status, 200)
      const commentHtml = await commentRes.text()
      assert.ok(commentHtml.includes(`<html><head><script src="${TREZOR_SHIM_FILE}"></script><title>App</title>`))

      const noHead = await fetch(`http://127.0.0.1:${bridge.drivePort}/no-head`)
      assert.equal(noHead.status, 502)

      const zstdRes = await fetch(`http://127.0.0.1:${bridge.drivePort}/zstd`)
      assert.equal(zstdRes.status, 502)

      const shimRes = await fetch(`http://127.0.0.1:${bridge.drivePort}${TREZOR_SHIM_FILE}`)
      assert.equal(shimRes.status, 200)
      assert.ok((await shimRes.text()).includes('__bccVerifyTrezor'))
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('rejects cross-origin WebSocket upgrades with 403 and accepts same-origin upgrades', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const { api } = makeBridgeApi()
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
      let rejectedStatus: number | undefined
      await new Promise<void>((resolve) => {
        const evilWs = new WebSocket(`ws://127.0.0.1:${bridge.drivePort}${TREZOR_WS_ROUTE}`, {
          headers: { origin: 'http://evil.example' },
        })
        evilWs.once('unexpected-response', (_req, res) => {
          rejectedStatus = res.statusCode
          resolve()
        })
        evilWs.once('error', () => {
          resolve()
        })
      })
      assert.equal(rejectedStatus, 403)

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

  it('switches auto mode to manual on first manual press and serves screenshot and pick 409', async () => {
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

  it('stops auto-approve after a stuck prompt without restarting on the same call', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let pressCount = 0
    let releaseCall: () => void = () => {}
    const { api } = makeBridgeApi({
      screen: async () => CONFIRM_LAYOUT,
      press: async () => {
        pressCount += 1
        return CONFIRM_LAYOUT
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1qstuck', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 25,
      driveOptions: { stepTimeoutMs: 60, pollMs: 15, waitPromptMs: 100 },
      log: () => {},
    })
    try {
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'stuck-1',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'stuck' },
        }),
        's1',
      )
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 260)
      })
      assert.equal(pressCount, 1)
      releaseCall()
      await callP
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('aborts an in-flight multi-step auto-approval when manual /reject takes over', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let current = REVIEW_LAYOUT
    const buttons: string[] = []
    let releaseFirstPress: () => void = () => {}
    let markFirstPress: () => void = () => {}
    const firstPressHit = new Promise<void>((resolve) => {
      markFirstPress = resolve
    })
    let releaseCall: () => void = () => {}
    const { api } = makeBridgeApi({
      screen: async () => current,
      press: async (btn) => {
        buttons.push(btn)
        if (btn === 'next') {
          markFirstPress()
          await new Promise<void>((resolve) => {
            releaseFirstPress = resolve
          })
          current = CONFIRM_LAYOUT
          return current
        }
        if (btn === 'no') {
          current = IDLE_LAYOUT
          return current
        }
        current = IDLE_LAYOUT
        return current
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 20,
      driveOptions: { stepTimeoutMs: 500, pollMs: 15, waitPromptMs: 200 },
      log: () => {},
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'takeover-1',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'takeover' },
        }),
        's1',
      )
      await firstPressHit
      const rejectP = control.reject()
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40)
      })
      releaseFirstPress()
      const rejectOutcome = await rejectP
      assert.equal(rejectOutcome.kind, 'decided')
      assert.equal(rejectOutcome.action, 'reject')
      assert.deepEqual(buttons, ['next', 'no'])
      assert.equal((await control.status()).mode, 'manual')
      releaseCall()
      await callP
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('preserves auto mode on idle press and idle reject and returns promptly with no active prompt', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const { api } = makeBridgeApi()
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
      const startedAt = Date.now()
      const idlePress = await control.press()
      assert.equal(idlePress.kind, 'stopped')
      assert.match(idlePress.detail, /no active prompt/i)
      assert.equal((await control.status()).mode, 'auto')

      const idleExplicitPress = await control.press('yes')
      assert.equal(idleExplicitPress.kind, 'stopped')
      assert.match(idleExplicitPress.detail, /no active prompt/i)
      assert.equal((await control.status()).mode, 'auto')

      const idleReject = await control.reject()
      assert.equal(idleReject.kind, 'stopped')
      assert.match(idleReject.detail, /no active prompt/i)
      assert.equal((await control.status()).mode, 'auto')
      assert.ok(Date.now() - startedAt < 2_000, 'idle press/reject must return promptly without waiting 5s')

      const taken = await control.takeover()
      assert.equal(taken.mode, 'manual')
      assert.equal((await control.status()).mode, 'manual')
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('catches a thrown press inside the auto-approve watcher without crashing or retrying on the same call', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let pressAttempts = 0
    let releaseCall: () => void = () => {}
    const logs: string[] = []
    const { api } = makeBridgeApi({
      screen: async () => CONFIRM_LAYOUT,
      press: async () => {
        pressAttempts += 1
        throw new Error('simulated press transport failure')
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 20,
      log: (line) => {
        logs.push(line)
      },
    })
    try {
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'throw-1',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'throw' },
        }),
        's1',
      )
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 160)
      })
      assert.equal(pressAttempts, 1)
      assert.equal(
        logs.some((line) => line.includes('simulated press transport failure')),
        true,
      )
      releaseCall()
      await callP
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('latches manual mode on the first manual reject input even when the drive ends stopped', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let current = IDLE_LAYOUT
    const buttons: string[] = []
    let releaseCall: () => void = () => {}
    let markFirstPoll: () => void = () => {}
    const firstPollHit = new Promise<void>((resolve) => {
      markFirstPoll = resolve
    })
    let releaseFirstPoll: () => void = () => {}
    let firstPoll = true
    const { api } = makeBridgeApi({
      screen: async () => {
        if (firstPoll) {
          firstPoll = false
          markFirstPoll()
          await new Promise<void>((resolve) => {
            releaseFirstPoll = resolve
          })
          return IDLE_LAYOUT
        }
        return current
      },
      press: async (btn) => {
        buttons.push(btn)
        return CONFIRM_LAYOUT
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 30,
      driveOptions: { stepTimeoutMs: 60, pollMs: 15, waitPromptMs: 100 },
      log: () => {},
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'b1-reject',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'reject-stopped' },
        }),
        's1',
      )
      await firstPollHit
      current = CONFIRM_LAYOUT
      const outcomeP = control.reject()
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
      releaseFirstPoll()
      const outcome = await outcomeP
      assert.equal(outcome.kind, 'stopped')
      assert.equal((await control.status()).mode, 'manual')
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 120)
      })
      assert.deepEqual(buttons, ['no'])
      releaseCall()
      await callP
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('latches manual mode on the first manual press input even when api.press throws', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let current = IDLE_LAYOUT
    const buttons: string[] = []
    let releaseCall: () => void = () => {}
    let markFirstPoll: () => void = () => {}
    const firstPollHit = new Promise<void>((resolve) => {
      markFirstPoll = resolve
    })
    let releaseFirstPoll: () => void = () => {}
    let firstPoll = true
    const { api } = makeBridgeApi({
      screen: async () => {
        if (firstPoll) {
          firstPoll = false
          markFirstPoll()
          await new Promise<void>((resolve) => {
            releaseFirstPoll = resolve
          })
          return IDLE_LAYOUT
        }
        return current
      },
      press: async (btn) => {
        buttons.push(btn)
        throw new Error('simulated manual press failure')
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 30,
      driveOptions: { stepTimeoutMs: 60, pollMs: 15, waitPromptMs: 100 },
      log: () => {},
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'b1-throw',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'press-throw' },
        }),
        's1',
      )
      await firstPollHit
      current = CONFIRM_LAYOUT
      const pressP = control.press()
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
      releaseFirstPoll()
      await assert.rejects(async () => pressP, /simulated manual press failure/)
      assert.equal((await control.status()).mode, 'manual')
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 120)
      })
      assert.deepEqual(buttons, ['yes'])
      releaseCall()
      await callP
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('aborts an older auto-approve drive when its call ends and a successor call starts mid-drive while staying auto', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let current = REVIEW_LAYOUT
    const events: string[] = []
    const logs: string[] = []
    let releaseFirstPress: () => void = () => {}
    let markFirstPress: () => void = () => {}
    const firstPressHit = new Promise<void>((resolve) => {
      markFirstPress = resolve
    })
    let markSecondPress: () => void = () => {}
    const secondPressHit = new Promise<void>((resolve) => {
      markSecondPress = resolve
    })
    let callCount = 0
    let releaseCall1: () => void = () => {}
    let releaseCall2: () => void = () => {}
    const { api } = makeBridgeApi({
      screen: async () => {
        events.push('screen')
        return current
      },
      press: async (btn) => {
        events.push(`press:${btn}`)
        if (btn === 'next') {
          markFirstPress()
          await new Promise<void>((resolve) => {
            releaseFirstPress = resolve
          })
          current = CONFIRM_LAYOUT
          return current
        }
        current = IDLE_LAYOUT
        markSecondPress()
        return current
      },
      signMessage: async () => {
        callCount += 1
        if (callCount === 1) {
          await new Promise<void>((resolve) => {
            releaseCall1 = resolve
          })
        } else {
          await new Promise<void>((resolve) => {
            releaseCall2 = resolve
          })
        }
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 20,
      driveOptions: { stepTimeoutMs: 500, pollMs: 15, waitPromptMs: 200 },
      log: (line) => {
        logs.push(line)
        if (line.includes('auto-approve cancelled')) {
          events.push('cancelled')
        }
      },
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const call1 = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'seq-1',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'first' },
        }),
        's1',
      )
      await firstPressHit
      releaseCall1()
      await call1
      const call2 = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'seq-2',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'second' },
        }),
        's1',
      )
      events.push('call2-started')
      releaseFirstPress()
      await secondPressHit
      assert.equal((await control.status()).mode, 'auto')
      assert.equal(
        logs.some((line) => line.includes('auto-approve cancelled')),
        true,
      )
      const cancelledIdx = events.indexOf('cancelled')
      const secondPressIdx = events.indexOf('press:yes')
      assert.ok(cancelledIdx !== -1 && secondPressIdx > cancelledIdx)
      assert.ok(events.slice(cancelledIdx + 1, secondPressIdx).includes('screen'))
      releaseCall2()
      await call2
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('aborts a mid-drive auto-approve when takeover is posted and stays manual', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let current = REVIEW_LAYOUT
    const buttons: string[] = []
    const logs: string[] = []
    let releaseFirstPress: () => void = () => {}
    let markFirstPress: () => void = () => {}
    const firstPressHit = new Promise<void>((resolve) => {
      markFirstPress = resolve
    })
    let releaseCall: () => void = () => {}
    const { api } = makeBridgeApi({
      screen: async () => current,
      press: async (btn) => {
        buttons.push(btn)
        if (buttons.length === 1) {
          markFirstPress()
          await new Promise<void>((resolve) => {
            releaseFirstPress = resolve
          })
          current = CONFIRM_LAYOUT
          return current
        }
        current = IDLE_LAYOUT
        return current
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 20,
      driveOptions: { stepTimeoutMs: 500, pollMs: 15, waitPromptMs: 200 },
      log: (line) => {
        logs.push(line)
      },
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'mid-takeover',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'takeover' },
        }),
        's1',
      )
      await firstPressHit
      const taken = await control.takeover()
      assert.equal(taken.mode, 'manual')
      releaseFirstPress()
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 120)
      })
      assert.deepEqual(buttons, ['next'])
      assert.equal((await control.status()).mode, 'manual')
      assert.equal(
        logs.some((line) => line.includes('auto-approve cancelled')),
        true,
      )
      releaseCall()
      await callP
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('latches manual mode on explicit press --button during an active prompt and stays manual', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let current = IDLE_LAYOUT
    const buttons: string[] = []
    let releaseCall: () => void = () => {}
    let markFirstPoll: () => void = () => {}
    const firstPollHit = new Promise<void>((resolve) => {
      markFirstPoll = resolve
    })
    let releaseFirstPoll: () => void = () => {}
    let firstPoll = true
    const { api } = makeBridgeApi({
      screen: async () => {
        if (firstPoll) {
          firstPoll = false
          markFirstPoll()
          await new Promise<void>((resolve) => {
            releaseFirstPoll = resolve
          })
          return IDLE_LAYOUT
        }
        return current
      },
      press: async (btn) => {
        buttons.push(btn)
        return CONFIRM_LAYOUT
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 30,
      log: () => {},
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'explicit-btn-latch',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'btn-latch' },
        }),
        's1',
      )
      await firstPollHit
      current = CONFIRM_LAYOUT
      const pressP = control.press('yes')
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
      releaseFirstPoll()
      const outcome = await pressP
      assert.equal(outcome.kind, 'stepped')
      assert.equal((await control.status()).mode, 'manual')
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 120)
      })
      assert.deepEqual(buttons, ['yes'])
      releaseCall()
      await callP
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('keeps auto mode after a plain auto-approve completes without manual input', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let current = CONFIRM_LAYOUT
    let releaseCall: () => void = () => {}
    const { api } = makeBridgeApi({
      screen: async () => current,
      press: async () => {
        current = IDLE_LAYOUT
        releaseCall()
        return current
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 20,
      log: () => {},
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const reply = await bridge.suite.handleMessage(
        JSON.stringify({
          id: 'plain-auto',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'plain' },
        }),
        's1',
      )
      assert.equal(reply?.success, true)
      assert.equal((await control.status()).mode, 'auto')
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('keeps auto-approve stopped for the call on an unexpected successor even while a manual press is queued', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const UNKNOWN_LAYOUT: TrezorLayout = {
      layout_type: 'Delizia',
      main_component: 'UnknownCustomScreen',
      title: '',
      subtitle: '',
      text_content: '',
      all_components: ['UnknownCustomScreen'],
      page_count: 1,
    }
    let current = REVIEW_LAYOUT
    const buttons: string[] = []
    let releaseFirstPress: () => void = () => {}
    let markFirstPress: () => void = () => {}
    const firstPressHit = new Promise<void>((resolve) => {
      markFirstPress = resolve
    })
    let releaseCall: () => void = () => {}
    const { api } = makeBridgeApi({
      screen: async () => current,
      press: async (btn) => {
        buttons.push(btn)
        if (btn === 'next') {
          markFirstPress()
          await new Promise<void>((resolve) => {
            releaseFirstPress = resolve
          })
          current = UNKNOWN_LAYOUT
          return current
        }
        current = IDLE_LAYOUT
        return current
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 20,
      driveOptions: { stepTimeoutMs: 200, pollMs: 15, waitPromptMs: 100 },
      log: () => {},
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'unexpected-successor',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'fail-closed' },
        }),
        's1',
      )
      await firstPressHit
      const manualP = control.press()
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      })
      releaseFirstPress()
      const manualOutcome = await manualP
      assert.equal(manualOutcome.kind, 'stopped')
      assert.equal((await control.status()).mode, 'auto')
      current = CONFIRM_LAYOUT
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 120)
      })
      assert.deepEqual(buttons, ['next'])
      releaseCall()
      await callP
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('resumes auto-approve after an intentional yield to a queued manual press that lands zero inputs', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const UNKNOWN_LAYOUT: TrezorLayout = {
      layout_type: 'Delizia',
      main_component: 'UnknownCustomScreen',
      title: '',
      subtitle: '',
      text_content: '',
      all_components: ['UnknownCustomScreen'],
      page_count: 1,
    }
    let current = REVIEW_LAYOUT
    const buttons: string[] = []
    let releaseFirstPress: () => void = () => {}
    let markFirstPress: () => void = () => {}
    const firstPressHit = new Promise<void>((resolve) => {
      markFirstPress = resolve
    })
    let screenReadsAfterConfirm = 0
    let releaseCall: () => void = () => {}
    const { api } = makeBridgeApi({
      screen: async () => {
        if (current === CONFIRM_LAYOUT && buttons.length === 1) {
          screenReadsAfterConfirm += 1
          if (screenReadsAfterConfirm === 2) {
            return UNKNOWN_LAYOUT
          }
        }
        return current
      },
      press: async (btn) => {
        buttons.push(btn)
        if (btn === 'next') {
          markFirstPress()
          await new Promise<void>((resolve) => {
            releaseFirstPress = resolve
          })
          current = CONFIRM_LAYOUT
          return current
        }
        current = IDLE_LAYOUT
        releaseCall()
        return current
      },
      signMessage: async () => {
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return { address: 'bc1q', signature: 'c2ln', signature_hex: '736967' }
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'bridge-secret',
      shim: '',
      api,
      pollMs: 20,
      driveOptions: { stepTimeoutMs: 200, pollMs: 15, waitPromptMs: 100 },
      log: () => {},
    })
    try {
      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const callP = bridge.suite.handleMessage(
        JSON.stringify({
          id: 'intentional-yield',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'yield' },
        }),
        's1',
      )
      await firstPressHit
      const manualP = control.press()
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      })
      releaseFirstPress()
      const manualOutcome = await manualP
      assert.equal(manualOutcome.kind, 'stopped')
      assert.equal((await control.status()).mode, 'auto')
      const reply = await callP
      assert.equal(reply?.success, true)
      assert.deepEqual(buttons, ['next', 'yes'])
      assert.equal((await control.status()).mode, 'auto')
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('socksProxy mode serves nonce probe, enforces Origin on /connect-ws, and accepts configured origin', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const { api } = makeBridgeApi()
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'manual',
      token: 'bridge-secret',
      shim: '',
      socksProxy: true,
      api,
      log: () => {},
    })
    try {
      assert.ok(bridge.socksPort !== undefined)
      assert.ok(bridge.proxyNonce !== undefined)
      const okProbe = await probeTrezorProxyNonce(bridge.socksPort, bridge.proxyNonce)
      assert.equal(okProbe.ok, true)
      const wrongProbe = await probeTrezorProxyNonce(bridge.socksPort, '0'.repeat(32))
      assert.equal(wrongProbe.ok, false)

      const control = trezorBridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token: 'bridge-secret',
      })
      const appOrigin = `http://127.0.0.1:${sentinelPort}`

      const rejectUpgrade = async (origin?: string): Promise<number> =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(
            `ws://127.0.0.1:${bridge.drivePort}${TREZOR_SUITE_WS_PATH}`,
            origin === undefined ? {} : { headers: { origin } },
          )
          ws.on('unexpected-response', (_req, res) => {
            resolve(res.statusCode ?? 0)
            ws.close()
          })
          ws.on('open', () => {
            ws.close()
            reject(new Error(`Expected 403 for origin=${String(origin)}`))
          })
          ws.on('error', () => undefined)
        })

      assert.equal(await rejectUpgrade(appOrigin), 403)
      await control.setAllowedOrigin(appOrigin)
      assert.equal(await rejectUpgrade('http://127.0.0.1:9999'), 403)
      assert.equal(await rejectUpgrade(), 403)

      const ws = new WebSocket(`ws://127.0.0.1:${bridge.drivePort}${TREZOR_SUITE_WS_PATH}`, {
        headers: { origin: appOrigin },
      })
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
          resolve()
        })
        ws.once('error', reject)
      })
      const replyPromise = new Promise<string>((resolve) => {
        ws.once('message', (data) => {
          resolve(
            Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Array.isArray(data)
                ? Buffer.concat(data).toString('utf8')
                : Buffer.from(data).toString('utf8'),
          )
        })
      })
      ws.send(JSON.stringify({ id: 'p1', type: CORE_CALL, payload: { method: 'getFeatures' } }))
      const rawReply = await replyPromise
      assert.ok(rawReply.includes('"success":true'))
      ws.close()
    } finally {
      await bridge.close()
      await closeServers([sentinel])
    }
  })

  it('quarantines with cancel-failed through control /disconnect when an in-flight signMessage is frozen (paused container) and refuses /fault ok with 409', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const release = {
      sign: (): void => {},
    }
    const { api } = makeBridgeApi({
      screen: async () => REVIEW_LAYOUT,
      signMessage: async () =>
        new Promise((_resolve, reject) => {
          release.sign = () => {
            reject(new Error('aborted on teardown'))
          }
        }),
      cancel: async () => {
        throw new Error('The operation was aborted due to timeout')
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'manual',
      token: 'bridge-secret',
      shim: '',
      api,
      log: () => {},
    })
    const control = trezorBridgeControl({
      pid: process.pid,
      drivePort: bridge.drivePort,
      controlPort: bridge.controlPort,
      token: 'bridge-secret',
    })
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.drivePort}${TREZOR_WS_ROUTE}`)
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
          resolve()
        })
        ws.once('error', reject)
      })
      ws.send(
        JSON.stringify({
          id: 'paused-sign-1',
          type: CORE_CALL,
          payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'hello' },
        }),
      )
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        if ((await control.status()).inFlight === 'signMessage') {
          break
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20)
        })
      }
      assert.equal((await control.status()).inFlight, 'signMessage')

      const disconnected = await control.disconnect()
      assert.equal(disconnected.attached, false)
      assert.equal(disconnected.generation, 2)
      assert.equal(disconnected.quarantine?.reason, 'cancel-failed')
      assert.equal(disconnected.quarantine.generation, 2)

      await assert.rejects(async () => control.fault('ok'), /HTTP 409.*quarantined/)

      ws.close()
      release.sign()
    } finally {
      release.sign()
      await bridge.close()
      await closeServers([sentinel])
    }
  })
})
