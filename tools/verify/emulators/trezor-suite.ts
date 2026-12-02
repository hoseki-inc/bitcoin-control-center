import { createHash } from 'node:crypto'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { CORE_CALL, CORE_CALL_CANCEL, ERRORS, POPUP, getSerializedPath, validatePath } from '@trezor/connect-common'
import { getScriptType } from '@trezor/connect-common/lib/utils/pathUtils.js'
import { z } from 'zod'
import type { BridgeMode } from './ledger-bridge'
import { type TrezorAgentApi, TrezorAgentError, type TrezorFeatures } from './trezor-driver'

export const TREZOR_PICK_ACCOUNT_TYPES = ['normal', 'segwit', 'legacy'] as const
export type TrezorPickAccountType = (typeof TREZOR_PICK_ACCOUNT_TYPES)[number]

export type TrezorPickDecision =
  | { cancel: true }
  | { cancel?: false; accountType: TrezorPickAccountType; index?: number }

export interface SuiteCallLogEntry {
  id: string
  method: string
  startedAt: string
  finishedAt: string | null
  success: boolean | null
  errorCode?: string
}

export interface SuiteReply {
  id: string
  type?: string
  success?: boolean
  payload?: unknown
  device?: {
    id: string
    label: string | null
    model: string | null
    internalModel: string | null
  }
  error?: {
    code?: string
    message: string
  }
}

export interface TrezorSuiteOptions {
  api: TrezorAgentApi
  mode: () => BridgeMode
  onPromptCallStart?: (method: string) => void
  onPromptCallEnd?: (method: string) => void
  log?: (line: string) => void
}

export interface TrezorSuite {
  handleMessage: (raw: string, socketId: string) => Promise<SuiteReply | null>
  handleDisconnect: (socketId: string) => Promise<void>
  submitPick: (decision: TrezorPickDecision) => { ok: true } | { ok: false; detail: string }
  awaitingPick: () => boolean
  inFlightMethod: () => string | null
  callLog: () => readonly SuiteCallLogEntry[]
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const BASE58_MAP = new Map<string, number>(Array.from(BASE58_ALPHABET, (ch, idx) => [ch, idx]))
const XPUB_VERSION_PLAIN = Buffer.from([0x04, 0x88, 0xb2, 0x1e])
const XPUB_VERSION_YPUB = Buffer.from([0x04, 0x9d, 0x7c, 0xb2])
const XPUB_VERSION_ZPUB = Buffer.from([0x04, 0xb2, 0x47, 0x46])

function decodeBase58Check(encoded: string): Buffer | null {
  if (encoded.length === 0) {
    return null
  }
  let value = 0n
  for (const ch of encoded) {
    const digit = BASE58_MAP.get(ch)
    if (digit === undefined) {
      return null
    }
    value = value * 58n + BigInt(digit)
  }
  const bytes: number[] = []
  while (value > 0n) {
    bytes.push(Number(value & 0xffn))
    value >>= 8n
  }
  bytes.reverse()
  let leadingZeros = 0
  for (const ch of encoded) {
    if (ch === '1') {
      leadingZeros += 1
    } else {
      break
    }
  }
  const raw = Buffer.concat([Buffer.alloc(leadingZeros), Buffer.from(bytes)])
  if (raw.length !== 82) {
    return null
  }
  const payload = raw.subarray(0, 78)
  const checksum = raw.subarray(78)
  const expected = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest().subarray(0, 4)
  return checksum.equals(expected) ? payload : null
}

function encodeBase58Check(payload: Buffer): string {
  const checksum = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest().subarray(0, 4)
  const raw = Buffer.concat([payload, checksum])
  let value = 0n
  for (const byte of raw) {
    value = (value << 8n) | BigInt(byte)
  }
  const chars: string[] = []
  while (value > 0n) {
    chars.push(BASE58_ALPHABET[Number(value % 58n)] ?? '')
    value /= 58n
  }
  for (const byte of raw) {
    if (byte === 0) {
      chars.push('1')
    } else {
      break
    }
  }
  return chars.reverse().join('')
}

function reencodeXpub(encoded: string, version: Buffer): string {
  const payload = decodeBase58Check(encoded)
  if (payload === null) {
    return encoded
  }
  return encodeBase58Check(Buffer.concat([version, payload.subarray(4)]))
}

interface FormattedConnectXpubs {
  xpub: string
  xpubSegwit?: string
  displayablePublicKey: string
}

function formatConnectXpubs(firmwareXpub: string, scriptType: string, ignoreXpubMagic: boolean): FormattedConnectXpubs {
  const plainXpub = reencodeXpub(firmwareXpub, XPUB_VERSION_PLAIN)
  if (ignoreXpubMagic) {
    return { xpub: plainXpub, displayablePublicKey: plainXpub }
  }
  if (scriptType === 'SPENDWITNESS') {
    const segwit = reencodeXpub(firmwareXpub, XPUB_VERSION_ZPUB)
    return { xpub: plainXpub, xpubSegwit: segwit, displayablePublicKey: segwit }
  }
  if (scriptType === 'SPENDP2SHWITNESS') {
    const segwit = reencodeXpub(firmwareXpub, XPUB_VERSION_YPUB)
    return { xpub: plainXpub, xpubSegwit: segwit, displayablePublicKey: segwit }
  }
  return { xpub: plainXpub, displayablePublicKey: plainXpub }
}

const CancelPayloadSchema = z
  .object({
    callId: z
      .union([z.string(), z.number()])
      .transform((v) => String(v))
      .optional(),
  })
  .passthrough()

const WireMessageSchema = z.object({
  id: z.union([z.string(), z.number()]).transform((v) => String(v)),
  type: z.string(),
  payload: z.unknown().optional(),
})

const CallPayloadSchema = z
  .object({
    method: z.string(),
  })
  .passthrough()

const PublicKeyBundleItemSchema = z
  .object({
    path: z.union([z.string(), z.array(z.number().int())]),
    coin: z.string().optional(),
    showOnTrezor: z.boolean().optional(),
    ignoreXpubMagic: z.boolean().optional(),
  })
  .passthrough()

const GetPublicKeyParamsSchema = z
  .object({
    method: z.literal('getPublicKey'),
    bundle: z.array(PublicKeyBundleItemSchema).optional(),
    path: z.union([z.string(), z.array(z.number().int())]).optional(),
    coin: z.string().optional(),
    showOnTrezor: z.boolean().optional(),
    ignoreXpubMagic: z.boolean().optional(),
  })
  .passthrough()

const SignMessageParamsSchema = z
  .object({
    method: z.literal('signMessage'),
    path: z.union([z.string(), z.array(z.number().int())]),
    message: z.string(),
    coin: z.string().optional(),
    noScriptType: z.boolean().optional(),
  })
  .passthrough()

const SelectAccountParamsSchema = z
  .object({
    method: z.literal('selectAccount'),
    coin: z.string().optional(),
    accountType: z.array(z.union([z.string(), z.object({ bip43Path: z.string(), label: z.string() })])).optional(),
  })
  .passthrough()

type AgentScriptType = 'SPENDADDRESS' | 'SPENDMULTISIG' | 'SPENDWITNESS' | 'SPENDP2SHWITNESS' | 'SPENDTAPROOT'

const ACCOUNT_TYPE_SPEC: Readonly<Record<TrezorPickAccountType, { purpose: number; scriptType: AgentScriptType }>> = {
  normal: { purpose: 84, scriptType: 'SPENDWITNESS' },
  segwit: { purpose: 49, scriptType: 'SPENDP2SHWITNESS' },
  legacy: { purpose: 44, scriptType: 'SPENDADDRESS' },
}

function toCoinName(coin: string | undefined): string {
  if (coin === undefined || coin === '' || coin.toLowerCase() === 'btc' || coin.toLowerCase() === 'bitcoin') {
    return 'Bitcoin'
  }
  return coin
}

function toAgentScriptType(path: number[]): AgentScriptType {
  const resolved = getScriptType(path)
  if (
    resolved === 'SPENDADDRESS' ||
    resolved === 'SPENDMULTISIG' ||
    resolved === 'SPENDWITNESS' ||
    resolved === 'SPENDP2SHWITNESS' ||
    resolved === 'SPENDTAPROOT'
  ) {
    return resolved
  }
  return 'SPENDADDRESS'
}

interface SerializedConnectError {
  code?: string
  message: string
}

function serializeConnectError(err: Error): SerializedConnectError {
  if (err instanceof TrezorAgentError) {
    return err.code !== undefined ? { code: err.code, message: err.message } : { message: err.message }
  }
  const serialized = ERRORS.serializeError(err)
  return { code: serialized.code, message: serialized.message }
}

function deviceMetaFromFeatures(features: TrezorFeatures): SuiteReply['device'] {
  return {
    id: features.device_id ?? 'verify-trezor',
    label: features.label ?? null,
    model: features.model ?? null,
    internalModel: features.internal_model ?? null,
  }
}

export function createTrezorSuite(options: TrezorSuiteOptions): TrezorSuite {
  const { api, mode } = options
  const log = options.log ?? (() => {})
  const logEntries: SuiteCallLogEntry[] = []

  let activeCall: {
    id: string
    method: string
    socketId: string
    cancelled: boolean
    reachedDevice: boolean
  } | null = null

  let pendingPickResolver: ((decision: TrezorPickDecision) => void) | null = null
  let cachedDeviceMeta: SuiteReply['device']

  const ensureDeviceMeta = async (): Promise<SuiteReply['device']> => {
    if (cachedDeviceMeta !== undefined) {
      return cachedDeviceMeta
    }
    try {
      cachedDeviceMeta = deviceMetaFromFeatures(await api.features())
    } catch {
      cachedDeviceMeta = { id: 'verify-trezor', label: null, model: null, internalModel: null }
    }
    return cachedDeviceMeta
  }

  const cancelActiveCall = async (): Promise<void> => {
    if (activeCall === null || activeCall.cancelled) {
      return
    }
    activeCall.cancelled = true
    const reachedDevice = activeCall.reachedDevice
    if (pendingPickResolver !== null) {
      const resolve = pendingPickResolver
      pendingPickResolver = null
      resolve({ cancel: true })
    }
    if (!reachedDevice) {
      return
    }
    try {
      await api.cancel()
    } catch (error) {
      log(`suite cancel device error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const waitForPick = async (): Promise<TrezorPickDecision> => {
    if (mode() === 'auto') {
      return { accountType: 'normal', index: 0 }
    }
    return new Promise<TrezorPickDecision>((resolve) => {
      pendingPickResolver = resolve
    })
  }

  type RawCallPayload = z.infer<typeof CallPayloadSchema>
  interface MethodResult {
    payload: unknown
    device: SuiteReply['device']
  }

  const executeMethod = async (method: string, payload: RawCallPayload): Promise<MethodResult> => {
    if (method === 'getFeatures') {
      if (activeCall !== null) {
        activeCall.reachedDevice = true
      }
      const features = await api.features()
      const device = deviceMetaFromFeatures(features)
      cachedDeviceMeta = device
      return { payload: features, device }
    }

    if (method === 'selectAccount') {
      const parsed = parseUnknown(SelectAccountParamsSchema, payload)
      if (parsed.isErr()) {
        throw ERRORS.TypedError('Method_InvalidParameter', parsed.unwrapErr().message)
      }
      const coinName = toCoinName(parsed.unwrap().coin)
      const pick = await waitForPick()
      if (pick.cancel === true || activeCall?.cancelled === true) {
        throw ERRORS.TypedError('Method_Cancel', 'Account selection cancelled')
      }
      const accountType = pick.accountType
      const index = pick.index ?? 0
      if (!Number.isInteger(index) || index < 0) {
        throw ERRORS.TypedError('Method_InvalidParameter', `Invalid account index: ${String(index)}`)
      }
      const spec = ACCOUNT_TYPE_SPEC[accountType]
      const serializedPath = `m/${spec.purpose}'/0'/${index}'`
      if (activeCall !== null) {
        activeCall.reachedDevice = true
      }
      options.onPromptCallStart?.('selectAccount')
      try {
        const key = await api.publicKey({
          path: serializedPath,
          coin_name: coinName,
          script_type: spec.scriptType,
          show_display: true,
        })
        const formatted = formatConnectXpubs(key.xpub, spec.scriptType, false)
        const device = await ensureDeviceMeta()
        return {
          payload: [
            {
              symbol: 'btc',
              path: serializedPath,
              xpub: formatted.xpub,
              accountType,
            },
          ],
          device,
        }
      } finally {
        options.onPromptCallEnd?.('selectAccount')
      }
    }

    if (method === 'getPublicKey') {
      const parsed = parseUnknown(GetPublicKeyParamsSchema, payload)
      if (parsed.isErr()) {
        throw ERRORS.TypedError('Method_InvalidParameter', parsed.unwrapErr().message)
      }
      const params = parsed.unwrap()
      const singleItem =
        params.path !== undefined
          ? [
              {
                path: params.path,
                coin: params.coin,
                showOnTrezor: params.showOnTrezor,
                ignoreXpubMagic: params.ignoreXpubMagic,
              },
            ]
          : null
      const items = params.bundle ?? singleItem
      if (items === null) {
        throw ERRORS.TypedError('Method_InvalidParameter', 'getPublicKey requires path or bundle')
      }
      interface HdNodeOut {
        path: number[]
        serializedPath: string
        xpub: string
        xpubSegwit?: string
        displayablePublicKey: string
        chainCode: string
        childNum: number
        depth: number
        fingerprint: number
        publicKey: string
        descriptor?: string
      }
      const results: HdNodeOut[] = []
      const showsPrompt = items.some((item) => item.showOnTrezor === true)
      if (activeCall !== null) {
        activeCall.reachedDevice = true
      }
      if (showsPrompt) {
        options.onPromptCallStart?.('getPublicKey')
      }
      try {
        for (const item of items) {
          if (activeCall?.cancelled === true) {
            throw ERRORS.TypedError('Method_Cancel', 'Call cancelled')
          }
          const pathArray = validatePath(item.path)
          const serializedPath = getSerializedPath(pathArray)
          const scriptType = toAgentScriptType(pathArray)
          const ignoreMagic = item.ignoreXpubMagic === true
          const key = await api.publicKey({
            path: serializedPath,
            coin_name: toCoinName(item.coin ?? params.coin),
            script_type: scriptType,
            show_display: item.showOnTrezor === true,
            ignore_xpub_magic: ignoreMagic,
          })
          const formatted = formatConnectXpubs(key.xpub, scriptType, ignoreMagic)
          const out: HdNodeOut = {
            path: pathArray,
            serializedPath,
            xpub: formatted.xpub,
            displayablePublicKey: formatted.displayablePublicKey,
            chainCode: key.node.chain_code,
            childNum: key.node.child_num,
            depth: key.node.depth,
            fingerprint: key.node.fingerprint,
            publicKey: key.node.public_key,
          }
          if (formatted.xpubSegwit !== undefined) {
            out.xpubSegwit = formatted.xpubSegwit
          }
          if (key.descriptor !== undefined && key.descriptor !== null && key.descriptor.length > 0) {
            out.descriptor = key.descriptor
          }
          results.push(out)
        }
      } finally {
        if (showsPrompt) {
          options.onPromptCallEnd?.('getPublicKey')
        }
      }
      const device = await ensureDeviceMeta()
      return {
        payload: params.bundle !== undefined ? results : results[0],
        device,
      }
    }

    if (method === 'signMessage') {
      const parsed = parseUnknown(SignMessageParamsSchema, payload)
      if (parsed.isErr()) {
        throw ERRORS.TypedError('Method_InvalidParameter', parsed.unwrapErr().message)
      }
      const params = parsed.unwrap()
      const pathArray = validatePath(params.path)
      const serializedPath = getSerializedPath(pathArray)
      const scriptType = toAgentScriptType(pathArray)
      if (activeCall !== null) {
        activeCall.reachedDevice = true
      }
      options.onPromptCallStart?.('signMessage')
      try {
        const signed = await api.signMessage({
          path: serializedPath,
          message: params.message,
          coin_name: toCoinName(params.coin),
          script_type: scriptType,
          no_script_type: params.noScriptType === true,
        })
        const device = await ensureDeviceMeta()
        return {
          payload: {
            address: signed.address,
            signature: signed.signature,
          },
          device,
        }
      } finally {
        options.onPromptCallEnd?.('signMessage')
      }
    }

    // Never return Method_Unsupported: Connect falls back to Suite Web on Method_Unsupported.
    throw ERRORS.TypedError('Method_InvalidParameter', `Unknown Trezor verify method: ${method}`)
  }

  return {
    handleMessage: async (raw: string, socketId: string): Promise<SuiteReply | null> => {
      let decoded: unknown
      try {
        decoded = JSON.parse(raw)
      } catch {
        return null
      }
      const parsed = parseUnknown(WireMessageSchema, decoded)
      if (parsed.isErr()) {
        return null
      }
      const msg = parsed.unwrap()

      if (msg.type === 'ping') {
        return { id: msg.id, type: 'pong' }
      }
      if (msg.type === POPUP.HANDSHAKE) {
        return { id: msg.id, success: true }
      }
      if (msg.type === CORE_CALL_CANCEL) {
        const cancelParsed = msg.payload === undefined ? null : parseUnknown(CancelPayloadSchema, msg.payload)
        const targetCallId = cancelParsed?.isOk() === true ? cancelParsed.unwrap().callId : undefined
        if (activeCall?.socketId === socketId && (targetCallId === undefined || activeCall.id === targetCallId)) {
          await cancelActiveCall()
        }
        return { id: msg.id, success: true }
      }
      if (msg.type !== CORE_CALL) {
        return {
          id: msg.id,
          success: false,
          error: serializeConnectError(
            ERRORS.TypedError('Method_InvalidParameter', `Unexpected wire message: ${msg.type}`),
          ),
        }
      }

      const callParsed = parseUnknown(CallPayloadSchema, msg.payload)
      if (callParsed.isErr()) {
        return {
          id: msg.id,
          success: false,
          error: serializeConnectError(ERRORS.TypedError('Method_InvalidParameter', 'Missing method in iframe-call')),
        }
      }
      const callPayload = callParsed.unwrap()
      const { method } = callPayload

      if (activeCall !== null) {
        return {
          id: msg.id,
          success: false,
          error: serializeConnectError(
            ERRORS.TypedError('Device_CallInProgress', `Call ${activeCall.method} is already in progress`),
          ),
        }
      }

      const entry: SuiteCallLogEntry = {
        id: msg.id,
        method,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        success: null,
      }
      logEntries.push(entry)
      log(`suite call ${method} (id=${msg.id})`)
      activeCall = { id: msg.id, method, socketId, cancelled: false, reachedDevice: false }
      try {
        const result = await executeMethod(method, callPayload)
        if (activeCall.cancelled) {
          throw ERRORS.TypedError('Method_Cancel', 'Call cancelled')
        }
        entry.finishedAt = new Date().toISOString()
        entry.success = true
        return {
          id: msg.id,
          success: true,
          payload: result.payload,
          device: result.device,
        }
      } catch (err) {
        const error = serializeConnectError(err instanceof Error ? err : new Error(String(err)))
        entry.finishedAt = new Date().toISOString()
        entry.success = false
        if (error.code !== undefined) {
          entry.errorCode = error.code
        }
        log(`suite call ${method} failed (${error.code ?? 'error'}): ${error.message}`)
        return {
          id: msg.id,
          success: false,
          error,
        }
      } finally {
        if (activeCall.id === msg.id) {
          activeCall = null
        }
      }
    },

    handleDisconnect: async (socketId: string): Promise<void> => {
      if (activeCall?.socketId === socketId) {
        log(`suite socket ${socketId} closed during ${activeCall.method}; cancelling`)
        await cancelActiveCall()
      }
    },

    submitPick: (decision: TrezorPickDecision) => {
      if (pendingPickResolver === null) {
        return { ok: false, detail: 'no selectAccount pick is currently waiting' }
      }
      const resolve = pendingPickResolver
      pendingPickResolver = null
      resolve(decision)
      return { ok: true }
    },

    awaitingPick: () => pendingPickResolver !== null,
    inFlightMethod: () => activeCall?.method ?? null,
    callLog: () => logEntries,
  }
}
