import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Ok } from '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { CORE_CALL, CORE_CALL_CANCEL, POPUP } from '@trezor/connect-common'
import { CoreInSuiteDesktop } from '@trezor/connect-web/lib/impl/core-in-suite-desktop.js'
import { describe, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { z } from 'zod'
import { EMULATOR_SECONDARY } from '../emulator-seeds'
import { closeServers, listenLoopback } from './bridge-core'
import type { BridgeMode } from './ledger-bridge'
import {
  type TrezorAgentApi,
  TrezorAgentError,
  type TrezorFeatures,
  type TrezorPublicKey,
  type TrezorPublicKeyRequest,
  type TrezorSignMessageRequest,
} from './trezor-driver'
import { createTrezorSuite } from './trezor-suite'

void Ok

const SAFE5_FEATURES: TrezorFeatures = {
  vendor: 'trezor.io',
  major_version: 2,
  minor_version: 13,
  patch_version: 1,
  device_id: 'TEST-SAFE5-001',
  label: 'Verify Trezor',
  initialized: true,
  pin_protection: false,
  passphrase_protection: false,
  model: 'T',
  internal_model: 'T3T1',
  fw_vendor: 'SatoshiLabs',
  unlocked: true,
  session_id: 'deadbeef',
}

const FeaturesPayloadSchema = z.object({
  internal_model: z.string().optional(),
  label: z.string().optional(),
})
const AccountListSchema = z.array(
  z.object({ symbol: z.string(), path: z.string(), xpub: z.string(), accountType: z.string() }),
)
const KeyListSchema = z.array(z.object({ serializedPath: z.string(), xpub: z.string() }))
const SignPayloadSchema = z.object({ address: z.string() })

interface FakeTrezorApiFixture {
  api: TrezorAgentApi
  publicKeyCalls: TrezorPublicKeyRequest[]
  signMessageCalls: TrezorSignMessageRequest[]
  cancelCalls: () => number
}

interface ModeHolder {
  current: BridgeMode
}

function makeFakeTrezorApi(overrides: Partial<TrezorAgentApi> = {}): FakeTrezorApiFixture {
  const publicKeyCalls: TrezorPublicKeyRequest[] = []
  const signMessageCalls: TrezorSignMessageRequest[] = []
  let cancels = 0

  const secondarySinglesigXpub = EMULATOR_SECONDARY.accounts.nativeSegwit.xpub.toString()
  const secondaryMultisigXpub = EMULATOR_SECONDARY.multisigXpub.toString()

  const defaultPublicKey = async (req: TrezorPublicKeyRequest): Promise<TrezorPublicKey> => {
    publicKeyCalls.push(req)
    const xpub =
      req.path === "m/48'/0'/0'/2'"
        ? secondaryMultisigXpub
        : req.path === "m/84'/0'/0'"
          ? secondarySinglesigXpub
          : `xpub-for-${req.path}`
    return {
      xpub,
      root_fingerprint: EMULATOR_SECONDARY.masterFingerprint,
      descriptor: null,
      node: {
        depth: 3,
        fingerprint: 0x12345678,
        child_num: 0x80000000,
        chain_code: '00'.repeat(32),
        public_key: `02${'11'.repeat(32)}`,
      },
    }
  }

  const api: TrezorAgentApi = {
    health: async () => ({ ok: true, model: 'T3T1' }),
    features: async () => SAFE5_FEATURES,
    load: async () => ({ ok: true, label: 'Verify Trezor', initialized: true, model: 'T', internal_model: 'T3T1' }),
    publicKey: defaultPublicKey,
    signMessage: async (req) => {
      signMessageCalls.push(req)
      return {
        address: 'bc1qtestaddress',
        signature: Buffer.from('test-sig').toString('base64'),
        signature_hex: Buffer.from('test-sig').toString('hex'),
      }
    },
    screen: async () => ({
      layout_type: 'Homescreen',
      main_component: 'Homescreen',
      title: '',
      subtitle: '',
      text_content: '',
      all_components: ['Homescreen'],
      page_count: 1,
    }),
    press: async () => ({
      layout_type: 'Homescreen',
      main_component: 'Homescreen',
      title: '',
      subtitle: '',
      text_content: '',
      all_components: ['Homescreen'],
      page_count: 1,
    }),
    screenshot: async () => Buffer.from('png'),
    cancel: async () => {
      cancels += 1
    },
    ...overrides,
  }
  return { api, publicKeyCalls, signMessageCalls, cancelCalls: () => cancels }
}

describe('trezor-suite stand-in', () => {
  it('speaks ping, popup-handshake, and never returns Method_Unsupported for unknown methods', async () => {
    const { api } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => 'auto' })

    const pong = await suite.handleMessage(JSON.stringify({ id: '1', type: 'ping' }), 's1')
    assert.deepEqual(pong, { id: '1', type: 'pong' })

    const hs = await suite.handleMessage(JSON.stringify({ id: '2', type: POPUP.HANDSHAKE, payload: {} }), 's1')
    assert.deepEqual(hs, { id: '2', success: true })

    const unknown = await suite.handleMessage(
      JSON.stringify({ id: '3', type: CORE_CALL, payload: { method: 'ethereumSignTransaction' } }),
      's1',
    )
    assert.ok(unknown !== null)
    assert.equal(unknown.success, false)
    assert.notEqual(unknown.error?.code, 'Method_Unsupported')
    assert.equal(unknown.error?.code, 'Method_InvalidParameter')
  })

  it('enforces one device call at a time with Device_CallInProgress and cancels on socket disconnect', async () => {
    let releaseCall = (): void => {}
    let callStarted = (): void => {}
    const started = new Promise<void>((r) => {
      callStarted = r
    })
    const { api, cancelCalls } = makeFakeTrezorApi({
      signMessage: async () => {
        callStarted()
        await new Promise<void>((r) => {
          releaseCall = r
        })
        throw new TrezorAgentError(409, 'Action cancelled by user', 'Failure_ActionCancelled')
      },
    })
    const suite = createTrezorSuite({ api, mode: () => 'auto' })

    const firstP = suite.handleMessage(
      JSON.stringify({
        id: '10',
        type: CORE_CALL,
        payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'hello' },
      }),
      'sock-1',
    )
    await started

    const second = await suite.handleMessage(
      JSON.stringify({ id: '11', type: CORE_CALL, payload: { method: 'getFeatures' } }),
      'sock-2',
    )
    assert.ok(second !== null)
    assert.equal(second.success, false)
    assert.equal(second.error?.code, 'Device_CallInProgress')

    await suite.handleDisconnect('sock-1')
    assert.equal(cancelCalls(), 1)
    releaseCall()
    const first = await firstP
    assert.ok(first !== null)
    assert.equal(first.success, false)
    assert.equal(first.error?.code, 'Failure_ActionCancelled')
  })

  it('handles manual selectAccount pick (segwit/legacy/cancel) and auto selectAccount on-device xpub check', async () => {
    const mode: ModeHolder = { current: 'manual' }
    const { api, publicKeyCalls } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => mode.current })

    assert.equal(suite.submitPick({ accountType: 'segwit' }).ok, false)

    const pickP = suite.handleMessage(
      JSON.stringify({ id: '20', type: CORE_CALL, payload: { method: 'selectAccount', coin: 'btc' } }),
      's1',
    )
    assert.equal(suite.awaitingPick(), true)
    assert.deepEqual(suite.submitPick({ accountType: 'segwit', index: 1 }), { ok: true })
    const picked = await pickP
    assert.ok(picked !== null)
    assert.equal(picked.success, true)
    assert.deepEqual(picked.payload, [
      { symbol: 'btc', path: "m/49'/0'/1'", xpub: "xpub-for-m/49'/0'/1'", accountType: 'segwit' },
    ])
    const [firstPk] = publicKeyCalls
    assert.ok(firstPk !== undefined)
    assert.equal(firstPk.show_display, true)
    assert.equal(firstPk.script_type, 'SPENDP2SHWITNESS')

    const cancelP = suite.handleMessage(
      JSON.stringify({ id: '21', type: CORE_CALL, payload: { method: 'selectAccount', coin: 'btc' } }),
      's1',
    )
    assert.deepEqual(suite.submitPick({ cancel: true }), { ok: true })
    const cancelled = await cancelP
    assert.ok(cancelled !== null)
    assert.equal(cancelled.success, false)
    assert.equal(cancelled.error?.code, 'Method_Cancel')

    mode.current = 'auto'
    const autoPicked = await suite.handleMessage(
      JSON.stringify({ id: '22', type: CORE_CALL, payload: { method: 'selectAccount', coin: 'btc' } }),
      's1',
    )
    assert.ok(autoPicked !== null)
    assert.equal(autoPicked.success, true)
    assert.deepEqual(autoPicked.payload, [
      {
        symbol: 'btc',
        path: "m/84'/0'/0'",
        xpub: EMULATOR_SECONDARY.accounts.nativeSegwit.xpub.toString(),
        accountType: 'normal',
      },
    ])
  })

  it("derives SPENDWITNESS for BIP-48 m/48'/0'/0'/2'/0/0 signMessage, preserves bundle order, and handles core-call-cancel", async () => {
    const { api, signMessageCalls, cancelCalls } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => 'auto' })

    const bundleReply = await suite.handleMessage(
      JSON.stringify({
        id: '30',
        type: CORE_CALL,
        payload: {
          method: 'getPublicKey',
          bundle: [
            { path: "m/84'/0'/0'", coin: 'btc' },
            { path: "m/48'/0'/0'/2'", coin: 'btc' },
          ],
        },
      }),
      's1',
    )
    assert.ok(bundleReply !== null)
    assert.equal(bundleReply.success, true)
    const keysRes = parseUnknown(KeyListSchema, bundleReply.payload)
    if (keysRes.isErr()) {
      throw keysRes.unwrapErr()
    }
    const [key0, key1] = keysRes.unwrap()
    assert.ok(key0 !== undefined && key1 !== undefined)
    assert.equal(key0.serializedPath, "m/84'/0'/0'")
    assert.equal(key0.xpub, EMULATOR_SECONDARY.accounts.nativeSegwit.xpub.toString())
    assert.equal(key1.serializedPath, "m/48'/0'/0'/2'")
    assert.equal(key1.xpub, EMULATOR_SECONDARY.multisigXpub.toString())

    const signReply = await suite.handleMessage(
      JSON.stringify({
        id: '31',
        type: CORE_CALL,
        payload: { method: 'signMessage', path: "m/48'/0'/0'/2'/0/0", message: 'verify me' },
      }),
      's1',
    )
    assert.ok(signReply !== null)
    assert.equal(signReply.success, true)
    const [firstSign] = signMessageCalls
    assert.ok(firstSign !== undefined)
    assert.equal(firstSign.script_type, 'SPENDWITNESS')
    assert.equal(firstSign.path, "m/48'/0'/0'/2'/0/0")

    const cancelReply = await suite.handleMessage(JSON.stringify({ id: '32', type: CORE_CALL_CANCEL }), 's1')
    assert.deepEqual(cancelReply, { id: '32', success: true })
    assert.equal(cancelCalls(), 0)
  })

  it('passes real @trezor/connect-web CoreInSuiteDesktop contract for getFeatures, selectAccount, getPublicKey, and signMessage', async () => {
    const { api } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => 'auto' })
    const httpServer = createServer()
    const wss = new WebSocketServer({ server: httpServer, path: '/connect-ws' })
    let seq = 0
    wss.on('connection', (ws) => {
      seq += 1
      const socketId = `ws-${seq}`
      ws.on('message', (data) => {
        const text = Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8')
        void suite.handleMessage(text, socketId).then((reply) => {
          if (reply !== null && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify(reply))
          }
        })
      })
      ws.on('close', () => {
        void suite.handleDisconnect(socketId)
      })
    })
    const port = await listenLoopback(httpServer)
    const core = new CoreInSuiteDesktop()
    const setSuiteUrl = (client: { options: { url: string } }, url: string): void => {
      client.options.url = url
    }
    // oxlint-disable-next-line typescript/no-unsafe-argument -- CoreInSuiteDesktop.ws is private and untyped in @trezor/connect-web's .d.ts
    setSuiteUrl(core['ws'], `ws://127.0.0.1:${port}/connect-ws`)
    try {
      await core.init({
        manifest: {
          email: 'support@bitcoincontrolcenter.com',
          appName: 'Bitcoin Control Center',
          appUrl: 'https://www.bitcoincontrolcenter.com',
        },
        version: '10.0.1',
        requestedPermissions: [],
      })

      const featuresRes = await core.call({ method: 'getFeatures' })
      assert.equal(featuresRes.success, true)
      const parsedFeatures = parseUnknown(FeaturesPayloadSchema, featuresRes.payload)
      if (parsedFeatures.isErr()) {
        throw parsedFeatures.unwrapErr()
      }
      const features = parsedFeatures.unwrap()
      assert.equal(features.internal_model, 'T3T1')
      assert.equal(features.label, 'Verify Trezor')

      const accountRes = await core.call({
        method: 'selectAccount',
        coin: 'btc',
        selectionType: 'single',
        addressSelection: 'fullAccount',
        accountType: ['normal', 'segwit', 'legacy'],
      })
      assert.equal(accountRes.success, true)
      const parsedAccounts = parseUnknown(AccountListSchema, accountRes.payload)
      if (parsedAccounts.isErr()) {
        throw parsedAccounts.unwrapErr()
      }
      const [firstAccount] = parsedAccounts.unwrap()
      assert.ok(firstAccount !== undefined)
      assert.equal(firstAccount.path, "m/84'/0'/0'")
      assert.equal(firstAccount.xpub, EMULATOR_SECONDARY.accounts.nativeSegwit.xpub.toString())

      const pkRes = await core.call({
        method: 'getPublicKey',
        bundle: [{ path: "m/48'/0'/0'/2'", coin: 'btc' }],
      })
      assert.equal(pkRes.success, true)

      const signRes = await core.call({
        method: 'signMessage',
        path: "m/84'/0'/0'/0/0",
        message: 'contract test',
      })
      assert.equal(signRes.success, true)
      const parsedSigned = parseUnknown(SignPayloadSchema, signRes.payload)
      if (parsedSigned.isErr()) {
        throw parsedSigned.unwrapErr()
      }
      assert.equal(parsedSigned.unwrap().address, 'bc1qtestaddress')
      assert.equal(suite.callLog().length, 4)
    } finally {
      await core.dispose()
      wss.close()
      await closeServers([httpServer])
    }
  })
})
