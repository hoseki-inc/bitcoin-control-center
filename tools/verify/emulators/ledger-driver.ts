import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { LEDGER_MODELS, type LedgerModel, wait } from '../run'

const ElementSchema = z.object({ text: z.string(), x: z.number(), y: z.number(), w: z.number(), h: z.number() })
const EventsSchema = z.object({ events: z.array(ElementSchema) })
export type ScreenElement = z.infer<typeof ElementSchema>

export function screenFromEvents(body: string): ScreenElement[] | null {
  try {
    return parseUnknown(EventsSchema, JSON.parse(body)).unwrapOr(null)?.events ?? null
  } catch {
    return null
  }
}

export const NANO_BUTTONS = ['left', 'right', 'both'] as const
export type NanoButton = (typeof NANO_BUTTONS)[number]
export interface SpeculosApi {
  screen: () => Promise<ScreenElement[]>
  screenshot: () => Promise<Buffer>
  button: (button: NanoButton) => Promise<void>
  finger: (x: number, y: number, delay: number) => Promise<void>
}

export function speculosApi(baseUrl: string): SpeculosApi {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      throw new Error(`Speculos ${init.method ?? 'GET'} ${path} answered HTTP ${response.status}`)
    }
    return response
  }
  const post = async (path: string, body: Readonly<Record<string, string | number>>): Promise<void> => {
    await (
      await call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    ).arrayBuffer()
  }
  return {
    screen: async () => {
      const elements = screenFromEvents(await (await call('/events?currentscreenonly=true')).text())
      if (elements === null) {
        throw new Error('Speculos /events did not answer the expected JSON')
      }
      return elements
    },
    screenshot: async () => Buffer.from(await (await call('/screenshot')).arrayBuffer()),
    button: async (button) => post(`/button/${button}`, { action: 'press-and-release' }),
    finger: async (x, y, delay) => post('/finger', { action: 'press-and-release', x, y, delay }),
  }
}

const SCREEN_KINDS = ['idle', 'review', 'approve', 'reject', 'confirm-reject', 'result', 'unknown'] as const
export type ScreenKind = (typeof SCREEN_KINDS)[number]
const ScreenSchema = z.object({ kind: z.enum(SCREEN_KINDS), texts: z.array(z.string()) })
export type Screen = z.infer<typeof ScreenSchema>
export type PromptOperation = 'message' | 'pubkey'
export type ObservedDecision = 'approved' | 'rejected'
const TapAttemptSchema = z.object({
  purpose: z.enum(['navigate', 'decide', 'dismiss']),
  ack: z.enum(['acked', 'lost']),
})
export type TapAttempt = z.infer<typeof TapAttemptSchema>
export type AttemptPurpose = TapAttempt['purpose']
export type AttemptAck = TapAttempt['ack']

export const RESULT_TEXT_LIST = [
  'Message signed',
  'Message rejected',
  'Public key approved',
  'Public key rejected',
] as const
export type ResultText = (typeof RESULT_TEXT_LIST)[number]
// Screen text from app-bitcoin 2.5.1 under Speculos 0.27.4 (LEDGER-EMU-SPIKE.md), matched exactly.
export const RESULT_TEXTS: Readonly<
  Record<ResultText, { readonly operation: PromptOperation; readonly decision: ObservedDecision }>
> = {
  'Message signed': { operation: 'message', decision: 'approved' },
  'Message rejected': { operation: 'message', decision: 'rejected' },
  'Public key approved': { operation: 'pubkey', decision: 'approved' },
  'Public key rejected': { operation: 'pubkey', decision: 'rejected' },
}
export const isResultText = (text: string): text is ResultText => Object.hasOwn(RESULT_TEXTS, text)

const NANO_REVIEW = /^(?:Review message|Confirm public key|Path|Message \(\d+\/\d+\)|Public key \(\d+\/\d+\))$/
const NANO_APPROVE = new Set(['Sign message', 'Approve public key'])
const NANO_REJECT = new Set(['Reject message', 'Reject operation'])
const FLEX_REVIEW = new Set(['Review message', 'Confirm public key', 'Path', 'Message content'])
const LEFT_ALONE: ReadonlySet<ScreenKind> = new Set(['idle', 'review', 'approve', 'confirm-reject'])
const PROMPT_KINDS: ReadonlySet<ScreenKind> = new Set(['review', 'approve', 'reject', 'confirm-reject'])
const PUBKEY_SCREENS = new Set(['Approve public key', 'Reject operation', 'Reject operation?'])

function kindOf(model: LedgerModel, texts: readonly string[]): ScreenKind {
  const [first = ''] = texts
  const joined = texts.join(' ')
  if (isResultText(joined)) {
    return 'result'
  }
  if (!isTouchLedger(model)) {
    return joined === 'Bitcoin app is ready'
      ? 'idle'
      : NANO_APPROVE.has(joined)
        ? 'approve'
        : NANO_REJECT.has(joined)
          ? 'reject'
          : NANO_REVIEW.test(first)
            ? 'review'
            : 'unknown'
  }
  const has = (t: string): boolean => texts.includes(t)
  if (first === 'Bitcoin' && has('This app enables signing') && has('Quit app')) {
    return 'idle'
  }
  if ((first === 'Reject message?' || first === 'Reject operation?') && has('Yes, reject')) {
    return 'confirm-reject'
  }
  if (!has('Reject')) {
    return 'unknown'
  }
  return (first === 'Approve public key' && has('Approve')) || (first === 'Sign message?' && has('Hold to sign'))
    ? 'approve'
    : FLEX_REVIEW.has(first)
      ? 'review'
      : 'unknown'
}

export function classifyScreen(model: LedgerModel, elements: readonly ScreenElement[]): Screen {
  const texts = elements.map((el) => el.text)
  return { kind: kindOf(model, texts), texts }
}

export type DeviceAction =
  | { type: 'button'; button: NanoButton }
  | { type: 'tap'; x: number; y: number; delay: number; label: string }
/** Flex and Stax are touchscreens; Nano S Plus and Nano X have two buttons. */
export function isTouchLedger(model: LedgerModel): model is 'flex' | 'stax' {
  return model === 'flex' || model === 'stax'
}

/** A recorded or requested Ledger model, or the Flex (the default) when none is given. */
export function ledgerModelOf(model: string | undefined): LedgerModel {
  return LEDGER_MODELS.find((candidate) => candidate === model) ?? 'flex'
}

// Ragger's touch positions: the lower-right "next" arrow and the screen centre, which dismisses a result.
export const FLEX_NEXT = { x: 415, y: 550 } as const
export const FLEX_DISMISS = { x: 240, y: 300 } as const
export const STAX_NEXT = { x: 342, y: 606 } as const
export const STAX_DISMISS = { x: 200, y: 336 } as const
const TOUCH_NEXT = { flex: FLEX_NEXT, stax: STAX_NEXT } as const
const TOUCH_DISMISS = { flex: FLEX_DISMISS, stax: STAX_DISMISS } as const
const TAP_DELAY = 0.1
/** "Hold to sign" on the Flex and Stax needs a long press. */
export const HOLD_DELAY = 2.5

function tapOn(elements: readonly ScreenElement[], text: string, delay = TAP_DELAY): DeviceAction | null {
  const el = elements.find((c) => c.text === text)
  return el === undefined
    ? null
    : { type: 'tap', x: Math.round(el.x + el.w / 2), y: Math.round(el.y + el.h / 2), delay, label: text }
}

export type Decision = 'approve' | 'reject'

export function nextAction(
  model: LedgerModel,
  screen: Screen,
  elements: readonly ScreenElement[],
  decision: Decision,
): DeviceAction | null | undefined {
  if (screen.kind === 'idle') {
    return null
  }
  if (!isTouchLedger(model)) {
    // The Nano S Plus and Nano X return to idle by themselves.
    return screen.kind === 'review'
      ? { type: 'button', button: 'right' }
      : screen.kind === 'approve'
        ? { type: 'button', button: decision === 'approve' ? 'both' : 'right' }
        : screen.kind === 'reject'
          ? decision === 'reject'
            ? { type: 'button', button: 'both' }
            : undefined
          : screen.kind === 'result'
            ? null
            : undefined
  }
  return screen.kind === 'result'
    ? { type: 'tap', ...TOUCH_DISMISS[model], delay: TAP_DELAY, label: 'dismiss' }
    : screen.kind === 'confirm-reject'
      ? decision === 'reject'
        ? (tapOn(elements, 'Yes, reject') ?? undefined)
        : undefined
      : screen.kind === 'review'
        ? decision === 'reject'
          ? (tapOn(elements, 'Reject') ?? undefined)
          : { type: 'tap', ...TOUCH_NEXT[model], delay: TAP_DELAY, label: 'next' }
        : screen.kind === 'approve'
          ? decision === 'reject'
            ? (tapOn(elements, 'Reject') ?? undefined)
            : (tapOn(elements, 'Approve') ?? tapOn(elements, 'Hold to sign', HOLD_DELAY) ?? undefined)
          : undefined
}

export function purposeOf(model: LedgerModel, kind: ScreenKind, action: DeviceAction): AttemptPurpose {
  if (!isTouchLedger(model)) {
    return (kind === 'approve' || kind === 'reject') && action.type === 'button' && action.button === 'both'
      ? 'decide'
      : 'navigate'
  }
  return kind === 'result' && action.type === 'tap'
    ? 'dismiss'
    : action.type === 'tap' &&
        ((kind === 'approve' && (action.label === 'Approve' || action.label === 'Hold to sign')) ||
          (kind === 'confirm-reject' && action.label === 'Yes, reject'))
      ? 'decide'
      : 'navigate'
}

export async function perform(api: SpeculosApi, action: DeviceAction): Promise<void> {
  return action.type === 'button' ? api.button(action.button) : api.finger(action.x, action.y, action.delay)
}

export const describeAction = (action: DeviceAction): string =>
  action.type === 'button' ? `press ${action.button}` : `tap ${action.label} at (${action.x}, ${action.y})`

const POLL_MS = 150

export async function waitForIdle(api: SpeculosApi, model: LedgerModel, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  let last = 'no answer from the Speculos API'
  for (;;) {
    try {
      const screen = classifyScreen(model, await api.screen())
      if (screen.kind === 'idle') {
        return null
      }
      last = `screen shows ${JSON.stringify(screen.texts)}`
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    if (Date.now() > deadline) {
      return last
    }
    await wait(POLL_MS)
  }
}

const EvidenceSchema = z.union([
  z.object({ kind: z.literal('apdu'), sw: z.union([z.literal(0x9000), z.literal(0x6985)]) }),
  z.object({ kind: z.literal('screen'), text: z.enum(RESULT_TEXT_LIST) }),
])
export type DecisionEvidence = z.infer<typeof EvidenceSchema>
export const observedFromEvidence = (ev: DecisionEvidence): ObservedDecision =>
  ev.kind === 'apdu' ? (ev.sw === 0x9000 ? 'approved' : 'rejected') : RESULT_TEXTS[ev.text].decision

export type TerminalReply = { readonly sw: 0x9000 | 0x6985 } | { readonly errorSw: number }
const TraceSchema = z.array(z.string())
const ShotSchema = z
  .string()
  .min(1)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
  .nullable()
export const DriveOutcomeSchema = z.union([
  z.object({
    kind: z.literal('decided'),
    evidence: EvidenceSchema,
    ended: ScreenSchema.nullable(),
    trace: TraceSchema,
    note: z.string().optional(),
  }),
  z.object({ kind: z.literal('stepped'), ended: ScreenSchema, trace: TraceSchema }),
  z.object({
    kind: z.literal('uncertain'),
    tapsSent: z.number().int().positive(),
    last: TapAttemptSchema,
    lastScreen: ScreenSchema.nullable(),
    detail: z.string(),
    trace: TraceSchema,
    screenshot: ShotSchema,
  }),
  z.object({ kind: z.literal('not-acted'), detail: z.string(), trace: TraceSchema, screenshot: ShotSchema }),
])
export type DriveOutcome = z.infer<typeof DriveOutcomeSchema>
type DecidedOutcome = Extract<DriveOutcome, { kind: 'decided' }>
type UncertainOutcome = Extract<DriveOutcome, { kind: 'uncertain' }>
type NotActedOutcome = Extract<DriveOutcome, { kind: 'not-acted' }>

export interface DriveObserver {
  readonly snapshot: () => number
  readonly mayInput: (forPrompt: boolean) => string | null
  readonly handoff: (snap: number, purpose: AttemptPurpose, isPrompt: boolean) => boolean
  readonly stillAttributable: () => string | null
  readonly stillBound?: () => string | null
  readonly reply: () => TerminalReply | null
}

const DIRECT_OBSERVER: DriveObserver = {
  snapshot: () => 0,
  mayInput: () => null,
  handoff: () => true,
  stillAttributable: () => null,
  reply: () => null,
}

export interface DriveOptions {
  /** How long to wait for a prompt to appear when the device is idle. */
  promptTimeoutMs?: number
  /** How long one action may take to change the screen. */
  stepTimeoutMs?: number
  maxSteps?: number
  observer?: DriveObserver
}

const operationOf = (screen: Screen): PromptOperation =>
  PUBKEY_SCREENS.has(screen.texts.join(' ')) || PUBKEY_SCREENS.has(screen.texts[0] ?? '') ? 'pubkey' : 'message'

function screenEvidence(op: PromptOperation, screen: Screen): DecisionEvidence | null {
  const joined = screen.texts.join(' ')
  return isResultText(joined) && RESULT_TEXTS[joined].operation === op ? { kind: 'screen', text: joined } : null
}

const joinNote = (prev: string | undefined, extra: string): string => (prev === undefined ? extra : `${prev}; ${extra}`)
const appendNote = (d: DecidedOutcome, ended: Screen | null, extra: string): DecidedOutcome => ({
  kind: 'decided',
  evidence: d.evidence,
  ended,
  trace: [...d.trace, extra],
  note: joinNote(d.note, extra),
})

export const LEDGER_BUTTONS = ['left', 'right', 'both', 'next', 'approve', 'dismiss'] as const
export type LedgerButton = (typeof LEDGER_BUTTONS)[number]
const MODEL_BUTTONS: Readonly<Record<LedgerModel, readonly LedgerButton[]>> = {
  nanosp: ['left', 'right', 'both'],
  nanox: ['left', 'right', 'both'],
  flex: ['next', 'approve', 'dismiss'],
  stax: ['next', 'approve', 'dismiss'],
}

function singleAction(
  model: LedgerModel,
  button: LedgerButton,
  screen: Screen,
  elements: readonly ScreenElement[],
): DeviceAction | undefined {
  if (button === 'left' || button === 'right' || button === 'both') {
    return { type: 'button', button }
  }
  const wanted: Readonly<Record<'next' | 'approve' | 'dismiss', ScreenKind>> = {
    next: 'review',
    approve: 'approve',
    dismiss: 'result',
  }
  return screen.kind === wanted[button] ? (nextAction(model, screen, elements, 'approve') ?? undefined) : undefined
}

const SINGLE_PRESS_LANDINGS: Readonly<Record<LedgerButton, ReadonlySet<ScreenKind>>> = {
  right: new Set(['review', 'approve', 'reject']),
  left: new Set(['review', 'approve']),
  both: new Set(['idle', 'result', 'review']),
  next: new Set(['review', 'approve']),
  approve: new Set(['idle', 'result', 'review']),
  dismiss: new Set(['idle', 'review']),
}

async function runDrive(
  api: SpeculosApi,
  model: LedgerModel,
  mode: { kind: 'full'; decision: Decision } | { kind: 'single'; button: LedgerButton },
  { promptTimeoutMs = 15_000, stepTimeoutMs = 15_000, maxSteps = 40, observer = DIRECT_OBSERVER }: DriveOptions,
): Promise<DriveOutcome> {
  const trace: string[] = []
  let tapsSent = 0
  let last: TapAttempt | null = null
  let lastScreen: Screen | null = null
  if (mode.kind === 'single' && !MODEL_BUTTONS[model].includes(mode.button)) {
    return {
      kind: 'not-acted',
      detail: `the ${model} takes --button ${MODEL_BUTTONS[model].join('|')}`,
      trace,
      screenshot: null,
    }
  }
  const shotIf = async (ok: boolean): Promise<string | null> => {
    if (!ok) {
      return null
    }
    const buf = await api.screenshot().catch(() => null)
    return buf !== null && buf.length > 0 ? buf.toString('base64') : null
  }
  const uncertain = (detail: string, attempt: TapAttempt, screenshot: string | null = null): UncertainOutcome => ({
    kind: 'uncertain',
    tapsSent,
    last: attempt,
    lastScreen,
    detail,
    trace,
    screenshot,
  })
  const stop = async (detail: string, takeShot: boolean): Promise<NotActedOutcome | UncertainOutcome> => {
    const shot = await shotIf(takeShot)
    return tapsSent === 0 || last === null
      ? { kind: 'not-acted', detail, trace, screenshot: shot }
      : uncertain(detail, last, shot)
  }
  const send = async (
    action: DeviceAction,
    purpose: AttemptPurpose,
    isPrompt: boolean,
    snap: number,
    screen: Screen,
  ): Promise<TapAttempt | null> => {
    if (!observer.handoff(snap, purpose, isPrompt)) {
      return null
    }
    const ack: AttemptAck = await perform(api, action).then(
      () => 'acked',
      () => 'lost',
    )
    const attempt: TapAttempt = { purpose, ack }
    tapsSent += 1
    last = attempt
    trace.push(`${JSON.stringify(screen.texts)} -> ${describeAction(action)}${ack === 'lost' ? ' (ack lost)' : ''}`)
    return attempt
  }
  const pollWait = async (deadline: number): Promise<void> =>
    wait(Math.min(POLL_MS, Math.max(1, deadline - Date.now())))
  const observe = async (
    op: PromptOperation,
    requested: Decision | null,
    attempt: TapAttempt,
  ): Promise<DecidedOutcome | UncertainOutcome> => {
    const decide = (evidence: DecisionEvidence, ended: Screen | null): DecidedOutcome => {
      const obs = observedFromEvidence(evidence)
      const exp = requested === null ? null : requested === 'approve' ? 'approved' : 'rejected'
      let note = attempt.ack === 'lost' ? 'tap acknowledgment was lost; confirmed from device' : undefined
      if (requested !== null && obs !== exp) {
        note = joinNote(note, `requested ${requested} but device ${obs}`)
      }
      if (note !== undefined) {
        trace.push(note)
      }
      return note === undefined
        ? { kind: 'decided', evidence, ended, trace }
        : { kind: 'decided', evidence, ended, trace, note }
    }
    const settleReply = (ended: Screen | null): DecidedOutcome | UncertainOutcome | null => {
      const r = observer.reply()
      return r === null
        ? null
        : 'sw' in r
          ? decide({ kind: 'apdu', sw: r.sw }, ended)
          : uncertain(`device answered terminal status 0x${r.errorSw.toString(16).padStart(4, '0')}`, attempt)
    }
    const deadline = Date.now() + stepTimeoutMs
    let lastErr: string | null = null
    for (;;) {
      const pre = settleReply(null)
      if (pre !== null) {
        return pre
      }
      const preErr = observer.stillAttributable()
      if (preErr !== null) {
        return uncertain(`${preErr} before decision was confirmed`, attempt)
      }
      let frame: Screen | null = null
      try {
        frame = classifyScreen(model, await api.screen())
        lastScreen = frame
        lastErr = null
      } catch (error) {
        lastErr = error instanceof Error ? error.message : String(error)
      }
      const post = settleReply(frame)
      if (post !== null) {
        return post
      }
      const postErr = observer.stillAttributable()
      if (postErr !== null) {
        return uncertain(`${postErr} before decision was confirmed`, attempt)
      }
      if (frame !== null) {
        const ev = screenEvidence(op, frame)
        if (ev !== null) {
          return decide(ev, frame)
        }
      }
      if (Date.now() >= deadline) {
        const shot = await shotIf(observer.stillAttributable() === null)
        const why =
          lastErr !== null
            ? `after ${attempt.ack === 'lost' ? 'lost tap acknowledgment' : 'deciding input'}; last screen read failed: ${lastErr}`
            : `on ${model} within ${stepTimeoutMs} ms; last screen ${JSON.stringify(lastScreen?.texts ?? [])}`
        return uncertain(`decision not confirmed ${why}`, attempt, shot)
      }
      await pollWait(deadline)
    }
  }
  const cleanup = async (decided: DecidedOutcome, op: PromptOperation): Promise<DecidedOutcome> => {
    const expected = observedFromEvidence(decided.evidence)
    const deadline = Date.now() + stepTimeoutMs
    const skipped = 'skipped remaining result cleanup because the device or owner changed'
    let dismissed = false
    let ended = decided.ended
    try {
      for (;;) {
        if (observer.stillAttributable() !== null) {
          return appendNote(decided, ended, skipped)
        }
        const snap = observer.snapshot()
        const screen = classifyScreen(model, await api.screen())
        ended = screen
        if (LEFT_ALONE.has(screen.kind)) {
          const line = screen.kind === 'idle' ? 'idle' : `next prompt left alone: ${JSON.stringify(screen.texts)}`
          return { ...decided, ended: screen, trace: [...decided.trace, line] }
        }
        if (observer.stillAttributable() !== null) {
          return appendNote(decided, screen, skipped)
        }
        if (isTouchLedger(model) && !dismissed && screen.kind === 'result') {
          const matched = screenEvidence(op, screen)
          if (matched !== null && observedFromEvidence(matched) === expected && observer.mayInput(false) === null) {
            const att = await send(
              { type: 'tap', ...TOUCH_DISMISS[model], delay: TAP_DELAY, label: 'dismiss' },
              'dismiss',
              false,
              snap,
              screen,
            )
            if (att === null || att.ack === 'lost') {
              return appendNote(decided, screen, att === null ? skipped : 'result dismissal acknowledgment was lost')
            }
            dismissed = true
            continue
          }
        }
        if (Date.now() >= deadline) {
          return appendNote(
            decided,
            screen,
            `the ${model} remained on ${screen.kind} ${JSON.stringify(screen.texts)} after the decision`,
          )
        }
        await pollWait(deadline)
      }
    } catch (error) {
      return appendNote(
        decided,
        ended,
        `result cleanup stopped on screen read error: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  const waitChange = async (
    before: Screen,
    action: DeviceAction,
    attempt: TapAttempt,
  ): Promise<Screen | UncertainOutcome> => {
    const stillBound = observer.stillBound ?? observer.stillAttributable
    const beforeKey = JSON.stringify(before.texts)
    const deadline = Date.now() + stepTimeoutMs
    for (;;) {
      const preErr = stillBound()
      if (preErr !== null) {
        return uncertain(preErr, attempt)
      }
      const screen = classifyScreen(model, await api.screen())
      lastScreen = screen
      const postErr = stillBound()
      if (postErr !== null) {
        return uncertain(postErr, attempt)
      }
      const changed = JSON.stringify(screen.texts) !== beforeKey
      if (changed && screen.kind !== 'unknown') {
        return screen
      }
      if (Date.now() >= deadline) {
        const detail =
          changed && screen.kind === 'unknown'
            ? `after ${describeAction(action)} the ${model} shows a screen the driver doesn't handle: ${JSON.stringify(screen.texts)}`
            : `the ${model} screen did not change after ${describeAction(action)}`
        return uncertain(detail, attempt, await shotIf(observer.stillAttributable() === null))
      }
      await pollWait(deadline)
    }
  }
  try {
    let deadline = Date.now() + promptTimeoutMs
    while (tapsSent < maxSteps) {
      const preInputErr = observer.mayInput(tapsSent > 0)
      if (preInputErr !== null) {
        return await stop(preInputErr, false)
      }
      const snapBefore = observer.snapshot()
      const elements = await api.screen()
      const snapAfter = observer.snapshot()
      const screen = classifyScreen(model, elements)
      lastScreen = screen
      const isPrompt = PROMPT_KINDS.has(screen.kind)
      const postInputErr = observer.mayInput(isPrompt || tapsSent > 0)
      if (postInputErr !== null) {
        return await stop(postInputErr, false)
      }
      if (snapBefore !== snapAfter || screen.kind === 'unknown') {
        if (Date.now() >= deadline) {
          const msg =
            snapBefore !== snapAfter
              ? `the ${model} exchange changed while reading the screen`
              : `the ${model} shows a screen the driver doesn't handle: ${JSON.stringify(screen.texts)}`
          return await stop(msg, snapBefore === snapAfter)
        }
        await wait(POLL_MS)
        continue
      }
      const action =
        mode.kind === 'full'
          ? nextAction(model, screen, elements, mode.decision)
          : screen.kind === 'idle'
            ? null
            : singleAction(model, mode.button, screen, elements)
      if (action === undefined) {
        return await stop(
          mode.kind === 'full'
            ? `the ${model} shows a screen the driver doesn't handle for ${mode.decision}: ${JSON.stringify(screen.texts)}`
            : `--button ${mode.button} doesn't fit the ${screen.kind} screen ${JSON.stringify(screen.texts)}`,
          true,
        )
      }
      if (action === null) {
        if (Date.now() >= deadline) {
          return await stop(`no prompt appeared on the ${model} within ${promptTimeoutMs} ms`, true)
        }
        await wait(POLL_MS)
        continue
      }
      const purpose = purposeOf(model, screen.kind, action)
      const attempt = await send(action, purpose, isPrompt, snapAfter, screen)
      if (attempt === null) {
        const err = observer.mayInput(isPrompt || tapsSent > 0)
        if (err !== null || Date.now() >= deadline) {
          return await stop(err ?? 'the device exchange changed before input', false)
        }
        await wait(POLL_MS)
        continue
      }
      if (purpose === 'decide') {
        const op = operationOf(screen)
        const observed = await observe(
          op,
          mode.kind === 'full' ? mode.decision : mode.button === 'approve' ? 'approve' : null,
          attempt,
        )
        return mode.kind === 'full' && observed.kind === 'decided' ? await cleanup(observed, op) : observed
      }
      if (attempt.ack === 'lost') {
        return uncertain(
          `${describeAction(action)} acknowledgment was lost`,
          attempt,
          await shotIf(observer.stillAttributable() === null),
        )
      }
      const next = await waitChange(screen, action, attempt)
      if ('tapsSent' in next) {
        return next
      }
      if (mode.kind === 'single') {
        if (!SINGLE_PRESS_LANDINGS[mode.button].has(next.kind)) {
          return uncertain(
            `after ${describeAction(action)} the ${model} shows a ${next.kind} screen, which --button ${mode.button} can't lead to: ${JSON.stringify(next.texts)}`,
            attempt,
            await shotIf(observer.stillAttributable() === null),
          )
        }
        return { kind: 'stepped', ended: next, trace }
      }
      deadline = Date.now() + promptTimeoutMs
    }
    return await stop(`gave up after ${maxSteps} steps`, true)
  } catch (error) {
    return stop(
      `could not read the ${model} screen: ${error instanceof Error ? error.message : String(error)}`,
      tapsSent === 0 ? observer.mayInput(false) === null : observer.stillAttributable() === null,
    )
  }
}

/**
 * Drives the prompt on screen through `decision`, confirms from device evidence, then clears a Flex result screen or
 * waits for a Nano result screen to leave.
 */
export async function drivePrompt(
  api: SpeculosApi,
  model: LedgerModel,
  decision: Decision,
  options: DriveOptions = {},
): Promise<DriveOutcome> {
  return runDrive(api, model, { kind: 'full', decision }, options)
}

/**
 * Sends at most one button press or Flex tap. Deciding inputs return `decided` as soon as device evidence arrives
 * (leaving any Flex result screen up); non-deciding inputs return `stepped` on a valid landing.
 */
export async function pressOnce(
  api: SpeculosApi,
  model: LedgerModel,
  button: LedgerButton,
  options: DriveOptions = {},
): Promise<DriveOutcome> {
  return runDrive(api, model, { kind: 'single', button }, options)
}
