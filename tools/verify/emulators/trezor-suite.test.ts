import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { CORE_CALL, CORE_CALL_CANCEL, POPUP } from '@trezor/connect-common'
import { HDNodeResponse } from '@trezor/connect-common/lib/types/api/account/getPublicKey.js'
import { SelectedAccount } from '@trezor/connect-common/lib/types/api/selectAccount.js'
import { CoreInSuiteDesktop } from '@trezor/connect-web/lib/impl/core-in-suite-desktop.js'
import { MessageSignature } from '@trezor/protobuf/lib/definitions/messages-bitcoin.js'
import { Features as ProtoFeatures } from '@trezor/protobuf/lib/definitions/messages-management.js'
import { Assert, Type } from '@trezor/schema-utils'
import bs58check from 'bs58check'
import { describe, it } from 'vitest'
import { z } from 'zod'
import { EMULATOR_PRIMARY, EMULATOR_SECONDARY } from '../emulator-seeds'
import { closeServers, listenLoopback } from './bridge-core'
import type { BridgeMode } from './ledger-bridge'
import { TREZOR_WS_ROUTE, startTrezorBridge } from './trezor-bridge'
import {
  type TrezorAgentApi,
  TrezorAgentError,
  type TrezorFeatures,
  type TrezorLayout,
  type TrezorPublicKey,
  type TrezorPublicKeyRequest,
  type TrezorSignMessageRequest,
} from './trezor-driver'
import { type SuiteReply, createTrezorSuite } from './trezor-suite'

const VER_YPUB = Buffer.from([0x04, 0x9d, 0x7c, 0xb2])
const VER_ZPUB = Buffer.from([0x04, 0xb2, 0x47, 0x46])

const SelectedAccountArraySchema = Type.Array(SelectedAccount)
const HDNodeResponseArraySchema = Type.Array(HDNodeResponse)

const BIP84_PRIMARY_ZPUB =
  'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs'
const SECONDARY_XPUB_44 =
  'xpub6BiVtCpG9fQPxnPmHXG8PhtzQdWC2Su4qWu6XW9tpWFYhxydCLJGrWBJZ5H6qTAHdPQ7pQhtpjiYZVZARo14qHiay2fvrX996oEP42u8wZy'
const SECONDARY_XPUB_84 =
  'xpub6DDUPHpUo4pcy43iJeZjbSVWGav1SMMmuWdMHiGtkK8rhKmfbomtkwW6GKs1GGAKehT6QRocrmda3WWxXawpjmwaUHfFRXuKrXSapdckEYF'

function reencodeVersion(encoded: string, version: Buffer): string {
  const payload = bs58check.decode(encoded)
  assert.equal(payload.length, 78)
  return bs58check.encode(Buffer.concat([version, payload.subarray(4)]))
}

const IDLE_LAYOUT: TrezorLayout = {
  layout_type: 'Delizia',
  main_component: 'Homescreen',
  title: '',
  subtitle: '',
  text_content: '',
  all_components: ['Homescreen'],
  page_count: 1,
}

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
  model: 'Safe 5',
  internal_model: 'T3T1',
  fw_vendor: 'SatoshiLabs',
  unlocked: true,
  session_id: 'deadbeef',
  capabilities: ['Capability_Bitcoin', 'Capability_Crypto'],
}

interface FakeTrezorApiFixture {
  api: TrezorAgentApi
  publicKeyCalls: TrezorPublicKeyRequest[]
  signMessageCalls: TrezorSignMessageRequest[]
  cancelCalls: () => number
}

interface ModeHolder {
  current: BridgeMode
}

function makeFakeTrezorApi(
  seed: 'primary' | 'secondary' = 'secondary',
  overrides: Partial<TrezorAgentApi> = {},
): FakeTrezorApiFixture {
  const publicKeyCalls: TrezorPublicKeyRequest[] = []
  const signMessageCalls: TrezorSignMessageRequest[] = []
  let cancels = 0
  const seedSpec = seed === 'primary' ? EMULATOR_PRIMARY : EMULATOR_SECONDARY

  const plainForPath = (path: string): string => {
    if (path === "m/44'/0'/0'") {
      return seedSpec.accounts.legacy.xpub.toString()
    }
    if (path === "m/49'/0'/0'") {
      return seedSpec.accounts.nestedSegwit.xpub.toString()
    }
    if (path === "m/84'/0'/0'") {
      return seedSpec.accounts.nativeSegwit.xpub.toString()
    }
    if (path === "m/86'/0'/0'") {
      return seedSpec.accounts.taproot.xpub.toString()
    }
    if (path === "m/48'/0'/0'/2'") {
      return seedSpec.multisigXpub.toString()
    }
    return seedSpec.accounts.nativeSegwit.xpub.toString()
  }

  const defaultPublicKey = async (req: TrezorPublicKeyRequest): Promise<TrezorPublicKey> => {
    publicKeyCalls.push(req)
    const plain = plainForPath(req.path)
    let xpub = plain
    if (req.ignore_xpub_magic !== true) {
      if (req.script_type === 'SPENDWITNESS') {
        xpub = reencodeVersion(plain, VER_ZPUB)
      } else if (req.script_type === 'SPENDP2SHWITNESS') {
        xpub = reencodeVersion(plain, VER_YPUB)
      }
    }
    return {
      xpub,
      root_fingerprint: seedSpec.masterFingerprint,
      descriptor: null,
      node: {
        depth: 3,
        fingerprint: 0x12345678,
        child_num: 0x80000000,
        chain_code: '11'.repeat(32),
        public_key: `02${'22'.repeat(32)}`,
      },
    }
  }

  const defaultSignMessage = async (req: TrezorSignMessageRequest) => {
    signMessageCalls.push(req)
    return {
      address: 'bc1qtestaddress',
      signature: Buffer.from('test-signature').toString('base64'),
      signature_hex: Buffer.from('test-signature').toString('hex'),
    }
  }

  const api: TrezorAgentApi = {
    health: async () => ({ ok: true, model: 'T3T1', screen: IDLE_LAYOUT }),
    features: async () => SAFE5_FEATURES,
    load: async () => ({ ok: true }),
    publicKey: defaultPublicKey,
    signMessage: defaultSignMessage,
    screen: async () => IDLE_LAYOUT,
    press: async () => IDLE_LAYOUT,
    screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    cancel: async () => {
      cancels += 1
    },
    ...overrides,
  }
  return { api, publicKeyCalls, signMessageCalls, cancelCalls: () => cancels }
}

const NonNullObjectSchema = z.custom<object>((v) => v !== null && Object(v) === v)

function setCoreWsUrl(core: CoreInSuiteDesktop, url: string): void {
  const ws = parseUnknown(NonNullObjectSchema, Object.getOwnPropertyDescriptor(core, 'ws')?.value)
  if (ws.isErr()) {
    throw new Error('CoreInSuiteDesktop missing ws client')
  }
  const optsRaw: unknown = Object.getOwnPropertyDescriptor(ws.unwrap(), 'options')?.value
  const opts = parseUnknown(NonNullObjectSchema, optsRaw)
  if (opts.isErr() || parseUnknown(z.object({ url: z.string() }), optsRaw).isErr()) {
    throw new Error('CoreInSuiteDesktop ws client missing options.url')
  }
  Object.defineProperty(opts.unwrap(), 'url', { value: url, writable: true, enumerable: true, configurable: true })
}

describe('trezor-suite stand-in', () => {
  it('speaks ping and popup-handshake', async () => {
    const { api } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => 'auto' })
    assert.deepEqual(await suite.handleMessage(JSON.stringify({ id: '1', type: 'ping' }), 's1'), {
      id: '1',
      type: 'pong',
    })
    assert.deepEqual(await suite.handleMessage(JSON.stringify({ id: '2', type: POPUP.HANDSHAKE }), 's1'), {
      id: '2',
      success: true,
    })
  })

  it('never returns Method_Unsupported for unknown methods', async () => {
    const { api } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => 'auto' })
    const unknown = await suite.handleMessage(
      JSON.stringify({ id: '3', type: CORE_CALL, payload: { method: 'signTransaction' } }),
      's1',
    )
    assert.ok(unknown !== null)
    assert.equal(unknown.success, false)
    assert.notEqual(unknown.error?.code, 'Method_Unsupported')
    assert.equal(unknown.error?.code, 'Method_InvalidParameter')
  })

  it('enforces one device call at a time with Device_CallInProgress and cancels on socket disconnect', async () => {
    let releaseCall: () => void = () => {}
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const { api, cancelCalls } = makeFakeTrezorApi('secondary', {
      signMessage: async () => {
        markStarted()
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        throw new TrezorAgentError(500, 'Action cancelled by user', 'Failure_ActionCancelled')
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
    assert.equal(first.error?.code, 'Method_Cancel')
  })

  it('ignores cross-socket and wrong-callId CORE_CALL_CANCEL and skips api.cancel on picker-only cancel', async () => {
    const mode: ModeHolder = { current: 'manual' }
    const { api, cancelCalls } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => mode.current })

    const pickP = suite.handleMessage(
      JSON.stringify({ id: '200', type: CORE_CALL, payload: { method: 'selectAccount', coin: 'btc' } }),
      'sock-a',
    )
    assert.equal(suite.awaitingPick(), true)

    await suite.handleMessage(JSON.stringify({ id: 'c1', type: CORE_CALL_CANCEL }), 'sock-b')
    assert.equal(suite.awaitingPick(), true)

    await suite.handleMessage(
      JSON.stringify({ id: 'c2', type: CORE_CALL_CANCEL, payload: { callId: '999' } }),
      'sock-a',
    )
    assert.equal(suite.awaitingPick(), true)

    await suite.handleMessage(
      JSON.stringify({ id: 'c3', type: CORE_CALL_CANCEL, payload: { callId: '200' } }),
      'sock-a',
    )
    const cancelled = await pickP
    assert.ok(cancelled !== null)
    assert.equal(cancelled.success, false)
    assert.equal(cancelled.error?.code, 'Method_Cancel')
    assert.equal(cancelCalls(), 0)
  })

  it('does not match transport envelope id when an explicit application callId is present on the same socket', async () => {
    const mode: ModeHolder = { current: 'manual' }
    const { api } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => mode.current })

    const pickP = suite.handleMessage(
      JSON.stringify({
        id: '42',
        type: CORE_CALL,
        payload: { method: 'selectAccount', coin: 'btc', callId: 'app-99' },
      }),
      'sock-a',
    )
    assert.equal(suite.awaitingPick(), true)

    await suite.handleMessage(
      JSON.stringify({ id: 'c-env', type: CORE_CALL_CANCEL, payload: { callId: '42' } }),
      'sock-a',
    )
    assert.equal(suite.awaitingPick(), true)

    await suite.handleMessage(
      JSON.stringify({ id: 'c-app', type: CORE_CALL_CANCEL, payload: { callId: 'app-99' } }),
      'sock-a',
    )
    const cancelled = await pickP
    assert.ok(cancelled !== null)
    assert.equal(cancelled.success, false)
    assert.equal(cancelled.error?.code, 'Method_Cancel')
  })

  it('returns Method_Cancel and logs failure when a cancelled device call resolves anyway', async () => {
    let releaseCall: () => void = () => {}
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const { api, cancelCalls } = makeFakeTrezorApi('secondary', {
      signMessage: async () => {
        markStarted()
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        return {
          address: 'bc1qresolvedlate',
          signature: Buffer.from('late').toString('base64'),
          signature_hex: Buffer.from('late').toString('hex'),
        }
      },
    })
    const suite = createTrezorSuite({ api, mode: () => 'auto' })
    const p = suite.handleMessage(
      JSON.stringify({
        id: '300',
        type: CORE_CALL,
        payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'late' },
      }),
      'sock-1',
    )
    await started
    await suite.handleMessage(
      JSON.stringify({ id: 'c-late', type: CORE_CALL_CANCEL, payload: { callId: '300' } }),
      'sock-1',
    )
    assert.equal(cancelCalls(), 1)
    releaseCall()
    const reply = await p
    assert.ok(reply !== null)
    assert.equal(reply.success, false)
    assert.equal(reply.error?.code, 'Method_Cancel')
    assert.equal(suite.callLog()[0]?.success, false)
    assert.equal(suite.callLog()[0]?.errorCode, 'Method_Cancel')
  })

  it('handles manual selectAccount pick (segwit/cancel) and validates SelectedAccount schema', async () => {
    const mode: ModeHolder = { current: 'manual' }
    const { api, publicKeyCalls } = makeFakeTrezorApi('secondary')
    const suite = createTrezorSuite({ api, mode: () => mode.current })

    assert.equal(suite.submitPick({ accountType: 'segwit' }).ok, false)

    const pickP = suite.handleMessage(
      JSON.stringify({ id: '20', type: CORE_CALL, payload: { method: 'selectAccount', coin: 'btc' } }),
      's1',
    )
    assert.equal(suite.awaitingPick(), true)
    assert.deepEqual(suite.submitPick({ accountType: 'segwit', index: 0 }), { ok: true })
    const picked = await pickP
    assert.ok(picked !== null)
    assert.equal(picked.success, true)
    Assert(SelectedAccountArraySchema, picked.payload)
    const [account] = picked.payload
    assert.ok(account !== undefined)
    assert.equal(account.path, "m/49'/0'/0'")
    assert.equal(account.xpub, reencodeVersion(EMULATOR_SECONDARY.accounts.nestedSegwit.xpub.toString(), VER_YPUB))
    const [firstPkCall] = publicKeyCalls
    assert.ok(firstPkCall !== undefined)
    assert.equal(firstPkCall.show_display, true)
    assert.equal(firstPkCall.script_type, 'SPENDP2SHWITNESS')

    const cancelP = suite.handleMessage(
      JSON.stringify({ id: '21', type: CORE_CALL, payload: { method: 'selectAccount', coin: 'btc' } }),
      's1',
    )
    assert.deepEqual(suite.submitPick({ cancel: true }), { ok: true })
    const cancelled = await cancelP
    assert.ok(cancelled !== null)
    assert.equal(cancelled.success, false)
    assert.equal(cancelled.error?.code, 'Method_Cancel')
  })

  it('throws on malformed xpub instead of passing invalid base58check through', async () => {
    const { api } = makeFakeTrezorApi('secondary', {
      publicKey: async () => ({
        xpub: 'not-a-valid-xpub',
        root_fingerprint: '00000000',
        descriptor: null,
        node: {
          depth: 3,
          fingerprint: 0x12345678,
          child_num: 0x80000000,
          chain_code: '11'.repeat(32),
          public_key: `02${'22'.repeat(32)}`,
        },
      }),
    })
    const suite = createTrezorSuite({ api, mode: () => 'auto' })
    const reply = await suite.handleMessage(
      JSON.stringify({ id: 'bad-xpub', type: CORE_CALL, payload: { method: 'getPublicKey', path: "m/84'/0'/0'" } }),
      's1',
    )
    assert.ok(reply !== null)
    assert.equal(reply.success, false)
  })

  it('propagates cancel failure when device cancel returns ok=false', async () => {
    let releaseCall: () => void = () => {}
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const { api } = makeFakeTrezorApi('secondary', {
      signMessage: async () => {
        markStarted()
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        throw new TrezorAgentError(500, 'Action cancelled by user', 'Failure_ActionCancelled')
      },
      cancel: async () => {
        throw new TrezorAgentError(500, 'prompt stayed open', 'Device_CancelFailed')
      },
    })
    const suite = createTrezorSuite({ api, mode: () => 'auto' })
    const callP = suite.handleMessage(
      JSON.stringify({
        id: 'cancel-fail-1',
        type: CORE_CALL,
        payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'stuck' },
      }),
      'sock-1',
    )
    await started
    const cancelReply = await suite.handleMessage(
      JSON.stringify({ id: 'cancel-fail-req', type: CORE_CALL_CANCEL, payload: { callId: 'cancel-fail-1' } }),
      'sock-1',
    )
    assert.ok(cancelReply !== null)
    assert.equal(cancelReply.success, false)
    assert.equal(cancelReply.error?.code, 'Device_CancelFailed')
    releaseCall()
    const callReply = await callP
    assert.ok(callReply !== null)
    assert.equal(callReply.error?.code, 'Method_Cancel')
  })

  it('validates getPublicKey HDNodeResponse against vendor TypeBox schemas and independent vectors', async () => {
    const secondarySuite = createTrezorSuite({ api: makeFakeTrezorApi('secondary').api, mode: () => 'auto' })
    const secondaryBundle = await secondarySuite.handleMessage(
      JSON.stringify({
        id: 'vec-secondary',
        type: CORE_CALL,
        payload: {
          method: 'getPublicKey',
          bundle: [
            { path: "m/44'/0'/0'", coin: 'btc' },
            { path: "m/49'/0'/0'", coin: 'btc' },
            { path: "m/84'/0'/0'", coin: 'btc' },
            { path: "m/48'/0'/0'/2'", coin: 'btc' },
          ],
        },
      }),
      's1',
    )
    assert.ok(secondaryBundle !== null)
    assert.equal(secondaryBundle.success, true)
    Assert(HDNodeResponseArraySchema, secondaryBundle.payload)
    const [legacy, nested, nativeSegwit, bip48] = secondaryBundle.payload
    assert.ok(legacy !== undefined && nested !== undefined && nativeSegwit !== undefined && bip48 !== undefined)
    assert.equal(legacy.xpub, SECONDARY_XPUB_44)
    assert.equal(legacy.xpubSegwit, undefined)
    assert.equal('descriptor' in legacy, false)
    assert.equal(nested.xpubSegwit?.startsWith('ypub'), true)
    assert.equal(nested.displayablePublicKey, nested.xpubSegwit)
    assert.equal(nativeSegwit.xpub, SECONDARY_XPUB_84)
    assert.equal(nativeSegwit.xpubSegwit, reencodeVersion(SECONDARY_XPUB_84, VER_ZPUB))
    assert.equal(nativeSegwit.displayablePublicKey, nativeSegwit.xpubSegwit)
    assert.equal(bip48.xpubSegwit?.startsWith('zpub'), true)

    const primarySuite = createTrezorSuite({ api: makeFakeTrezorApi('primary').api, mode: () => 'auto' })
    const primarySelect = await primarySuite.handleMessage(
      JSON.stringify({ id: 'vec-primary-select', type: CORE_CALL, payload: { method: 'selectAccount', coin: 'btc' } }),
      's1',
    )
    assert.ok(primarySelect !== null)
    assert.equal(primarySelect.success, true)
    Assert(SelectedAccountArraySchema, primarySelect.payload)
    assert.equal(primarySelect.payload[0]?.xpub, BIP84_PRIMARY_ZPUB)
  })

  it("derives SPENDWITNESS for BIP-48 m/48'/0'/0'/2'/0/0 signMessage", async () => {
    const { api, signMessageCalls } = makeFakeTrezorApi()
    const suite = createTrezorSuite({ api, mode: () => 'auto' })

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
    Assert(MessageSignature, signReply.payload)
    const [firstSign] = signMessageCalls
    assert.ok(firstSign !== undefined)
    assert.equal(firstSign.script_type, 'SPENDWITNESS')
    assert.equal(firstSign.path, "m/48'/0'/0'/2'/0/0")
  })

  it('passes real @trezor/connect-web CoreInSuiteDesktop contract through startTrezorBridge route', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    const { api } = makeFakeTrezorApi('secondary')
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'contract-secret',
      shim: '',
      api,
      log: () => {},
    })
    const { WebSocket: NodeWs, WebSocketServer } = await import('ws')
    const originRelay = createServer()
    const relayWss = new WebSocketServer({ server: originRelay, path: TREZOR_WS_ROUTE })
    relayWss.on('connection', (clientWs) => {
      const upstream = new NodeWs(`ws://127.0.0.1:${bridge.drivePort}${TREZOR_WS_ROUTE}`, {
        headers: { origin: `http://127.0.0.1:${bridge.drivePort}` },
      })
      const pending: string[] = []
      upstream.on('open', () => {
        for (const msg of pending) {
          upstream.send(msg)
        }
        pending.length = 0
      })
      clientWs.on('message', (data) => {
        const text = Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8')
        if (upstream.readyState === NodeWs.OPEN) {
          upstream.send(text)
        } else {
          pending.push(text)
        }
      })
      upstream.on('message', (data) => {
        if (clientWs.readyState === clientWs.OPEN) {
          const text = Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Array.isArray(data)
              ? Buffer.concat(data).toString('utf8')
              : Buffer.from(data).toString('utf8')
          clientWs.send(text)
        }
      })
      clientWs.on('close', () => {
        upstream.close()
      })
      upstream.on('close', () => {
        clientWs.close()
      })
    })
    const relayPort = await listenLoopback(originRelay)
    const core = new CoreInSuiteDesktop()
    setCoreWsUrl(core, `ws://127.0.0.1:${relayPort}${TREZOR_WS_ROUTE}`)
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
      Assert(ProtoFeatures, featuresRes.payload)
      assert.equal(featuresRes.payload.internal_model, 'T3T1')
      assert.equal(featuresRes.payload.label, 'Verify Trezor')
      assert.deepEqual(featuresRes.payload.capabilities, ['Capability_Bitcoin', 'Capability_Crypto'])

      const accountRes = await core.call({
        method: 'selectAccount',
        coin: 'btc',
        selectionType: 'single',
        addressSelection: 'fullAccount',
        accountType: ['normal', 'segwit', 'legacy'],
      })
      assert.equal(accountRes.success, true)
      Assert(SelectedAccountArraySchema, accountRes.payload)
      const [firstAccount] = accountRes.payload
      assert.ok(firstAccount !== undefined)
      assert.equal(firstAccount.path, "m/84'/0'/0'")
      assert.equal(firstAccount.xpub, reencodeVersion(SECONDARY_XPUB_84, VER_ZPUB))

      const pkRes = await core.call({
        method: 'getPublicKey',
        bundle: [{ path: "m/48'/0'/0'/2'", coin: 'btc' }],
      })
      assert.equal(pkRes.success, true)
      Assert(HDNodeResponseArraySchema, pkRes.payload)
      const [firstPk] = pkRes.payload
      assert.ok(firstPk !== undefined)
      assert.equal(firstPk.xpub, EMULATOR_SECONDARY.multisigXpub.toString())
      assert.equal(firstPk.xpubSegwit?.startsWith('zpub'), true)

      const signRes = await core.call({
        method: 'signMessage',
        path: "m/84'/0'/0'/0/0",
        message: 'contract test',
      })
      assert.equal(signRes.success, true)
      Assert(MessageSignature, signRes.payload)
      assert.equal(signRes.payload.address, 'bc1qtestaddress')
      assert.equal(bridge.suite.callLog().length, 4)
    } finally {
      await core.dispose()
      relayWss.close()
      await closeServers([originRelay, sentinel])
      await bridge.close()
    }
  })

  it('cancels an in-flight CoreInSuiteDesktop call by application callId distinct from transport id', async () => {
    const sentinel = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    const sentinelPort = await listenLoopback(sentinel)
    let releaseCall: () => void = () => {}
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const { api, cancelCalls } = makeFakeTrezorApi('secondary', {
      signMessage: async () => {
        markStarted()
        await new Promise<void>((resolve) => {
          releaseCall = resolve
        })
        throw new TrezorAgentError(500, 'Action cancelled by user', 'Failure_ActionCancelled')
      },
    })
    const bridge = await startTrezorBridge({
      target: `http://127.0.0.1:${sentinelPort}`,
      agentUrl: 'http://127.0.0.1:1',
      agentToken: 'unused',
      model: 'safe5',
      mode: 'auto',
      token: 'cancel-secret',
      shim: '',
      api,
      log: () => {},
    })
    const { WebSocket: NodeWs, WebSocketServer } = await import('ws')
    const originRelay = createServer()
    const relayWss = new WebSocketServer({ server: originRelay, path: TREZOR_WS_ROUTE })
    relayWss.on('connection', (clientWs) => {
      const upstream = new NodeWs(`ws://127.0.0.1:${bridge.drivePort}${TREZOR_WS_ROUTE}`, {
        headers: { origin: `http://127.0.0.1:${bridge.drivePort}` },
      })
      const pending: string[] = []
      upstream.on('open', () => {
        for (const msg of pending) {
          upstream.send(msg)
        }
        pending.length = 0
      })
      clientWs.on('message', (data) => {
        const text = Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8')
        if (upstream.readyState === NodeWs.OPEN) {
          upstream.send(text)
        } else {
          pending.push(text)
        }
      })
      upstream.on('message', (data) => {
        if (clientWs.readyState === clientWs.OPEN) {
          const text = Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Array.isArray(data)
              ? Buffer.concat(data).toString('utf8')
              : Buffer.from(data).toString('utf8')
          clientWs.send(text)
        }
      })
      clientWs.on('close', () => {
        upstream.close()
      })
      upstream.on('close', () => {
        clientWs.close()
      })
    })
    const relayPort = await listenLoopback(originRelay)
    const core = new CoreInSuiteDesktop()
    setCoreWsUrl(core, `ws://127.0.0.1:${relayPort}${TREZOR_WS_ROUTE}`)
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
      const callP = core.call({
        method: 'signMessage',
        path: "m/84'/0'/0'/0/0",
        message: 'cancel-by-app-call-id',
        callId: 'app-call-42',
      })
      await started
      core.cancel({ callId: 'wrong-app-id' })
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40)
      })
      assert.equal(cancelCalls(), 0)
      core.cancel({ callId: 'app-call-42' })
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40)
      })
      assert.equal(cancelCalls(), 1)
      releaseCall()
      const res = await callP
      assert.equal(res.success, false)
      assert.equal(res.error.code, 'Method_Cancel')
    } finally {
      await core.dispose()
      relayWss.close()
      await closeServers([originRelay, sentinel])
      await bridge.close()
    }
  })

  it('enforces all fault modes, disconnect/replug, and quarantine on cancel failure', async () => {
    const { api } = makeFakeTrezorApi('secondary')
    const suite = createTrezorSuite({ api, mode: () => 'auto' })
    type SuiteCallPayload =
      | { method: 'getFeatures' }
      | { method: 'selectAccount'; coin: string }
      | { method: 'signMessage'; path: string; message: string }
    const call = async (id: string, payload: SuiteCallPayload): Promise<SuiteReply | null> =>
      suite.handleMessage(JSON.stringify({ id, type: CORE_CALL, payload }), 's1')

    assert.equal(suite.setFault('suite-cancel').ok, true)
    assert.equal((await call('f1', { method: 'getFeatures' }))?.error?.code, 'Method_Cancel')

    assert.equal(suite.setFault('suite-deny').ok, true)
    assert.equal((await call('f2', { method: 'getFeatures' }))?.error?.code, 'Method_PermissionsNotGranted')

    assert.equal(suite.setFault('suite-down').ok, true)
    const down = await call('f3', { method: 'getFeatures' })
    assert.ok(down?.error !== undefined)
    assert.equal(down.error.code, 'Handshake_Error')
    assert.equal(down.error.message, 'popup-blocked')

    assert.equal(suite.setFault('bad-sig').ok, true)
    const badSig = await call('f4', { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'hello' })
    assert.ok(badSig !== null)
    assert.equal(badSig.success, true)
    const badSigPayload = parseUnknown(z.object({ signature: z.string() }), badSig.payload)
    assert.ok(badSigPayload.isOk())
    assert.notEqual(badSigPayload.unwrap().signature, Buffer.from('sig').toString('base64'))

    assert.equal(suite.setFault('no-xpub').ok, true)
    const noXpub = await call('f5', { method: 'selectAccount', coin: 'btc' })
    const noXpubPayload = parseUnknown(
      z.array(z.object({ xpub: z.string().optional(), path: z.string() })),
      noXpub?.payload,
    )
    assert.ok(noXpubPayload.isOk())
    const noXpubAccount = noXpubPayload.unwrap()[0]
    assert.ok(noXpubAccount !== undefined)
    assert.equal(noXpubAccount.xpub, undefined)
    assert.equal('xpub' in noXpubAccount, false)

    assert.equal(suite.setFault('missing-path').ok, true)
    const missingPath = await call('f6', { method: 'selectAccount', coin: 'btc' })
    const missingPathPayload = parseUnknown(
      z.array(z.object({ xpub: z.string(), path: z.string() })),
      missingPath?.payload,
    )
    assert.ok(missingPathPayload.isOk())
    assert.equal(missingPathPayload.unwrap()[0]?.path, '')

    assert.equal(suite.setFault('invalid-path').ok, true)
    const invalidPath = await call('f7', { method: 'selectAccount', coin: 'btc' })
    const invalidPathPayload = parseUnknown(
      z.array(z.object({ xpub: z.string(), path: z.string() })),
      invalidPath?.payload,
    )
    assert.ok(invalidPathPayload.isOk())
    assert.equal(invalidPathPayload.unwrap()[0]?.path, 'not/a/valid/path')

    assert.equal(suite.setFault('ok').ok, true)
    await suite.disconnect()
    assert.equal(suite.attached(), false)
    assert.equal((await call('f8', { method: 'getFeatures' }))?.error?.code, 'Device_Disconnect')

    assert.equal(suite.setFault('ok').ok, true)
    assert.equal(suite.attached(), true)
    assert.equal((await call('f9', { method: 'getFeatures' }))?.success, true)

    const release = {
      sign: (): void => {},
    }
    const stuckApi: TrezorAgentApi = {
      ...api,
      signMessage: async () =>
        new Promise((_resolve, reject) => {
          release.sign = () => {
            reject(new Error('aborted after disconnect'))
          }
        }),
      cancel: async () => {
        throw new Error('device stayed stuck on cancel')
      },
    }
    const stuckSuite = createTrezorSuite({ api: stuckApi, mode: () => 'manual' })
    const inFlight = stuckSuite.handleMessage(
      JSON.stringify({
        id: 'f10-sign',
        type: CORE_CALL,
        payload: { method: 'signMessage', path: "m/84'/0'/0'/0/0", message: 'hello' },
      }),
      's1',
    )
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20)
    })
    await stuckSuite.disconnect()
    release.sign()
    await inFlight
    assert.equal(stuckSuite.quarantine()?.reason, 'cancel-failed')
    const refused = stuckSuite.setFault('ok')
    assert.equal(refused.ok, false)
    assert.equal(refused.status, 409)
    const afterQuarantine = await stuckSuite.handleMessage(
      JSON.stringify({ id: 'f10', type: CORE_CALL, payload: { method: 'getFeatures' } }),
      's1',
    )
    assert.equal(afterQuarantine?.success, false)
  })
})
