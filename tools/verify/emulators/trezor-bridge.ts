import { randomBytes } from 'node:crypto'
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { WebSocketServer } from 'ws'
import { z } from 'zod'
import { type BridgeRecord, HELPER, type TrezorModel, wait } from '../run'
import {
  bundleBrowserShim,
  closeServers,
  injectScriptTag,
  isSameOriginLoopback,
  listenLoopback,
  loopbackHost,
  parseStrictJson,
  proxyToTarget,
  readBody,
  reply,
  startTokenControlServer,
} from './bridge-core'
import { TREZOR_SHIM_FILE, TREZOR_WS_ROUTE } from './connect-ws-shim'
import { BRIDGE_MODES, type BridgeMode } from './ledger-bridge'
import { type LoopbackSocks5Proxy, socks5HttpGet, startLoopbackSocks5Proxy } from './socks5-proxy'
import {
  TREZOR_BUTTONS,
  type TrezorAgentApi,
  type TrezorDriveOptions,
  type TrezorDriveOutcome,
  type TrezorPromptMethod,
  classifyTrezorScreen,
  driveTrezorPrompt,
  pressTrezorOnce,
  trezorAgentApi,
} from './trezor-driver'
import { TREZOR_FAULTS, TREZOR_QUARANTINE_REASONS, type TrezorFault } from './trezor-fault'
import { TREZOR_PICK_ACCOUNT_TYPES, type TrezorPickDecision, type TrezorSuite, createTrezorSuite } from './trezor-suite'

export { TREZOR_SHIM_FILE, TREZOR_WS_ROUTE }
export const TREZOR_PROXY_NONCE_ROUTE = '/__bcc_verify/proxy-nonce'
export const TREZOR_SUITE_WS_PATH = '/connect-ws'
const TREZOR_PROXY_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/
const AllowedOriginBodySchema = z.object({ origin: z.string().regex(TREZOR_PROXY_ORIGIN_RE) }).strict()
const ProxyNonceResponseSchema = z.object({ nonce: z.string().regex(/^[0-9a-f]{32}$/) })

const RESTART_HINT = `restart it with ${HELPER} emulator stop --device trezor, then ${HELPER} emulator start --device trezor --bridge`

const TrezorButtonBodySchema = z.object({ button: z.enum(TREZOR_BUTTONS).optional() }).strict()
const TrezorFaultBodySchema = z.object({ mode: z.enum(TREZOR_FAULTS) }).strict()
const TrezorPickBodySchema = z.union([
  z.object({ cancel: z.literal(true) }).strict(),
  z
    .object({
      cancel: z.literal(false).optional(),
      accountType: z.enum(TREZOR_PICK_ACCOUNT_TYPES),
      index: z.number().int().nonnegative().optional(),
    })
    .strict(),
])

const SuiteCallLogEntrySchema = z.object({
  id: z.string(),
  method: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  success: z.boolean().nullable(),
  errorCode: z.string().optional(),
})

const TrezorBridgeStatusSchema = z.object({
  model: z.string(),
  mode: z.enum(BRIDGE_MODES),
  inFlight: z.string().nullable(),
  awaitingPick: z.boolean(),
  calls: z.array(SuiteCallLogEntrySchema),
  fault: z.enum(TREZOR_FAULTS),
  attached: z.boolean(),
  generation: z.number(),
  quarantine: z
    .object({ generation: z.number(), reason: z.enum(TREZOR_QUARANTINE_REASONS), detail: z.string() })
    .nullable(),
})
export type TrezorBridgeStatus = z.infer<typeof TrezorBridgeStatusSchema>

const TrezorScreenSchema = z.object({
  kind: z.enum(['idle', 'review', 'confirm', 'unknown']),
  layoutType: z.string(),
  mainComponent: z.string(),
  components: z.array(z.string()),
  buttonRequestCode: z.string().nullable().optional(),
  texts: z.array(z.string()),
})

const TrezorDriveOutcomeSchema: z.ZodType<TrezorDriveOutcome> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('decided'),
    action: z.enum(['approve', 'reject']),
    steps: z.number(),
    ended: TrezorScreenSchema,
    trace: z.array(z.string()),
  }),
  z.object({
    kind: z.literal('stepped'),
    button: z.enum(TREZOR_BUTTONS),
    ended: TrezorScreenSchema,
    trace: z.array(z.string()),
  }),
  z.object({
    kind: z.literal('stopped'),
    detail: z.string(),
    ended: TrezorScreenSchema.nullable(),
    trace: z.array(z.string()),
    screenshot: z.string().nullable(),
  }),
])

export function injectTrezorShim(html: string): string {
  return injectScriptTag(html, TREZOR_SHIM_FILE, 'head-start')
}

export async function bundleTrezorShim(): Promise<string> {
  return bundleBrowserShim(
    "import { installConnectWsShim } from './connect-ws-shim'\ninstallConnectWsShim(globalThis)\n",
    'connect-ws-shim-entry.ts',
  )
}

export interface TrezorBridgeOptions {
  target: string
  agentUrl: string
  agentToken: string
  model: TrezorModel
  mode: BridgeMode
  token: string
  shim: string
  socksProxy?: boolean
  allowedOrigin?: string
  api?: TrezorAgentApi
  pollMs?: number
  driveOptions?: TrezorDriveOptions
  log?: (line: string) => void
}

export interface TrezorBridge {
  drivePort: number
  controlPort: number
  socksPort?: number
  proxyNonce?: string
  suite: TrezorSuite
  mode: () => BridgeMode
  close: () => Promise<void>
}

export async function startTrezorBridge(options: TrezorBridgeOptions): Promise<TrezorBridge> {
  const log = options.log ?? console.log
  const api = options.api ?? trezorAgentApi(options.agentUrl, options.agentToken)
  const { model } = options
  const pollMs = options.pollMs ?? 150
  const target = new URL(options.target)
  let latchedManual = options.mode === 'manual'
  const state = { closed: false }
  const manualInFlight = new Set<symbol>()
  let promptCallsInFlight = 0
  let promptCallSeq = 0
  let watcherRunning = false
  let autoStoppedForSeq = 0
  const currentMode = (): BridgeMode => (latchedManual || manualInFlight.size > 0 ? 'manual' : 'auto')
  const reportedMode = (): BridgeMode => (latchedManual ? 'manual' : 'auto')

  let driving: Promise<unknown> = Promise.resolve()
  const drive = async <T>(fn: () => Promise<T>): Promise<T> => {
    const run = driving.then(fn, fn)
    driving = run.catch(() => undefined)
    return run
  }

  const watchAutoApprove = async (): Promise<void> => {
    if (watcherRunning) {
      return
    }
    watcherRunning = true
    try {
      while (!state.closed && promptCallsInFlight > 0) {
        const callSeq = promptCallSeq
        if (currentMode() === 'auto' && autoStoppedForSeq !== callSeq) {
          await drive(async () => {
            if (
              state.closed ||
              promptCallsInFlight === 0 ||
              promptCallSeq !== callSeq ||
              currentMode() !== 'auto' ||
              autoStoppedForSeq === callSeq
            ) {
              return
            }
            const screen = await api.screen().catch(() => null)
            if (
              screen === null ||
              promptCallsInFlight === 0 ||
              promptCallSeq !== callSeq ||
              currentMode() !== 'auto' ||
              autoStoppedForSeq === callSeq
            ) {
              return
            }
            const classified = classifyTrezorScreen(screen)
            if (classified.kind === 'review' || classified.kind === 'confirm') {
              try {
                const yieldState = { toManual: false }
                const outcome = await driveTrezorPrompt(api, 'approve', {
                  ...options.driveOptions,
                  expectedMethod: expectedPromptMethod(),
                  shouldContinue: () => {
                    if (
                      manualInFlight.size > 0 &&
                      !latchedManual &&
                      !state.closed &&
                      promptCallSeq === callSeq &&
                      promptCallsInFlight > 0 &&
                      autoStoppedForSeq !== callSeq
                    ) {
                      yieldState.toManual = true
                      return false
                    }
                    return (
                      !state.closed &&
                      currentMode() === 'auto' &&
                      promptCallSeq === callSeq &&
                      promptCallsInFlight > 0 &&
                      autoStoppedForSeq !== callSeq
                    )
                  },
                })
                if (outcome.kind === 'stopped' && !yieldState.toManual) {
                  autoStoppedForSeq = callSeq
                  if (
                    outcome.ended !== null &&
                    (outcome.ended.kind === 'unknown' || outcome.detail.startsWith('unexpected Trezor screen'))
                  ) {
                    suite.quarantineUnknownScreen(outcome.detail)
                  }
                }
                const summary =
                  outcome.kind === 'decided' ? 'ok' : outcome.kind === 'stepped' ? 'stepped' : outcome.detail
                log(`auto-approved Trezor prompt: ${summary}`)
              } catch (error) {
                autoStoppedForSeq = callSeq
                log(`auto-approve Trezor prompt threw: ${error instanceof Error ? error.message : String(error)}`)
              }
            }
          })
        }
        await wait(pollMs)
      }
    } finally {
      watcherRunning = false
    }
  }

  const suite = createTrezorSuite({
    api,
    mode: reportedMode,
    onPromptCallStart: () => {
      promptCallSeq += 1
      promptCallsInFlight += 1
      void watchAutoApprove()
    },
    onPromptCallEnd: () => {
      promptCallsInFlight = Math.max(0, promptCallsInFlight - 1)
    },
    log,
  })

  const expectedPromptMethod = (): TrezorPromptMethod | undefined => {
    const active = suite.inFlightMethod()
    return active === 'getPublicKey' || active === 'selectAccount' || active === 'signMessage' ? active : undefined
  }

  const statusPayload = (): TrezorBridgeStatus => ({
    model,
    mode: reportedMode(),
    inFlight: suite.inFlightMethod(),
    awaitingPick: suite.awaitingPick(),
    calls: [...suite.callLog()],
    fault: suite.fault(),
    attached: suite.attached(),
    generation: suite.generation(),
    quarantine: suite.quarantine(),
  })

  let allowedOrigin: string | null = options.allowedOrigin ?? null
  const proxyNonce = options.socksProxy === true ? randomBytes(16).toString('hex') : undefined
  let socksProxy: LoopbackSocks5Proxy | null = null

  let drivePort = 0
  const driveServer = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://bridge').pathname
    if (path === TREZOR_PROXY_NONCE_ROUTE && proxyNonce !== undefined) {
      const origin = req.headers.origin
      if (origin !== undefined && (allowedOrigin === null || origin !== allowedOrigin)) {
        reply(res, 403, 'cross-origin proxy probe is not allowed')
        return
      }
      const headers =
        origin !== undefined && allowedOrigin !== null && origin === allowedOrigin
          ? { 'content-type': 'application/json', 'access-control-allow-origin': allowedOrigin }
          : { 'content-type': 'application/json' }
      res.writeHead(200, headers)
      res.end(JSON.stringify({ nonce: proxyNonce }))
      return
    }
    if (path === TREZOR_SHIM_FILE) {
      if (loopbackHost(req, drivePort) === null) {
        reply(res, 403, 'cross-origin requests are not allowed')
        return
      }
      reply(res, 200, options.shim, 'text/javascript; charset=utf-8')
      return
    }
    proxyToTarget(target, req, res, injectTrezorShim, { strictHtml: true })
  })

  const wss = new WebSocketServer({ noServer: true })
  const activeSockets = new Set<string>()
  let socketSeq = 0
  wss.on('connection', (ws) => {
    socketSeq += 1
    const socketId = `trezor-ws-${socketSeq}`
    activeSockets.add(socketId)
    ws.on('message', (data) => {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8')
      void suite.handleMessage(text, socketId).then((response) => {
        if (response !== null && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(response))
        }
      })
    })
    ws.on('close', () => {
      activeSockets.delete(socketId)
      void suite.handleDisconnect(socketId)
    })
  })

  driveServer.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://bridge').pathname
    const webAllowed = path === TREZOR_WS_ROUTE && isSameOriginLoopback(req, drivePort)
    const proxyAllowed =
      socksProxy !== null &&
      path === TREZOR_SUITE_WS_PATH &&
      allowedOrigin !== null &&
      req.headers.origin === allowedOrigin
    if (!webAllowed && !proxyAllowed) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req)
    })
  })

  const controlRoute = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? '/', 'http://bridge').pathname
    if (path === '/status' && req.method === 'GET') {
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if (path === '/screenshot' && req.method === 'GET') {
      const png = await drive(async () => api.screenshot())
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(png)
      return
    }
    if (path === '/pick' && req.method === 'POST') {
      const parsed = parseStrictJson(TrezorPickBodySchema, await readBody(req))
      if (parsed === null) {
        reply(res, 400, 'expected {"accountType":"normal|segwit|legacy","index"?:0} or {"cancel":true}')
        return
      }
      const submitted = suite.submitPick(parsed)
      if (!submitted.ok) {
        reply(res, 409, submitted.detail)
        return
      }
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if (path === '/fault' && req.method === 'POST') {
      const parsed = parseStrictJson(TrezorFaultBodySchema, await readBody(req))
      if (parsed === null) {
        reply(res, 400, `expected {"mode":"${TREZOR_FAULTS.join('|')}"}`)
        return
      }
      const changed = suite.setFault(parsed.mode)
      if (!changed.ok) {
        reply(res, changed.status, changed.detail)
        return
      }
      log(`Trezor fault set to ${suite.fault()} (attached=${suite.attached()}, generation=${suite.generation()})`)
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if (path === '/disconnect' && req.method === 'POST') {
      const disconnected = await suite.disconnect()
      if (!disconnected.ok) {
        reply(res, disconnected.status, disconnected.detail)
        return
      }
      log(`Trezor disconnected (generation=${suite.generation()}, quarantine=${suite.quarantine()?.reason ?? 'none'})`)
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if (path === '/allowed-origin' && req.method === 'POST') {
      const parsed = parseStrictJson(AllowedOriginBodySchema, await readBody(req))
      if (parsed === null) {
        reply(res, 400, 'expected {"origin":"http://127.0.0.1:<port>"}')
        return
      }
      allowedOrigin = parsed.origin
      log(`Trezor bridge proxy allowed origin set to ${allowedOrigin}`)
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if (path === '/takeover' && req.method === 'POST') {
      const wasAuto = !latchedManual
      latchedManual = true
      if (wasAuto) {
        log('explicit manual takeover turned Trezor auto-approve off')
      }
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if ((path === '/press' || path === '/reject') && req.method === 'POST') {
      const rawBody = await readBody(req)
      const parsed = rawBody.trim() === '' ? {} : parseStrictJson(TrezorButtonBodySchema, rawBody)
      if (parsed === null) {
        reply(res, 400, `expected {"button"?: "${TREZOR_BUTTONS.join('|')}"}`)
        return
      }
      const manualToken = Symbol('manual-drive')
      manualInFlight.add(manualToken)
      const beforePress = (): void => {
        if (!latchedManual) {
          latchedManual = true
          log('a manual press or reject turned Trezor auto-approve off')
        }
      }
      let outcome: TrezorDriveOutcome
      try {
        outcome = await drive(async (): Promise<TrezorDriveOutcome> => {
          if (promptCallsInFlight === 0) {
            const layout = await api.screen()
            const classified = classifyTrezorScreen(layout)
            if (classified.kind === 'idle') {
              return {
                kind: 'stopped',
                detail: 'no active prompt on the Trezor (device is idle)',
                ended: classified,
                trace: [],
                screenshot: null,
              }
            }
          }
          const driveOpts: TrezorDriveOptions = {
            ...options.driveOptions,
            expectedMethod: expectedPromptMethod(),
            beforePress,
          }
          if (path === '/reject') {
            return driveTrezorPrompt(api, 'reject', driveOpts)
          }
          return parsed.button === undefined
            ? driveTrezorPrompt(api, 'approve', driveOpts)
            : pressTrezorOnce(api, parsed.button, { beforePress })
        })
      } finally {
        manualInFlight.delete(manualToken)
      }
      reply(res, 200, JSON.stringify(outcome), 'application/json')
      return
    }
    if (req.method === 'POST' && path === '/disable-proxy') {
      if (socksProxy !== null) {
        socksProxy.blockPort(21335)
        log('trezor-bridge disabled SOCKS5 proxy rewrite for 21335')
      }
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if (req.method === 'POST' && path === '/enable-proxy') {
      if (socksProxy !== null) {
        socksProxy.setRewrite(21335, drivePort)
        log('trezor-bridge re-enabled SOCKS5 proxy rewrite for 21335')
      }
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    reply(res, 404, 'unknown control route')
  }

  drivePort = await listenLoopback(driveServer)
  if (options.socksProxy === true) {
    socksProxy = await startLoopbackSocks5Proxy({ rewrites: new Map([[21335, drivePort]]), log })
  }
  const { server: controlServer, port: controlPort } = await startTokenControlServer({
    token: options.token,
    onRequest: controlRoute,
  })

  const bridge: TrezorBridge = {
    drivePort,
    controlPort,
    suite,
    mode: reportedMode,
    close: async () => {
      state.closed = true
      const disconnecting = [...activeSockets].map(async (socketId) => suite.handleDisconnect(socketId))
      for (const client of wss.clients) {
        client.terminate()
      }
      await Promise.all(disconnecting)
      wss.close()
      if (socksProxy !== null) {
        await socksProxy.close()
      }
      await closeServers([driveServer, controlServer])
    },
  }
  if (socksProxy !== null) {
    bridge.socksPort = socksProxy.port
  }
  if (proxyNonce !== undefined) {
    bridge.proxyNonce = proxyNonce
  }
  return bridge
}

export async function probeTrezorProxyNonce(
  socksPort: number,
  expectedNonce: string,
  timeoutMs = 5_000,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    const res = await socks5HttpGet(socksPort, '127.0.0.1', 21335, TREZOR_PROXY_NONCE_ROUTE, timeoutMs)
    if (res.status !== 200) {
      return { ok: false, detail: `SOCKS5 nonce probe returned HTTP ${res.status}` }
    }
    const parsed = parseUnknown(ProxyNonceResponseSchema, JSON.parse(res.body))
    if (parsed.isErr()) {
      return { ok: false, detail: `SOCKS5 nonce probe returned invalid payload: ${res.body.slice(0, 120)}` }
    }
    if (parsed.unwrap().nonce !== expectedNonce) {
      return { ok: false, detail: 'SOCKS5 nonce probe matched a different bridge instance' }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

export interface TrezorBridgeControl {
  status: () => Promise<TrezorBridgeStatus>
  press: (button?: string) => Promise<TrezorDriveOutcome>
  reject: () => Promise<TrezorDriveOutcome>
  pick: (decision: TrezorPickDecision) => Promise<TrezorBridgeStatus>
  takeover: () => Promise<TrezorBridgeStatus>
  setAllowedOrigin: (origin: string) => Promise<TrezorBridgeStatus>
  disableProxy: () => Promise<TrezorBridgeStatus>
  enableProxy: () => Promise<TrezorBridgeStatus>
  fault: (mode: TrezorFault) => Promise<TrezorBridgeStatus>
  disconnect: () => Promise<TrezorBridgeStatus>
  screenshot: () => Promise<Buffer>
}

export function trezorBridgeControl(record: BridgeRecord, timeoutMs = 120_000): TrezorBridgeControl {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const response = await fetch(`http://127.0.0.1:${record.controlPort}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${record.token}`, 'content-type': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      throw new Error(`the Trezor bridge's control API answered HTTP ${response.status}: ${await response.text()}`)
    }
    return response
  }

  const parseStatus = async (response: Response, route: string): Promise<TrezorBridgeStatus> => {
    const parsed = parseUnknown(TrezorBridgeStatusSchema, await response.json())
    if (parsed.isErr()) {
      throw new Error(`the Trezor bridge answered ${route} with an incompatible status shape; ${RESTART_HINT}`)
    }
    return parsed.unwrap()
  }

  const parseOutcome = async (response: Response, route: string): Promise<TrezorDriveOutcome> => {
    const parsed = parseUnknown(TrezorDriveOutcomeSchema, await response.json())
    if (parsed.isErr()) {
      throw new Error(`the Trezor bridge answered ${route} with an invalid drive outcome`)
    }
    return parsed.unwrap()
  }

  return {
    status: async () => parseStatus(await call('/status'), '/status'),
    press: async (button) =>
      parseOutcome(
        await call('/press', { method: 'POST', body: JSON.stringify(button === undefined ? {} : { button }) }),
        '/press',
      ),
    reject: async () => parseOutcome(await call('/reject', { method: 'POST', body: '{}' }), '/reject'),
    pick: async (decision) =>
      parseStatus(await call('/pick', { method: 'POST', body: JSON.stringify(decision) }), '/pick'),
    takeover: async () => parseStatus(await call('/takeover', { method: 'POST', body: '{}' }), '/takeover'),
    setAllowedOrigin: async (origin) =>
      parseStatus(
        await call('/allowed-origin', { method: 'POST', body: JSON.stringify({ origin }) }),
        '/allowed-origin',
      ),
    disableProxy: async () =>
      parseStatus(await call('/disable-proxy', { method: 'POST', body: '{}' }), '/disable-proxy'),
    enableProxy: async () => parseStatus(await call('/enable-proxy', { method: 'POST', body: '{}' }), '/enable-proxy'),
    fault: async (mode) =>
      parseStatus(await call('/fault', { method: 'POST', body: JSON.stringify({ mode }) }), '/fault'),
    disconnect: async () => parseStatus(await call('/disconnect', { method: 'POST', body: '{}' }), '/disconnect'),
    screenshot: async () => Buffer.from(await (await call('/screenshot')).arrayBuffer()),
  }
}
