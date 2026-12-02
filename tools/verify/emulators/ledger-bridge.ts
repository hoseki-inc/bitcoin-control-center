import { randomBytes, timingSafeEqual } from 'node:crypto'
import { type IncomingMessage, type Server, type ServerResponse, createServer, request } from 'node:http'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { build } from 'esbuild'
import { z } from 'zod'
import { type BridgeRecord, HELPER, type LedgerModel, REPO_ROOT, boundPort, wait } from '../run'
import {
  type AttemptPurpose,
  type Decision,
  type DriveObserver,
  type DriveOptions,
  type DriveOutcome,
  DriveOutcomeSchema,
  LEDGER_BUTTONS,
  type ScreenKind,
  type SpeculosApi,
  type TerminalReply,
  classifyScreen,
  drivePrompt,
  pressOnce,
  speculosApi,
} from './ledger-driver'
import {
  LEDGER_FAULTS,
  type LedgerFault,
  QUARANTINE_REASONS,
  type QuarantineReason,
  SW_INTERRUPT,
  SW_LOCKED_BUF,
  SW_OK,
  SW_REJECTED,
  SW_WRONG_APP_BUF,
  isSignMessageApdu,
  isValidContinuationApdu,
  mutateBadSignature,
} from './ledger-fault'
import { SHIM_ROUTE } from './webhid-shim'

// The per-run Ledger bridge. Its drive proxy serves Control Center from the run's Sentinel byte for byte, except that
// HTML pages load the WebHID shim, and it carries the shim's APDUs to Speculos one at a time. Its control server, on a
// second port that only a holder of the run's token can use, is how `emulator press|reject|status|screenshot|fault|
// disconnect` drive the device once a bridge runs, so the bridge's own auto-approve and a person's commands never interleave.

/** A person may take minutes to read a prompt on the device. */
const APDU_TIMEOUT_MS = 10 * 60_000
const ABANDON_UNKNOWN_MS = 5_000
export const SHIM_FILE = '/__bcc_verify/webhid-shim.js'
const SHIM_TAG = `<script src="${SHIM_FILE}"></script>`

export const BRIDGE_MODES = ['manual', 'auto'] as const
export type BridgeMode = (typeof BRIDGE_MODES)[number]

/** USB product IDs the WebHID transports read the model from. */
const PRODUCTS: Readonly<Record<LedgerModel, { productId: number; productName: string }>> = {
  flex: { productId: 0x7011, productName: 'Ledger Flex' },
  nanosp: { productId: 0x5011, productName: 'Nano S Plus' },
}

/** A page's hold on the device, and the device generation it was opened on. */
export interface BridgeSession {
  sessionId: string
  generation: number
}

export type ApduAnswer = { status: 200; data: Buffer } | { status: 409 | 499 | 502; error: string }

export interface Exchange {
  readonly seq: number
  readonly signMessage: boolean
  readonly fault: LedgerFault
  reply: TerminalReply | null
}

export interface QueuedApdu {
  readonly sessionId: string
  readonly generation: number
  readonly channel: number
  readonly apdu: Buffer
  readonly since: number
  aborted: boolean
  exchange: Exchange | null
  readonly answer: (answer: ApduAnswer) => void
}

interface ContinuationLock {
  readonly generation: number
  readonly sessionId: string
  readonly channel: number
  readonly exchange: Exchange
  readonly since: number
}

export interface QuarantineInfo {
  readonly generation: number
  readonly reason: QuarantineReason
}

export type OpenSessionResult = { ok: true; session: BridgeSession } | { ok: false; status: 409; error: string }

export type FaultChangeResult = { ok: true } | { ok: false; status: 409; error: string }

const RESTART_HINT = `restart it with ${HELPER} emulator stop --device ledger, then ${HELPER} emulator start --device ledger --bridge`

/**
 * Speculos accepts one APDU at a time, and an `0xE000` interrupt requires the next APDU to be an `F8 01` continuation;
 * the bridge restricts that continuation to the owning session and channel before any other APDU can run.
 */
export class ApduQueue {
  public generation = 1
  public owner: string | null = null
  public attached = true
  public fault: LedgerFault = 'ok'
  public exchangeSeq = 0
  private lock: ContinuationLock | null = null
  private quarantineInfo: { generation: number; reason: QuarantineReason; detail: string } | null = null
  private readonly waiting: QueuedApdu[] = []
  private busy: QueuedApdu | null = null
  private readonly send: (apdu: Buffer) => Promise<Buffer>
  private readonly onDispatch: (item: QueuedApdu) => void
  private readonly onStateChange: () => void

  public constructor(
    send: (apdu: Buffer) => Promise<Buffer>,
    onDispatch: (item: QueuedApdu) => void = () => {},
    onStateChange: () => void = () => {},
  ) {
    this.send = send
    this.onDispatch = onDispatch
    this.onStateChange = onStateChange
  }

  public quarantineStatus(): QuarantineInfo | null {
    return this.quarantineInfo === null
      ? null
      : { generation: this.quarantineInfo.generation, reason: this.quarantineInfo.reason }
  }

  public quarantineError(): string {
    return this.quarantineInfo === null
      ? 'the Ledger is quarantined'
      : `the Ledger is quarantined: ${this.quarantineInfo.reason} (${this.quarantineInfo.detail})`
  }

  public awaitingContinuation(): { seconds: number } | null {
    return this.lock === null ? null : { seconds: Math.floor((Date.now() - this.lock.since) / 1000) }
  }

  public quarantine(reason: QuarantineReason, detail: string, generation = this.generation): void {
    if (this.quarantineInfo !== null) {
      return
    }
    this.quarantineInfo = { generation, reason, detail }
    this.attached = false
    this.owner = null
    this.lock = null
    this.generation += 1
    this.supersede(this.quarantineError())
    this.pump()
    this.onStateChange()
  }

  public openSession(expectedGeneration?: number): OpenSessionResult {
    if (this.quarantineInfo !== null) {
      return { ok: false, status: 409, error: this.quarantineError() }
    }
    if (!this.attached) {
      return { ok: false, status: 409, error: 'the Ledger is gone' }
    }
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return { ok: false, status: 409, error: 'the Ledger generation changed' }
    }
    if (this.lock !== null) {
      this.quarantine('continuation-lost', 'new session opened while a continuation was owed', this.lock.generation)
      return { ok: false, status: 409, error: this.quarantineError() }
    }
    const sessionId = randomBytes(12).toString('hex')
    this.owner = sessionId
    this.supersede('another page now owns the Ledger')
    this.pump()
    return { ok: true, session: { sessionId, generation: this.generation } }
  }

  public disconnect(): boolean {
    if (!this.attached) {
      return false
    }
    if (this.lock !== null) {
      this.quarantine('continuation-lost', 'disconnected while a continuation was owed', this.lock.generation)
      return true
    }
    this.attached = false
    this.owner = null
    this.generation += 1
    this.supersede('the Ledger was disconnected')
    this.pump()
    this.onStateChange()
    return true
  }

  public setFault(mode: LedgerFault): FaultChangeResult {
    if (this.quarantineInfo !== null) {
      return { ok: false, status: 409, error: `${this.quarantineError()}; ${RESTART_HINT}` }
    }
    if (!this.attached) {
      if (mode !== 'ok') {
        return {
          ok: false,
          status: 409,
          error: `the Ledger is detached; plug it back in first with ${HELPER} emulator fault --device ledger --mode ok`,
        }
      }
      this.fault = 'ok'
      this.attached = true
      this.owner = null
      this.generation += 1
      this.onStateChange()
      return { ok: true }
    }
    if (mode === this.fault) {
      return { ok: true }
    }
    if (this.busy !== null || this.waiting.length > 0 || this.lock !== null) {
      return {
        ok: false,
        status: 409,
        error: 'cannot change fault while work is in flight; finish the exchange or disconnect',
      }
    }
    this.fault = mode
    return { ok: true }
  }

  public async submit(
    sent: { sessionId: string; channel: number; apdu: Buffer },
    signal?: AbortSignal,
  ): Promise<ApduAnswer> {
    return new Promise((settle) => {
      // A superseded or aborted APDU is answered at once and again when Speculos answers; only the first answer counts.
      let settled = false
      const answer = (result: ApduAnswer): void => {
        if (!settled) {
          settled = true
          settle(result)
        }
      }
      if (signal?.aborted === true) {
        answer({ status: 499, error: 'the page went away' })
        return
      }
      if (this.quarantineInfo !== null) {
        answer({ status: 409, error: this.quarantineError() })
        return
      }
      if (!this.attached) {
        answer({ status: 409, error: 'the Ledger was disconnected' })
        return
      }
      const item: QueuedApdu = {
        ...sent,
        generation: this.generation,
        since: Date.now(),
        aborted: false,
        exchange: null,
        answer,
      }
      signal?.addEventListener(
        'abort',
        () => {
          this.abandon(item)
        },
        { once: true },
      )
      this.waiting.push(item)
      this.pump()
    })
  }

  public current(): QueuedApdu | null {
    return this.busy
  }

  public currentExchange(): Exchange | null {
    return this.busy?.exchange ?? this.lock?.exchange ?? null
  }

  public queued(): number {
    return this.waiting.length
  }

  private isLive(item: QueuedApdu): boolean {
    return (
      this.attached &&
      this.quarantineInfo === null &&
      !item.aborted &&
      item.sessionId === this.owner &&
      item.generation === this.generation
    )
  }

  private staleReason(): string {
    if (this.quarantineInfo !== null) {
      return this.quarantineError()
    }
    return this.attached ? 'another page now owns the Ledger' : 'the Ledger was disconnected'
  }

  private supersede(reason: string): void {
    const { busy } = this
    if (busy !== null && !this.isLive(busy)) {
      busy.aborted = true
      busy.answer({ status: 409, error: reason })
    }
  }

  private abandon(item: QueuedApdu): void {
    const index = this.waiting.indexOf(item)
    if (index >= 0) {
      this.waiting.splice(index, 1)
      item.answer({ status: 499, error: 'the page went away' })
    } else if (this.busy === item) {
      item.aborted = true
      item.answer({ status: 499, error: 'the page went away' })
    }
  }

  private pump(): void {
    for (;;) {
      const reason = this.staleReason()
      for (const stale of this.waiting.filter((item) => !this.isLive(item))) {
        this.waiting.splice(this.waiting.indexOf(stale), 1)
        stale.answer({ status: 409, error: reason })
      }
      if (this.busy !== null || this.quarantineInfo !== null || !this.attached) {
        return
      }
      const { lock } = this
      const index =
        lock === null
          ? 0
          : this.waiting.findIndex(
              (item) =>
                item.generation === lock.generation &&
                item.sessionId === lock.sessionId &&
                item.channel === lock.channel,
            )
      const item = this.waiting[index]
      if (item === undefined) {
        return
      }
      this.waiting.splice(index, 1)
      if (lock !== null) {
        if (!isValidContinuationApdu(item.apdu)) {
          this.quarantine(
            'continuation-lost',
            `expected F8 01 00 00 <Lc> continuation, got ${item.apdu.subarray(0, 4).toString('hex') || 'empty'}`,
            item.generation,
          )
          item.answer({ status: 409, error: this.quarantineError() })
          return
        }
        item.exchange = lock.exchange
        this.lock = null
      } else {
        const currentFault = this.fault
        if (currentFault === 'locked' || currentFault === 'wrong-app') {
          item.answer({ status: 200, data: currentFault === 'locked' ? SW_LOCKED_BUF : SW_WRONG_APP_BUF })
          continue
        }
        this.exchangeSeq += 1
        item.exchange = {
          seq: this.exchangeSeq,
          signMessage: isSignMessageApdu(item.apdu),
          fault: currentFault,
          reply: null,
        }
      }
      this.busy = item
      this.onDispatch(item)
      void this.forward(item)
      return
    }
  }

  private async forward(item: QueuedApdu): Promise<void> {
    const { exchange } = item
    try {
      const data = await this.send(item.apdu)
      if (data.length < 2) {
        throw new Error(`Speculos /apdu answered ${data.length} bytes without a status word`)
      }
      const sw = data.readUInt16BE(data.length - 2)
      const live = this.isLive(item)
      if (sw === SW_INTERRUPT) {
        this.busy = null
        if (live && exchange !== null) {
          this.lock = {
            generation: item.generation,
            sessionId: item.sessionId,
            channel: item.channel,
            exchange,
            since: Date.now(),
          }
          item.answer({ status: 200, data })
          this.pump()
          return
        }
        item.answer({ status: 499, error: 'the page went away' })
        this.quarantine(
          'continuation-lost',
          'device returned 0xE000 to an abandoned or superseded APDU',
          item.generation,
        )
        return
      }
      if (exchange !== null) {
        exchange.reply ??= sw === SW_OK || sw === SW_REJECTED ? { sw } : { errorSw: sw }
      }
      this.busy = null
      if (live && exchange !== null && exchange.signMessage && exchange.fault === 'bad-sig' && sw === SW_OK) {
        const mutated = mutateBadSignature(data)
        item.answer(
          mutated.isOk() ? { status: 200, data: mutated.unwrap() } : { status: 502, error: mutated.unwrapErr() },
        )
      } else {
        item.answer(live ? { status: 200, data } : { status: 499, error: 'the page went away' })
      }
      this.pump()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.busy = null
      item.answer({ status: 502, error: detail })
      this.quarantine('upstream-uncertain', detail, item.generation)
    }
  }
}

const ApduAnswerSchema = z.object({ data: z.string().regex(/^(?:[0-9a-f]{2}){2,}$/i) })

/**
 * Speculos's `POST /apdu`, resolved only once its whole answer has been read. It uses node:http, not fetch: fetch gives
 * up on headers after 300 s, and Speculos sends none until the person has decided on the device.
 */
export function speculosApdu(baseUrl: string, timeoutMs = APDU_TIMEOUT_MS): (apdu: Buffer) => Promise<Buffer> {
  const url = new URL('/apdu', baseUrl)
  return async (apdu) => {
    const { status, body } = await new Promise<{ status: number; body: string }>((done, failed) => {
      const sent = request(
        url,
        { method: 'POST', headers: { 'content-type': 'application/json' }, timeout: timeoutMs },
        (answer) => {
          let text = ''
          answer.setEncoding('utf8')
          answer.on('data', (chunk: string) => {
            text += chunk
          })
          answer.on('end', () => {
            done({ status: answer.statusCode ?? 0, body: text })
          })
          answer.on('error', failed)
        },
      )
      sent.on('timeout', () => {
        sent.destroy(new Error(`Speculos /apdu gave no answer within ${Math.round(timeoutMs / 1000)} s`))
      })
      sent.on('error', failed)
      sent.end(JSON.stringify({ data: apdu.toString('hex') }))
    })
    let decoded: unknown
    try {
      decoded = JSON.parse(body)
    } catch {
      throw new Error(`Speculos /apdu answered HTTP ${status} with no JSON`)
    }
    const parsed = parseUnknown(ApduAnswerSchema, decoded)
    if (status !== 200 || parsed.isErr()) {
      throw new Error(`Speculos /apdu answered HTTP ${status} without an APDU`)
    }
    return Buffer.from(parsed.unwrap().data, 'hex')
  }
}

/** The page with the shim's script tag before `</head>`, else before `</body>`, else at the end. */
export function injectShim(html: string): string {
  if (html.includes(SHIM_TAG)) {
    return html
  }
  const at = /<\/head>/i.exec(html) ?? /<\/body>/i.exec(html)
  return at === null ? `${html}${SHIM_TAG}` : `${html.slice(0, at.index)}${SHIM_TAG}${html.slice(at.index)}`
}

function decodeBody(body: Buffer, encoding: string | undefined): Buffer | null {
  switch ((encoding ?? 'identity').trim().toLowerCase()) {
    case 'identity':
    case '':
      return body
    case 'gzip':
    case 'x-gzip':
      return gunzipSync(body)
    case 'br':
      return brotliDecompressSync(body)
    case 'deflate':
      return inflateSync(body)
    default:
      return null
  }
}

/** Header name and value pairs from Node's flat `rawHeaders`. */
function headerPairs(raw: readonly string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  for (let index = 0; index + 1 < raw.length; index += 2) {
    pairs.push([raw[index] ?? '', raw[index + 1] ?? ''])
  }
  return pairs
}

/** Forwards one request to Sentinel and its answer back unchanged, except that an HTML page gets the shim. */
function proxy(target: URL, req: IncomingMessage, res: ServerResponse): void {
  const upstream = request(
    { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers },
    (answer) => {
      const status = answer.statusCode ?? 502
      const html = /^text\/html\b/i.test(answer.headers['content-type'] ?? '')
      // Sentinel resetting after its headers ends this answer too, instead of leaving it open or throwing.
      answer.on('error', () => {
        res.destroy()
      })
      answer.on('close', () => {
        if (!answer.complete) {
          res.destroy()
        }
      })
      if (!html || req.method === 'HEAD' || status === 204 || status === 304) {
        res.writeHead(status, answer.statusMessage, answer.rawHeaders)
        answer.pipe(res)
        return
      }
      const chunks: Buffer[] = []
      answer.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      answer.on('end', () => {
        const raw = Buffer.concat(chunks)
        let page: Buffer | null
        try {
          page = decodeBody(raw, answer.headers['content-encoding'])
        } catch {
          page = null
        }
        if (page === null) {
          res.writeHead(status, answer.statusMessage, answer.rawHeaders)
          res.end(raw)
          return
        }
        const body = Buffer.from(injectShim(page.toString('utf8')))
        const kept = headerPairs(answer.rawHeaders).filter(
          ([name]) => !/^(?:content-length|content-encoding|transfer-encoding)$/i.test(name),
        )
        res.writeHead(status, answer.statusMessage, [...kept.flat(), 'Content-Length', String(body.length)])
        res.end(body)
      })
    },
  )
  upstream.on('error', (error) => {
    if (res.headersSent) {
      res.destroy()
      return
    }
    reply(res, 502, `The verify bridge could not reach Sentinel: ${error.message}`)
  })
  // A browser that goes away mid-answer stops Sentinel's side too.
  res.on('close', () => {
    if (!res.writableFinished) {
      upstream.destroy()
    }
  })
  req.pipe(upstream)
}

/** The `{"button"?: ...}` a press or reject sends, or null when the body is not one. */
function pressedButton(body: string): z.infer<typeof ButtonSchema> | null {
  try {
    return parseUnknown(ButtonSchema, body.trim() === '' ? {} : JSON.parse(body)).unwrapOr(null)
  } catch {
    return null
  }
}

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  let body = ''
  for await (const chunk of req) {
    body += String(chunk)
    if (body.length > limit) {
      throw new Error('request body too large')
    }
  }
  return body
}

async function answered(res: ServerResponse, status: number, route: () => Promise<void>): Promise<void> {
  try {
    await route()
  } catch (error) {
    if (!res.headersSent && !res.destroyed && !res.writableEnded) {
      reply(res, status, error instanceof Error ? error.message : String(error))
    }
  }
}

function reply(res: ServerResponse, status: number, body: string, type = 'text/plain'): void {
  if (res.headersSent || res.destroyed || res.writableEnded) {
    return
  }
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done, failed) => {
    server.once('error', failed)
    server.listen(0, '127.0.0.1', () => {
      done()
    })
  })
  return boundPort(server.address())
}

const PROMPTS: ReadonlySet<ScreenKind> = new Set(['review', 'approve', 'reject', 'confirm-reject'])

const ButtonSchema = z.object({ button: z.enum(LEDGER_BUTTONS).optional() })
const FaultBodySchema = z.object({ mode: z.enum(LEDGER_FAULTS) }).strict()
const EmptyBodySchema = z.object({}).strict()

function parseStrictJson<S extends z.ZodType>(schema: S, body: string): z.infer<S> | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(body)
  } catch {
    return null
  }
  return parseUnknown(schema, decoded).unwrapOr(null)
}

export interface BridgeOptions {
  /** The run's Sentinel. */
  target: string
  speculosUrl: string
  model: LedgerModel
  mode: BridgeMode
  token: string
  /** The bundled shim (`bundleShim`). */
  shim: string
  api?: SpeculosApi
  apduTimeoutMs?: number
  pollMs?: number
  abandonUnknownMs?: number
  promptTimeoutMs?: number
  stepTimeoutMs?: number
  onDriveQueued?: () => void
  log?: (line: string) => void
}

export interface Bridge {
  drivePort: number
  controlPort: number
  queue: ApduQueue
  mode: () => BridgeMode
  close: () => Promise<void>
}

export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const log = options.log ?? console.log
  const api = options.api ?? speculosApi(options.speculosUrl)
  const { model } = options
  const pollMs = options.pollMs ?? 300
  const abandonUnknownMs = options.abandonUnknownMs ?? ABANDON_UNKNOWN_MS
  const target = new URL(options.target)
  const expectedAuth = Buffer.from(`Bearer ${options.token}`)
  let latchedManual = options.mode === 'manual'
  const lifecycle = { closed: false }
  const inFlight = new Set<symbol>()
  const currentMode = (): BridgeMode => (latchedManual || inFlight.size > 0 ? 'manual' : 'auto')
  const baseDriveOpts: DriveOptions = {}
  if (options.promptTimeoutMs !== undefined) {
    baseDriveOpts.promptTimeoutMs = options.promptTimeoutMs
  }
  if (options.stepTimeoutMs !== undefined) {
    baseDriveOpts.stepTimeoutMs = options.stepTimeoutMs
  }

  // One drive at a time: a person's press or reject, auto-approve, or rejecting a prompt whose page went away.
  let driving: Promise<unknown> = Promise.resolve()
  const drive = async <T>(fn: () => Promise<T>): Promise<T> => {
    options.onDriveQueued?.()
    const run = driving.then(fn, fn)
    driving = run.catch(() => undefined)
    return run
  }

  const events = new Set<ServerResponse>()
  const state = (): string => `generation=${queue.generation}&attached=${queue.attached ? 1 : 0}`
  const broadcast = (): void => {
    for (const listener of events) {
      listener.write(`event: state\ndata: ${state()}\n\n`)
    }
  }

  const exchangeSnapshot = (): number => {
    const ex = queue.currentExchange()
    return ex === null ? -queue.exchangeSeq : ex.seq
  }
  const exchangeBound = (ex: Exchange | null, seq: number): boolean => {
    const cur = queue.currentExchange()
    return queue.exchangeSeq === seq && (cur === null || cur === ex)
  }
  const bridgeOk = (gen: number, checkAttached: boolean, owner: string | null): string | null =>
    lifecycle.closed
      ? 'the Ledger bridge is closing'
      : queue.quarantineStatus() !== null
        ? queue.quarantineError()
        : checkAttached && !queue.attached
          ? 'the Ledger was disconnected'
          : queue.generation !== gen
            ? 'the Ledger generation changed'
            : owner !== null && queue.owner !== owner
              ? 'the prompt is no longer owned by its page'
              : null

  const watch = async (item: QueuedApdu): Promise<void> => {
    const active = (): boolean => !lifecycle.closed && queue.current() === item && queue.quarantineStatus() === null
    const wanted = (): Decision | null =>
      lifecycle.closed ? null : item.aborted ? 'reject' : currentMode() === 'auto' && queue.attached ? 'approve' : null
    let unknownSince: number | null = null
    const quarantineIfStuck = (logMsg: string, detail: string): void => {
      unknownSince ??= Date.now()
      if (Date.now() - unknownSince >= abandonUnknownMs) {
        log(logMsg)
        queue.quarantine('abandoned-screen', detail, item.generation)
      }
    }
    while (active()) {
      if (wanted() !== null) {
        await drive(async () => {
          const decision = wanted()
          const { exchange } = item
          const startGen = queue.generation
          if (!active() || decision === null || exchange === null) {
            return
          }
          const screen = await api.screen().catch(() => null)
          if (!active() || queue.generation !== startGen) {
            return
          }
          if (screen === null) {
            if (item.aborted) {
              quarantineIfStuck(
                'quarantining bridge: abandoned APDU could not read the device screen',
                'device screen unreadable for abandoned APDU',
              )
            }
            return
          }
          const shown = classifyScreen(model, screen)
          if (PROMPTS.has(shown.kind)) {
            unknownSince = null
            const auto = decision === 'approve'
            const watchBase = (): boolean => bridgeOk(startGen, auto, auto ? item.sessionId : null) === null
            const stillAttributable = (): string | null =>
              watchBase() && exchangeBound(exchange, exchange.seq) ? null : 'watcher drive called off'
            const mayInput = (forPrompt: boolean): string | null => {
              if (!forPrompt) {
                return stillAttributable()
              }
              const cur = queue.current()
              return watchBase() &&
                queue.currentExchange() === exchange &&
                (auto ? currentMode() === 'auto' && cur?.aborted !== true : cur?.aborted === true)
                ? null
                : 'watcher drive called off'
            }
            const observer: DriveObserver = {
              snapshot: exchangeSnapshot,
              mayInput,
              handoff: (snap, _p, isPrompt) => mayInput(isPrompt) === null && (!isPrompt || snap === exchange.seq),
              stillAttributable,
              reply: () => exchange.reply,
            }
            const result = await drivePrompt(api, model, decision, { ...baseDriveOpts, observer })
            const summary = result.kind === 'decided' ? 'ok' : result.kind === 'stepped' ? 'stepped' : result.detail
            log(
              `${decision === 'reject' ? 'rejected the prompt of a page that went away' : 'auto-approved a prompt'}: ${summary}`,
            )
            if (
              active() &&
              queue.generation === startGen &&
              decision === 'reject' &&
              result.kind !== 'decided' &&
              item.aborted
            ) {
              queue.quarantine('abandoned-screen', `reject drive failed: ${summary}`, item.generation)
            }
            return
          }
          if (shown.kind === 'unknown' && item.aborted) {
            quarantineIfStuck(
              `quarantining bridge: abandoned APDU left ${model} on unknown screen ${JSON.stringify(shown.texts)}`,
              `device stayed on unknown screen ${JSON.stringify(shown.texts)}`,
            )
            return
          }
          unknownSince = null
        })
      }
      await wait(pollMs)
    }
  }

  const queue = new ApduQueue(
    speculosApdu(options.speculosUrl, options.apduTimeoutMs),
    (item) => {
      void watch(item)
    },
    broadcast,
  )

  const statusPayload = (): BridgeStatus => {
    const busy = queue.current()
    return {
      model,
      mode: currentMode(),
      generation: queue.generation,
      fault: queue.fault,
      attached: queue.attached,
      awaitingContinuation: queue.awaitingContinuation(),
      quarantine: queue.quarantineStatus(),
      queued: queue.queued(),
      inFlight: busy === null ? null : { seconds: Math.floor((Date.now() - busy.since) / 1000), aborted: busy.aborted },
    }
  }

  // The ports the servers bound, once listening. Requests must name one of them as their Host, so a page whose own
  // name resolves to loopback (DNS rebinding) can't pass for the drive page.
  let drivePort = 0
  let controlPort = 0
  const loopbackHost = (req: IncomingMessage, port: number): string | null => {
    const host = (req.headers.host ?? '').toLowerCase()
    return host === `127.0.0.1:${port}` || host === `localhost:${port}` ? host : null
  }

  const ledgerRoute = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    // A page on another origin must not drive the device through a visitor's browser.
    const { origin } = req.headers
    const host = loopbackHost(req, drivePort)
    if (
      host === null ||
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (origin !== undefined && origin !== `http://${host}`)
    ) {
      reply(res, 403, 'cross-origin requests are not allowed')
      return
    }
    if (path === 'session' && req.method === 'GET') {
      const { productId, productName } = PRODUCTS[model]
      reply(
        res,
        200,
        new URLSearchParams({
          attached: queue.attached ? '1' : '0',
          model,
          productId: String(productId),
          productName,
          generation: String(queue.generation),
        }).toString(),
      )
      return
    }
    if (path === 'session' && req.method === 'POST') {
      const body = await readBody(req)
      let expectedGeneration: number | undefined
      if (body.trim() !== '') {
        const genRaw = new URLSearchParams(body).get('generation')
        if (genRaw !== null && genRaw !== '') {
          const parsedGen = Number(genRaw)
          if (!Number.isInteger(parsedGen) || parsedGen <= 0) {
            reply(res, 400, 'invalid generation')
            return
          }
          expectedGeneration = parsedGen
        }
      }
      const opened = queue.openSession(expectedGeneration)
      if (!opened.ok) {
        reply(res, opened.status, opened.error)
        return
      }
      const { sessionId, generation } = opened.session
      log(`page opened session ${sessionId.slice(0, 6)} (generation ${generation})`)
      reply(res, 200, new URLSearchParams({ session: sessionId, generation: String(generation) }).toString())
      return
    }
    if (path === 'events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      res.write(`event: state\ndata: ${state()}\n\n`)
      events.add(res)
      res.on('close', () => {
        events.delete(res)
      })
      return
    }
    if (path === 'apdu' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req))
      const channel = Number(form.get('channel'))
      const hex = form.get('apdu') ?? ''
      const sessionId = form.get('session') ?? ''
      if (!Number.isInteger(channel) || channel < 0 || channel > 0xffff || !/^(?:[0-9a-f]{2})+$/i.test(hex)) {
        reply(res, 400, 'expected session, channel and apdu')
        return
      }
      // The request body is already read, so its own close event says nothing; the response closing early does.
      const gone = new AbortController()
      res.on('close', () => {
        if (!res.writableFinished) {
          gone.abort()
        }
      })
      const answer = await queue.submit({ sessionId, channel, apdu: Buffer.from(hex, 'hex') }, gone.signal)
      if (answer.status === 200) {
        log(`APDU of ${hex.length / 2} bytes answered with SW ${answer.data.subarray(-2).toString('hex')}`)
        reply(res, 200, answer.data.toString('hex'))
      } else {
        log(`APDU of ${hex.length / 2} bytes not answered: ${answer.error}`)
        reply(res, answer.status, answer.error)
      }
      return
    }
    reply(res, 404, 'unknown bridge route')
  }

  const driveServer = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://bridge').pathname
    if (path === SHIM_FILE) {
      if (loopbackHost(req, drivePort) === null) {
        reply(res, 403, 'cross-origin requests are not allowed')
        return
      }
      reply(res, 200, options.shim, 'text/javascript; charset=utf-8')
      return
    }
    if (path.startsWith(`${SHIM_ROUTE}/`)) {
      void answered(res, 400, async () => ledgerRoute(req, res, path.slice(SHIM_ROUTE.length + 1)))
      return
    }
    proxy(target, req, res)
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
    if (path === '/fault' && req.method === 'POST') {
      const parsed = parseStrictJson(FaultBodySchema, await readBody(req))
      if (parsed === null) {
        reply(res, 400, `expected {"mode": "${LEDGER_FAULTS.join('|')}"}`)
        return
      }
      const changed = queue.setFault(parsed.mode)
      if (!changed.ok) {
        reply(res, changed.status, changed.error)
        return
      }
      log(`Ledger fault set to ${queue.fault} (attached=${queue.attached}, generation=${queue.generation})`)
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if (path === '/disconnect' && req.method === 'POST') {
      const body = await readBody(req)
      if (body.trim() !== '' && parseStrictJson(EmptyBodySchema, body) === null) {
        reply(res, 400, 'expected empty body or {}')
        return
      }
      if (queue.disconnect()) {
        log(`Ledger disconnected (generation ${queue.generation})`)
      }
      reply(res, 200, JSON.stringify(statusPayload()), 'application/json')
      return
    }
    if ((path === '/press' || path === '/reject') && req.method === 'POST') {
      let clientGone = req.destroyed || res.destroyed
      res.on('close', () => {
        if (!res.writableFinished) {
          clientGone = true
        }
      })
      const acceptedGen = queue.generation
      let acceptedOwner = queue.owner
      let acted: { ex: Exchange | null; seq: number } | null = null
      let witness: { ex: Exchange | null; seq: number } | null = null
      const invalid = (forPrompt: boolean): string | null => {
        acceptedOwner ??= queue.owner
        const base = clientGone ? 'the control client disconnected' : bridgeOk(acceptedGen, true, acceptedOwner)
        if (base !== null || !forPrompt) {
          return base
        }
        if (queue.current()?.aborted === true) {
          return 'the prompt is no longer owned by its page'
        }
        const cur = queue.currentExchange()
        return acted !== null && (cur !== acted.ex || (acted.ex === null && queue.exchangeSeq !== acted.seq))
          ? 'another exchange started on the Ledger'
          : null
      }
      const notActed = (detail: string): DriveOutcome => ({ kind: 'not-acted', detail, trace: [], screenshot: null })
      const sendOutcome = (outcome: DriveOutcome): void => {
        if (!clientGone) {
          reply(res, outcome.kind === 'not-acted' ? 409 : 200, JSON.stringify(outcome), 'application/json')
        }
      }
      const entryErr = invalid(true)
      if (entryErr !== null) {
        sendOutcome(notActed(entryErr))
        return
      }
      let bodyText: string
      try {
        bodyText = await readBody(req)
      } catch (error) {
        if (clientGone) {
          return
        }
        throw error
      }
      const pressed = pressedButton(bodyText)
      if (pressed === null) {
        if (!clientGone) {
          reply(res, 400, 'expected {"button"?: one of the Ledger buttons}')
        }
        return
      }
      const preErr = invalid(true)
      if (preErr !== null) {
        sendOutcome(notActed(preErr))
        return
      }
      const { button } = pressed
      const latch = { flipped: false }
      const exchangeError = (): string | null => {
        acceptedOwner ??= queue.owner
        const err = bridgeOk(acceptedGen, true, acceptedOwner)
        if (err !== null) {
          return err
        }
        const bound = witness ?? acted
        if (bound === null) {
          return null
        }
        if (!exchangeBound(bound.ex, bound.seq)) {
          return 'another exchange started on the Ledger'
        }
        const cur = queue.current()
        return bound.ex !== null && cur?.exchange === bound.ex && cur.aborted
          ? 'the prompt is no longer owned by its page'
          : null
      }
      const stillAttributable = (): string | null => (clientGone ? 'the control client disconnected' : exchangeError())
      const observer: DriveObserver = {
        snapshot: () => {
          acceptedOwner ??= queue.owner
          return exchangeSnapshot()
        },
        mayInput: invalid,
        handoff: (snap, purpose: AttemptPurpose, isPrompt: boolean) => {
          if (purpose === 'dismiss' && witness !== null) {
            if (stillAttributable() !== null) {
              return false
            }
          } else {
            const ex = queue.currentExchange()
            if (
              invalid(isPrompt) !== null ||
              exchangeSnapshot() !== snap ||
              (purpose === 'decide' && ex !== null && ex.reply !== null)
            ) {
              return false
            }
            if (purpose === 'decide') {
              witness = { ex, seq: queue.exchangeSeq }
            }
            if (isPrompt && acted === null) {
              acted = { ex, seq: queue.exchangeSeq }
            }
          }
          if (!latchedManual) {
            latchedManual = true
            latch.flipped = true
          }
          return true
        },
        stillAttributable,
        stillBound: exchangeError,
        reply: () => witness?.ex?.reply ?? null,
      }
      const token = Symbol('manual-drive')
      inFlight.add(token)
      let outcome: DriveOutcome
      try {
        outcome = await drive(async (): Promise<DriveOutcome> => {
          const blocked = invalid(true)
          if (blocked !== null) {
            return notActed(blocked)
          }
          const opts = { ...baseDriveOpts, observer }
          return path === '/reject'
            ? drivePrompt(api, model, 'reject', opts)
            : button === undefined
              ? drivePrompt(api, model, 'approve', opts)
              : pressOnce(api, model, button, opts)
        })
      } finally {
        inFlight.delete(token)
      }
      sendOutcome(outcome)
      if (latch.flipped) {
        log('a manual press or reject turned auto-approve off')
      }
      return
    }
    reply(res, 404, 'unknown control route')
  }

  const controlServer = createServer((req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? '')
    // Browsers send Origin on every request a page makes here; the CLI never does. No CORS headers are ever sent.
    if (req.headers.origin !== undefined || loopbackHost(req, controlPort) === null) {
      reply(res, 403, 'the control API is not for web pages')
      return
    }
    if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
      reply(res, 401, 'missing or wrong bearer token')
      return
    }
    void answered(res, 500, async () => controlRoute(req, res))
  })

  drivePort = await listen(driveServer)
  controlPort = await listen(controlServer)
  return {
    drivePort,
    controlPort,
    queue,
    mode: currentMode,
    close: async () => {
      lifecycle.closed = true
      queue.disconnect()
      for (const listener of events) {
        listener.end()
      }
      for (const server of [driveServer, controlServer]) {
        server.closeAllConnections()
        await new Promise<void>((done) => {
          server.close(() => {
            done()
          })
        })
      }
    },
  }
}

/** The shim as one browser script, bundled from webhid-shim.ts in memory. */
export async function bundleShim(): Promise<string> {
  const result = await build({
    stdin: {
      contents: "import { installWebHidShim } from './webhid-shim'\ninstallWebHidShim(globalThis)\n",
      resolveDir: join(REPO_ROOT, 'tools', 'verify', 'emulators'),
      sourcefile: 'webhid-shim-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    logLevel: 'silent',
  })
  const [file] = result.outputFiles
  if (file === undefined) {
    throw new Error('esbuild produced no shim')
  }
  return file.text
}

const BridgeStatusSchema = z.object({
  model: z.string(),
  mode: z.enum(BRIDGE_MODES),
  generation: z.number(),
  fault: z.enum(LEDGER_FAULTS),
  attached: z.boolean(),
  awaitingContinuation: z.object({ seconds: z.number() }).nullable(),
  quarantine: z.object({ generation: z.number(), reason: z.enum(QUARANTINE_REASONS) }).nullable(),
  queued: z.number(),
  inFlight: z.object({ seconds: z.number(), aborted: z.boolean() }).nullable(),
})
export type BridgeStatus = z.infer<typeof BridgeStatusSchema>

export class BridgeControlError extends Error {
  public readonly knownZeroInput: boolean
  public constructor(message: string, knownZeroInput: boolean) {
    super(message)
    this.name = 'BridgeControlError'
    this.knownZeroInput = knownZeroInput
  }
}

export interface BridgeControl {
  status: () => Promise<BridgeStatus>
  press: (button?: string) => Promise<DriveOutcome>
  reject: () => Promise<DriveOutcome>
  screenshot: () => Promise<Buffer>
  fault: (mode: LedgerFault) => Promise<BridgeStatus>
  disconnect: () => Promise<BridgeStatus>
}

export function bridgeControl(record: BridgeRecord, timeoutMs = 120_000): BridgeControl {
  const rawCall = async (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${record.controlPort}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${record.token}`, 'content-type': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const response = await rawCall(path, init)
    if (!response.ok) {
      throw new Error(`the bridge's control API answered HTTP ${response.status}: ${await response.text()}`)
    }
    return response
  }
  const parseStatus = async (response: Response, route: string): Promise<BridgeStatus> => {
    const parsed = parseUnknown(BridgeStatusSchema, await response.json())
    if (parsed.isErr()) {
      throw new Error(`the bridge answered ${route} with an incompatible status shape; ${RESTART_HINT}`)
    }
    return parsed.unwrap()
  }
  const driven = async (path: string, body: { button?: string }): Promise<DriveOutcome> => {
    let res: Response
    let text: string
    try {
      res = await rawCall(path, { method: 'POST', body: JSON.stringify(body) })
      text = await res.text()
    } catch (error) {
      throw new BridgeControlError(
        `control API reply lost (${error instanceof Error ? error.message : String(error)})`,
        false,
      )
    }
    if (res.status !== 200 && res.status !== 409) {
      throw new BridgeControlError(
        `the bridge's control API answered HTTP ${res.status}: ${text}`,
        res.status === 400 || res.status === 401 || res.status === 403,
      )
    }
    const wire = parseStrictJson(DriveOutcomeSchema, text)
    if (wire === null || (res.status === 409) !== (wire.kind === 'not-acted')) {
      throw new BridgeControlError(`the bridge answered HTTP ${res.status} with an invalid drive body`, false)
    }
    return wire
  }
  return {
    status: async () => parseStatus(await call('/status'), '/status'),
    press: async (button) => driven('/press', button === undefined ? {} : { button }),
    reject: async () => driven('/reject', {}),
    screenshot: async () => Buffer.from(await (await call('/screenshot')).arrayBuffer()),
    fault: async (mode) =>
      parseStatus(await call('/fault', { method: 'POST', body: JSON.stringify({ mode }) }), '/fault'),
    disconnect: async () => parseStatus(await call('/disconnect', { method: 'POST', body: '{}' }), '/disconnect'),
  }
}
