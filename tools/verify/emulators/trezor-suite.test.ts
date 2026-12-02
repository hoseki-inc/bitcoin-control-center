import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { CORE_CALL, CORE_CALL_CANCEL, POPUP } from '@trezor/connect-common'
import { HDNodeResponse } from '@trezor/connect-common/lib/types/api/account/getPublicKey.js'
import { SelectedAccount } from '@trezor/connect-common/lib/types/api/selectAccount.js'
import { CoreInSuiteDesktop } from '@trezor/connect-web/lib/impl/core-in-suite-desktop.js'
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
import { createTrezorSuite } from './trezor-suite'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const BASE58_MAP = new Map<string, number>(Array.from(BASE58_ALPHABET, (ch, idx) => [ch, idx]))
const VER_YPUB = Buffer.from([0x04, 0x9d, 0x7c, 0xb2])
const VER_ZPUB = Buffer.from([0x04, 0xb2, 0x47, 0x46])

function reencodeVersion(encoded: string, version: Buffer): string {
  let value = 0n
  for (const ch of encoded) {
    const digit = BASE58_MAP.get(ch)
    assert.ok(digit !== undefined)
    value = value * 58n + BigInt(digit)
  }
  const bytes: number[] = []
  while (value > 0n) {
    bytes.push(Number(value & 0xffn))
    value >>= 8n
  }
  bytes.reverse()
  let zeros = 0
  for (const ch of encoded) {
    if (ch === '1') {
      zeros += 1
    } else {
      break
    }
  }
  const raw = Buffer.concat([Buffer.alloc(zeros), Buffer.from(bytes)])
  const payload = Buffer.concat([version, raw.subarray(4, 78)])
  const checksum = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest().subarray(0, 4)
  const full = Buffer.concat([payload, checksum])
  let out = 0n
  for (const b of full) {
    out = (out << 8n) | BigInt(b)
  }
  const chars: string[] = []
  while (out > 0n) {
    chars.push(BASE58_ALPHABET[Number(out % 58n)] ?? '')
    out /= 58n
  }
  for (const b of full) {
    if (b === 0) {
      chars.push('1')
    } else {
      break
    }
  }
  return chars.reverse().join('')
}

const JsonSchemaNodeSchema: z.ZodType<JsonSchemaNode> = z.lazy(() =>
  z.object({
    type: z.string().optional(),
    const: z.union([z.string(), z.number(), z.boolean()]).optional(),
    required: z.array(z.string()).optional(),
    properties: z.record(z.string(), JsonSchemaNodeSchema).optional(),
    items: JsonSchemaNodeSchema.optional(),
    allOf: z.array(JsonSchemaNodeSchema).optional(),
    anyOf: z.array(JsonSchemaNodeSchema).optional(),
  }),
)

interface JsonSchemaNode {
  type?: string
  const?: string | number | boolean
  required?: string[]
  properties?: Record<string, JsonSchemaNode>
  items?: JsonSchemaNode
  allOf?: JsonSchemaNode[]
  anyOf?: JsonSchemaNode[]
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
)

const JsonRecordSchema = z.record(z.string(), JsonValueSchema)

function validateTypeBoxSchema(schemaRaw: JsonSchemaNode, value: JsonValue, path = '$'): string[] {
  const parsedSchema = parseUnknown(JsonSchemaNodeSchema, schemaRaw)
  if (parsedSchema.isErr()) {
    return [`${path}: unreadable schema (${parsedSchema.unwrapErr().message})`]
  }
  const schema = parsedSchema.unwrap()
  const errors: string[] = []
  if (schema.allOf !== undefined) {
    for (const branch of schema.allOf) {
      errors.push(...validateTypeBoxSchema(branch, value, path))
    }
    return errors
  }
  if (schema.anyOf !== undefined) {
    const anyOk = schema.anyOf.some((branch) => validateTypeBoxSchema(branch, value, path).length === 0)
    if (!anyOk) {
      errors.push(`${path}: did not match anyOf`)
    }
    return errors
  }
  if (schema.const !== undefined && value !== schema.const) {
    return [`${path}: expected const ${String(schema.const)}, got ${JSON.stringify(value)}`]
  }
  if (schema.type === 'string' && parseUnknown(z.string(), value).isErr()) {
    return [`${path}: expected string`]
  }
  if (schema.type === 'number' && parseUnknown(z.number(), value).isErr()) {
    return [`${path}: expected number`]
  }
  if (schema.type === 'boolean' && parseUnknown(z.boolean(), value).isErr()) {
    return [`${path}: expected boolean`]
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      return [`${path}: expected array`]
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i += 1) {
        const elem = value[i]
        if (elem !== undefined) {
          errors.push(...validateTypeBoxSchema(schema.items, elem, `${path}[${i}]`))
        }
      }
    }
    return errors
  }
  if (schema.type === 'object') {
    const obj = parseUnknown(JsonRecordSchema, value)
    if (obj.isErr()) {
      return [`${path}: expected object`]
    }
    const rec = obj.unwrap()
    for (const reqKey of schema.required ?? []) {
      if (!(reqKey in rec)) {
        errors.push(`${path}.${reqKey}: missing required property`)
      }
    }
    for (const [propKey, propSchema] of Object.entries(schema.properties ?? {})) {
      const propVal = rec[propKey]
      if (propVal !== undefined) {
        errors.push(...validateTypeBoxSchema(propSchema, propVal, `${path}.${propKey}`))
      }
    }
  }
  return errors
}

const FeaturesSchema = z.object({
  vendor: z.string(),
  major_version: z.number().int(),
  minor_version: z.number().int(),
  patch_version: z.number().int(),
  device_id: z.string(),
  label: z.string(),
  initialized: z.boolean(),
  model: z.string(),
  internal_model: z.string(),
})

const MessageSignatureSchema = z.object({
  address: z.string(),
  signature: z.string(),
})

const HDNodeOutSchema = z.object({
  serializedPath: z.string(),
  xpub: z.string(),
  xpubSegwit: z.string().optional(),
  displayablePublicKey: z.string(),
  descriptor: z.string().optional(),
})

const SelectedAccountListSchema = z.array(
  z.object({ symbol: z.string(), path: z.string(), xpub: z.string(), accountType: z.string() }),
)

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

function setCoreWsUrl(core: CoreInSuiteDesktop, url: string): void {
  const wsDesc = Object.getOwnPropertyDescriptor(core, 'ws')
  const wsVal = parseUnknown(z.object({}).passthrough(), wsDesc?.value)
  if (wsVal.isErr()) {
    throw new Error('CoreInSuiteDesktop missing ws client')
  }
  const optsDesc = Object.getOwnPropertyDescriptor(wsVal.unwrap(), 'options')
  const optsVal = parseUnknown(z.object({ url: z.string() }).passthrough(), optsDesc?.value)
  if (optsVal.isErr()) {
    throw new Error('CoreInSuiteDesktop ws client missing options.url')
  }
  Object.defineProperty(optsDesc?.value, 'url', { value: url, writable: true, enumerable: true, configurable: true })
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
    assert.equal(first.error?.code, 'Failure_ActionCancelled')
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
    const parsedAccounts = parseUnknown(SelectedAccountListSchema, picked.payload)
    if (parsedAccounts.isErr()) {
      throw parsedAccounts.unwrapErr()
    }
    const [account] = parsedAccounts.unwrap()
    assert.ok(account !== undefined)
    assert.deepEqual(validateTypeBoxSchema(SelectedAccount, account), [])
    assert.equal(account.path, "m/49'/0'/0'")
    assert.equal(account.xpub, EMULATOR_SECONDARY.accounts.nestedSegwit.xpub.toString())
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

  // PLAN §2.6 fixture calibration: Trezor published vectors (`all all ... all` secondary and `abandon ... about` primary)
  // and pinned Suite Desktop `selectAccount` payload contract (`packages/connect-common@10.0.1` SelectedAccount +
  // `packages/connect-core/e2e/__fixtures__/getPublicKeyBip48.ts` at trezor-suite commit 2ee7bd06).
  it('calibrates getPublicKey HDNodeResponse against connect-common TypeBox schema and §2.6 vectors', async () => {
    for (const seed of ['secondary', 'primary'] as const) {
      const seedSpec = seed === 'primary' ? EMULATOR_PRIMARY : EMULATOR_SECONDARY
      const { api } = makeFakeTrezorApi(seed)
      const suite = createTrezorSuite({ api, mode: () => 'auto' })

      const bundleReply = await suite.handleMessage(
        JSON.stringify({
          id: `vec-${seed}`,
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
      assert.ok(bundleReply !== null)
      assert.equal(bundleReply.success, true)
      const rawItemsRes = parseUnknown(z.array(JsonValueSchema), bundleReply.payload)
      if (rawItemsRes.isErr()) {
        throw rawItemsRes.unwrapErr()
      }
      for (const rawItem of rawItemsRes.unwrap()) {
        assert.deepEqual(validateTypeBoxSchema(HDNodeResponse, rawItem), [])
      }
      const parsed = parseUnknown(z.array(HDNodeOutSchema), bundleReply.payload)
      if (parsed.isErr()) {
        throw parsed.unwrapErr()
      }
      const items = parsed.unwrap()
      assert.equal(items.length, 4)
      for (const item of items) {
        assert.equal(item.xpub.startsWith('xpub'), true)
        assert.equal('descriptor' in item, false)
      }
      const [legacy, nested, nativeSegwit, bip48] = items
      assert.ok(legacy !== undefined && nested !== undefined && nativeSegwit !== undefined && bip48 !== undefined)
      assert.equal(legacy.xpub, seedSpec.accounts.legacy.xpub.toString())
      assert.equal(legacy.xpubSegwit, undefined)
      assert.equal(nested.xpub, seedSpec.accounts.nestedSegwit.xpub.toString())
      assert.equal(nested.xpubSegwit?.startsWith('ypub'), true)
      assert.equal(nested.displayablePublicKey, nested.xpubSegwit)
      assert.equal(nativeSegwit.xpub, seedSpec.accounts.nativeSegwit.xpub.toString())
      assert.equal(nativeSegwit.xpubSegwit?.startsWith('zpub'), true)
      assert.equal(nativeSegwit.displayablePublicKey, nativeSegwit.xpubSegwit)
      assert.equal(bip48.xpub, seedSpec.multisigXpub.toString())
      assert.equal(bip48.xpubSegwit?.startsWith('zpub'), true)
      assert.equal(bip48.displayablePublicKey, bip48.xpubSegwit)
    }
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
    const parsedSign = parseUnknown(MessageSignatureSchema, signReply.payload)
    assert.equal(parsedSign.isOk(), true)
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
      const parsedFeatures = parseUnknown(FeaturesSchema, featuresRes.payload)
      if (parsedFeatures.isErr()) {
        throw parsedFeatures.unwrapErr()
      }
      assert.equal(parsedFeatures.unwrap().internal_model, 'T3T1')
      assert.equal(parsedFeatures.unwrap().label, 'Verify Trezor')

      const accountRes = await core.call({
        method: 'selectAccount',
        coin: 'btc',
        selectionType: 'single',
        addressSelection: 'fullAccount',
        accountType: ['normal', 'segwit', 'legacy'],
      })
      assert.equal(accountRes.success, true)
      const parsedAccounts = parseUnknown(SelectedAccountListSchema, accountRes.payload)
      if (parsedAccounts.isErr()) {
        throw parsedAccounts.unwrapErr()
      }
      const [firstAccount] = parsedAccounts.unwrap()
      assert.ok(firstAccount !== undefined)
      assert.deepEqual(validateTypeBoxSchema(SelectedAccount, firstAccount), [])
      assert.equal(firstAccount.path, "m/84'/0'/0'")
      assert.equal(firstAccount.xpub, EMULATOR_SECONDARY.accounts.nativeSegwit.xpub.toString())

      const pkRes = await core.call({
        method: 'getPublicKey',
        bundle: [{ path: "m/48'/0'/0'/2'", coin: 'btc' }],
      })
      assert.equal(pkRes.success, true)
      const rawPk = parseUnknown(z.array(JsonValueSchema), pkRes.payload)
      if (rawPk.isErr()) {
        throw rawPk.unwrapErr()
      }
      const [firstRawPk] = rawPk.unwrap()
      assert.ok(firstRawPk !== undefined)
      assert.deepEqual(validateTypeBoxSchema(HDNodeResponse, firstRawPk), [])
      const parsedPk = parseUnknown(z.array(HDNodeOutSchema), pkRes.payload)
      if (parsedPk.isErr()) {
        throw parsedPk.unwrapErr()
      }
      const [firstPk] = parsedPk.unwrap()
      assert.ok(firstPk !== undefined)
      assert.equal(firstPk.xpub, EMULATOR_SECONDARY.multisigXpub.toString())
      assert.equal(firstPk.xpubSegwit?.startsWith('zpub'), true)

      const signRes = await core.call({
        method: 'signMessage',
        path: "m/84'/0'/0'/0/0",
        message: 'contract test',
      })
      assert.equal(signRes.success, true)
      const parsedSigned = parseUnknown(MessageSignatureSchema, signRes.payload)
      if (parsedSigned.isErr()) {
        throw parsedSigned.unwrapErr()
      }
      assert.equal(parsedSigned.unwrap().address, 'bc1qtestaddress')
      assert.equal(bridge.suite.callLog().length, 4)
    } finally {
      await core.dispose()
      relayWss.close()
      await closeServers([originRelay, sentinel])
      await bridge.close()
    }
  })
})
