import { crc32, inflateSync } from 'node:zlib'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { wait } from '../run'

export const TREZOR_BUTTONS = ['yes', 'no', 'info', 'next', 'back', 'middle'] as const
export type TrezorButton = (typeof TREZOR_BUTTONS)[number]

export const TrezorLayoutSchema = z.object({
  layout_type: z.string(),
  main_component: z.string(),
  title: z.string().default(''),
  subtitle: z.string().default(''),
  text_content: z.string().default(''),
  all_components: z.array(z.string()).default([]),
  page_count: z.number().int().nonnegative().default(1),
  button_request_code: z.string().nullable().optional(),
  /** Trezor One only: ButtonRequest count and framebuffer hash, since its legacy firmware has no layout tokens. */
  frame: z.string().optional(),
})
export type TrezorLayout = z.infer<typeof TrezorLayoutSchema>

export const TrezorHealthSchema = z.object({
  ok: z.boolean(),
  model: z.string().optional(),
  elf_sha256: z.string().optional(),
  screen: TrezorLayoutSchema.nullable().optional(),
  error: z.string().optional(),
})
export type TrezorHealth = z.infer<typeof TrezorHealthSchema>

export const TrezorFeaturesSchema = z.object({
  vendor: z.string().nullable().optional(),
  major_version: z.number().int().nullable().optional(),
  minor_version: z.number().int().nullable().optional(),
  patch_version: z.number().int().nullable().optional(),
  device_id: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
  initialized: z.boolean().nullable().optional(),
  pin_protection: z.boolean().nullable().optional(),
  passphrase_protection: z.boolean().nullable().optional(),
  model: z.string().nullable().optional(),
  internal_model: z.string().nullable().optional(),
  fw_vendor: z.string().nullable().optional(),
  unlocked: z.boolean().nullable().optional(),
  session_id: z.string().nullable().optional(),
  capabilities: z.array(z.string()).optional(),
})
export type TrezorFeatures = z.infer<typeof TrezorFeaturesSchema>

export const TrezorPublicKeySchema = z.object({
  xpub: z.string(),
  root_fingerprint: z.string().nullable().optional(),
  descriptor: z.string().nullable().optional(),
  node: z.object({
    depth: z.number().int(),
    fingerprint: z.number().int(),
    child_num: z.number().int(),
    chain_code: z.string(),
    public_key: z.string(),
  }),
})
export type TrezorPublicKey = z.infer<typeof TrezorPublicKeySchema>

export const TrezorSignMessageSchema = z.object({
  address: z.string(),
  signature: z.string(),
  signature_hex: z.string(),
})
export type TrezorSignMessage = z.infer<typeof TrezorSignMessageSchema>

export const TrezorLoadSchema = z.object({
  ok: z.boolean(),
  label: z.string().nullable().optional(),
  initialized: z.boolean().nullable().optional(),
  model: z.string().nullable().optional(),
  internal_model: z.string().nullable().optional(),
})
export type TrezorLoadResult = z.infer<typeof TrezorLoadSchema>

const TrezorCancelSchema = z.object({
  ok: z.boolean(),
  screen: TrezorLayoutSchema.optional(),
})

const ErrorBodySchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

export class TrezorAgentError extends Error {
  public readonly status: number
  public readonly code: string | undefined

  public constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'TrezorAgentError'
    this.status = status
    this.code = code
  }
}

export interface TrezorPublicKeyRequest {
  path: string
  coin_name?: string
  script_type?: 'SPENDADDRESS' | 'SPENDMULTISIG' | 'SPENDWITNESS' | 'SPENDP2SHWITNESS' | 'SPENDTAPROOT'
  show_display?: boolean
  ignore_xpub_magic?: boolean
}

export interface TrezorSignMessageRequest {
  path: string
  message: string
  coin_name?: string
  script_type?: 'SPENDADDRESS' | 'SPENDMULTISIG' | 'SPENDWITNESS' | 'SPENDP2SHWITNESS' | 'SPENDTAPROOT'
  no_script_type?: boolean
}

export interface TrezorAgentApi {
  health: () => Promise<TrezorHealth>
  features: () => Promise<TrezorFeatures>
  load: (mnemonic: string, label?: string) => Promise<TrezorLoadResult>
  publicKey: (req: TrezorPublicKeyRequest) => Promise<TrezorPublicKey>
  signMessage: (req: TrezorSignMessageRequest) => Promise<TrezorSignMessage>
  screen: (timeoutMs?: number) => Promise<TrezorLayout>
  press: (button: TrezorButton, waitChange?: boolean) => Promise<TrezorLayout>
  screenshot: () => Promise<Buffer>
  cancel: () => Promise<void>
}

type TrezorPostBody =
  | { mnemonic: string; label: string }
  | TrezorPublicKeyRequest
  | TrezorSignMessageRequest
  | { button: TrezorButton; wait: boolean }

export function trezorAgentApi(baseUrl: string, token: string): TrezorAgentApi {
  const call = async (path: string, init: RequestInit = {}, auth = true, timeoutMs = 60_000): Promise<Response> => {
    const headers = new Headers(init.headers)
    if (auth) {
      headers.set('Authorization', `Bearer ${token}`)
    }
    if (init.body !== undefined) {
      headers.set('content-type', 'application/json')
    }
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      let message = `Trezor agent ${init.method ?? 'GET'} ${path} answered HTTP ${response.status}`
      let code: string | undefined
      try {
        const parsed = parseUnknown(ErrorBodySchema, await response.json())
        if (parsed.isOk()) {
          message = parsed.unwrap().error
          code = parsed.unwrap().code
        }
      } catch {
        // Keep HTTP status fallback
      }
      throw new TrezorAgentError(response.status, message, code)
    }
    return response
  }

  const getJson = async <T>(path: string, schema: z.ZodType<T>, auth = true, timeoutMs = 15_000): Promise<T> => {
    const response = await call(path, { method: 'GET' }, auth, timeoutMs)
    const parsed = parseUnknown(schema, await response.json())
    if (parsed.isErr()) {
      throw new Error(`Trezor agent GET ${path} returned unexpected JSON: ${parsed.unwrapErr().message}`)
    }
    return parsed.unwrap()
  }

  const postJson = async <T>(
    path: string,
    body: TrezorPostBody,
    schema: z.ZodType<T>,
    timeoutMs = 120_000,
  ): Promise<T> => {
    const response = await call(path, { method: 'POST', body: JSON.stringify(body) }, true, timeoutMs)
    const parsed = parseUnknown(schema, await response.json())
    if (parsed.isErr()) {
      throw new Error(`Trezor agent POST ${path} returned unexpected JSON: ${parsed.unwrapErr().message}`)
    }
    return parsed.unwrap()
  }

  return {
    health: async () => getJson('/health', TrezorHealthSchema, false, 5_000),
    features: async () => getJson('/features', TrezorFeaturesSchema),
    load: async (mnemonic, label = 'Verify Trezor') => postJson('/load', { mnemonic, label }, TrezorLoadSchema),
    publicKey: async (req) => postJson('/public-key', req, TrezorPublicKeySchema),
    signMessage: async (req) => postJson('/sign-message', req, TrezorSignMessageSchema),
    screen: async (timeoutMs) => getJson('/screen', TrezorLayoutSchema, true, timeoutMs ?? 15_000),
    press: async (button, waitChange = false) =>
      postJson('/press', { button, wait: waitChange }, TrezorLayoutSchema, 15_000),
    screenshot: async () =>
      Buffer.from(await (await call('/screenshot', { method: 'GET' }, true, 15_000)).arrayBuffer()),
    cancel: async () => {
      const response = await call('/cancel', { method: 'POST', body: '{}' }, true, 15_000)
      const parsed = parseUnknown(TrezorCancelSchema, await response.json())
      if (parsed.isErr()) {
        throw new Error(`Trezor agent POST /cancel returned unexpected JSON: ${parsed.unwrapErr().message}`)
      }
      const result = parsed.unwrap()
      if (!result.ok) {
        const component = result.screen?.main_component ?? 'unknown'
        throw new TrezorAgentError(
          500,
          `Trezor prompt did not return to Homescreen after cancel (screen=${component})`,
          'Device_CancelFailed',
        )
      }
    },
  }
}

export const TREZOR_SCREEN_KINDS = ['idle', 'review', 'confirm', 'unknown'] as const
export type TrezorScreenKind = (typeof TREZOR_SCREEN_KINDS)[number]

export interface TrezorScreen {
  kind: TrezorScreenKind
  layoutType: string
  mainComponent: string
  components: string[]
  buttonRequestCode?: string | null
  /** Evidence-only text from the layout; never used for classification. */
  texts: string[]
}

function evidenceTexts(layout: TrezorLayout): string[] {
  return [layout.title, layout.subtitle, layout.text_content].filter((part) => part.trim() !== '')
}

const BLOCKED_COMPONENTS = new Set(['Lockscreen', 'PinKeyboard', 'PassphraseKeyboard'])
const DANGER_WARNING_CODES = new Set(['UnknownDerivationPath', 'Warning'])
const BOLT_QUIT_ALLOWED_COMPONENTS = new Set([
  'IconDialog',
  'BlendedImage',
  'Paragraphs',
  'FixedHeightBar',
  'Split',
  'Button',
])
const BOLT_QUIT_REQUIRED_COMPONENTS = ['IconDialog', 'FixedHeightBar', 'Split', 'Button'] as const

function hasBlockedComponent(layout: TrezorLayout): boolean {
  return BLOCKED_COMPONENTS.has(layout.main_component) || layout.all_components.some((c) => BLOCKED_COMPONENTS.has(c))
}

function hasDangerWarningCode(screen: TrezorScreen): boolean {
  return (
    screen.buttonRequestCode !== undefined &&
    screen.buttonRequestCode !== null &&
    DANGER_WARNING_CODES.has(screen.buttonRequestCode)
  )
}

function isDeliziaWarningMenu(screen: TrezorScreen): boolean {
  return (
    screen.layoutType === 'Delizia' &&
    screen.mainComponent === 'Frame' &&
    screen.components.includes('VerticalMenu') &&
    hasDangerWarningCode(screen)
  )
}

function isBoltQuitDialog(before: TrezorLayout, after: TrezorLayout): boolean {
  if (before.layout_type !== 'Bolt' || after.layout_type !== 'Bolt') {
    return false
  }
  if (after.main_component !== 'IconDialog' || hasBlockedComponent(after)) {
    return false
  }
  const comps = new Set(after.all_components)
  if (
    BOLT_QUIT_REQUIRED_COMPONENTS.some((required) => !comps.has(required)) ||
    after.all_components.some((c) => !BOLT_QUIT_ALLOWED_COMPONENTS.has(c))
  ) {
    return false
  }
  if (after.page_count !== 1) {
    return false
  }
  return (after.button_request_code ?? null) === (before.button_request_code ?? null)
}

export function classifyTrezorScreen(layout: TrezorLayout): TrezorScreen {
  const mc = layout.main_component
  const comps = new Set(layout.all_components)
  const buttonRequestCode = layout.button_request_code ?? null
  const base = {
    layoutType: layout.layout_type,
    mainComponent: mc,
    components: [...layout.all_components],
    buttonRequestCode,
    texts: evidenceTexts(layout),
  }

  if (mc === 'Homescreen') {
    return { ...base, kind: 'idle' }
  }
  if (mc === '' || BLOCKED_COMPONENTS.has(mc) || [...comps].some((c) => BLOCKED_COMPONENTS.has(c))) {
    return { ...base, kind: 'unknown' }
  }

  if (layout.layout_type === 'Delizia') {
    const isConfirm = comps.has('PromptScreen') || comps.has('TapToConfirm') || comps.has('HoldToConfirm')
    if ((mc === 'Frame' || mc === 'PromptScreen') && isConfirm) {
      return { ...base, kind: 'confirm' }
    }
    if (
      mc === 'Frame' &&
      comps.has('VerticalMenu') &&
      buttonRequestCode !== null &&
      DANGER_WARNING_CODES.has(buttonRequestCode)
    ) {
      return { ...base, kind: 'confirm' }
    }
    if (mc === 'Frame' && comps.has('SwipeContent')) {
      return { ...base, kind: 'review' }
    }
    return { ...base, kind: 'unknown' }
  }

  if (layout.layout_type === 'Caesar') {
    if ((mc === 'ScrollableFrame' || mc === 'Frame') && comps.has('HoldToConfirm')) {
      return { ...base, kind: 'confirm' }
    }
    if (mc === 'ScrollableFrame' && comps.has('ButtonPage')) {
      return { ...base, kind: 'review' }
    }
    return { ...base, kind: 'unknown' }
  }

  if (layout.layout_type === 'Bolt') {
    if (mc === 'Frame' && comps.has('HoldToConfirm')) {
      return { ...base, kind: 'confirm' }
    }
    if ((mc === 'Frame' || mc === 'ButtonPage') && comps.has('ButtonPage')) {
      return { ...base, kind: 'review' }
    }
    return { ...base, kind: 'unknown' }
  }

  // Safe 7: every public-key and message prompt is a TextScreen whose action bar confirms each page.
  if (layout.layout_type === 'Eckhart') {
    return mc === 'TextScreen' && comps.has('ActionBar') ? { ...base, kind: 'review' } : { ...base, kind: 'unknown' }
  }

  // Trezor One: the agent reports an unanswered ButtonRequest as LegacyPrompt, confirmed with the right button.
  if (layout.layout_type === 'Legacy') {
    return mc === 'LegacyPrompt' ? { ...base, kind: 'review' } : { ...base, kind: 'unknown' }
  }

  return { ...base, kind: 'unknown' }
}

type ApproveRole =
  | 'idle'
  | 'unknown'
  | 'delizia-warning-review'
  | 'delizia-warning-menu'
  | 'warning-review'
  | 'review-swipe'
  | 'review-yes'
  | 'confirm'

type PressableApproveRole = Exclude<ApproveRole, 'idle' | 'unknown'>

const ALLOWED_APPROVE_SUCCESSORS: Readonly<Record<PressableApproveRole, ReadonlySet<ApproveRole>>> = {
  'delizia-warning-review': new Set<ApproveRole>(['delizia-warning-menu']),
  'delizia-warning-menu': new Set<ApproveRole>(['review-swipe', 'review-yes']),
  'warning-review': new Set<ApproveRole>(['review-swipe', 'review-yes', 'confirm']),
  'review-swipe': new Set<ApproveRole>(['review-swipe', 'review-yes', 'confirm']),
  'review-yes': new Set<ApproveRole>(['review-swipe', 'review-yes', 'confirm', 'idle']),
  confirm: new Set<ApproveRole>(['idle']),
}

function approveRoleForScreen(screen: TrezorScreen): ApproveRole {
  if (screen.kind === 'idle') {
    return 'idle'
  }
  if (screen.kind === 'unknown') {
    return 'unknown'
  }
  if (isDeliziaWarningMenu(screen)) {
    return 'delizia-warning-menu'
  }
  if (screen.kind === 'confirm') {
    return 'confirm'
  }
  const button = approveButtonForScreen(screen)
  if (hasDangerWarningCode(screen)) {
    return button === 'info' ? 'delizia-warning-review' : 'warning-review'
  }
  return button === 'next' ? 'review-swipe' : 'review-yes'
}

/** Picks the next button to advance or confirm a classified Trezor prompt screen. */
export function approveButtonForScreen(screen: TrezorScreen): TrezorButton | null {
  if (screen.kind === 'idle' || screen.kind === 'unknown') {
    return null
  }
  const comps = new Set(screen.components)
  if (screen.kind === 'review' && comps.has('SwipeContent') && !comps.has('PromptScreen')) {
    if (screen.layoutType === 'Delizia' && hasDangerWarningCode(screen)) {
      return 'info'
    }
    return 'next'
  }
  return 'yes'
}

export type TrezorDriveOutcome =
  | { kind: 'decided'; action: 'approve' | 'reject'; steps: number; ended: TrezorScreen; trace: string[] }
  | { kind: 'stepped'; button: TrezorButton; ended: TrezorScreen; trace: string[] }
  | { kind: 'stopped'; detail: string; ended: TrezorScreen | null; trace: string[]; screenshot: string | null }

export type TrezorPromptMethod = 'getPublicKey' | 'selectAccount' | 'signMessage'

const ALLOWED_BUTTON_REQUEST_CODES: Readonly<Record<TrezorPromptMethod, ReadonlySet<string>>> = {
  getPublicKey: new Set(['PublicKey', 'Address', 'UnknownDerivationPath', 'Warning', 'Other']),
  selectAccount: new Set(['PublicKey', 'Address', 'UnknownDerivationPath', 'Warning', 'Other']),
  signMessage: new Set(['SignMessage', 'Address', 'UnknownDerivationPath', 'Warning', 'Other']),
}

const ALLOWED_PROMPT_KINDS: ReadonlySet<TrezorScreen['kind']> = new Set<TrezorScreen['kind']>(['review', 'confirm'])

export function isScreenAllowedForMethod(screen: TrezorScreen, method: TrezorPromptMethod): boolean {
  if (!ALLOWED_PROMPT_KINDS.has(screen.kind)) {
    return false
  }
  const code = screen.buttonRequestCode
  if (code === null || code === undefined || code === '') {
    return true
  }
  return ALLOWED_BUTTON_REQUEST_CODES[method].has(code)
}

export interface TrezorDriveOptions {
  waitPromptMs?: number
  stepTimeoutMs?: number
  pollMs?: number
  maxSteps?: number
  expectedMethod?: TrezorPromptMethod
  shouldContinue?: () => boolean
  beforePress?: () => void
}

const DEFAULT_WAIT_PROMPT_MS = 5_000
const DEFAULT_STEP_TIMEOUT_MS = 10_000
const DEFAULT_POLL_MS = 80
const DEFAULT_MAX_STEPS = 20

function layoutFingerprint(layout: TrezorLayout): string {
  return JSON.stringify([
    layout.layout_type,
    layout.main_component,
    layout.title,
    layout.subtitle,
    layout.text_content,
    layout.all_components,
    layout.page_count,
    layout.frame ?? null,
  ])
}

async function safeScreenshotBase64(api: TrezorAgentApi): Promise<string | null> {
  try {
    return (await api.screenshot()).toString('base64')
  } catch {
    return null
  }
}

function isTransientTransition(layout: TrezorLayout): boolean {
  if (
    layout.all_components.length === 0 &&
    (layout.main_component === '' || layout.main_component === 'no main component')
  ) {
    return true
  }
  return layout.all_components.includes('StatusScreen')
}

type ScreenReadResult = { ok: true; layout: TrezorLayout } | { ok: false }

async function readScreenBefore(api: TrezorAgentApi, deadline: number): Promise<ScreenReadResult> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    return { ok: false }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const read = async (): Promise<ScreenReadResult> => {
    try {
      const layout = await api.screen(remaining)
      return Date.now() <= deadline ? { ok: true, layout } : { ok: false }
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { ok: false }
      }
      throw error
    }
  }
  try {
    return await Promise.race<ScreenReadResult>([
      read(),
      new Promise<ScreenReadResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({ ok: false })
        }, remaining)
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

async function waitForLayoutChange(
  api: TrezorAgentApi,
  previousFingerprint: string,
  timeoutMs: number,
  pollMs: number,
): Promise<TrezorLayout | null> {
  const deadline = Date.now() + timeoutMs
  const first = await readScreenBefore(api, deadline)
  if (!first.ok) {
    return null
  }
  let latest = first.layout
  while (
    (layoutFingerprint(latest) === previousFingerprint || isTransientTransition(latest)) &&
    Date.now() < deadline
  ) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      break
    }
    await wait(Math.min(pollMs, remaining))
    const next = await readScreenBefore(api, deadline)
    if (!next.ok) {
      break
    }
    latest = next.layout
  }
  return latest
}

/**
 * Carries an on-device Trezor prompt through to approval (`approve`) or rejects it once (`reject`).
 * Waits on layout state transitions rather than fixed sleeps, refuses when no prompt is on screen,
 * and stops fail-closed on any unknown screen.
 */
export async function driveTrezorPrompt(
  api: TrezorAgentApi,
  action: 'approve' | 'reject',
  options: TrezorDriveOptions = {},
): Promise<TrezorDriveOutcome> {
  const waitPromptMs = options.waitPromptMs ?? DEFAULT_WAIT_PROMPT_MS
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS
  const trace: string[] = []

  const promptDeadline = Date.now() + waitPromptMs
  const firstRead = await readScreenBefore(api, promptDeadline)
  if (!firstRead.ok) {
    return {
      kind: 'stopped',
      detail: `no prompt on Trezor screen within ${waitPromptMs} ms (screen read timed out)`,
      ended: null,
      trace,
      screenshot: await safeScreenshotBase64(api),
    }
  }
  let layout = firstRead.layout
  let screen = classifyTrezorScreen(layout)
  while (screen.kind === 'idle' || isTransientTransition(layout)) {
    const remaining = promptDeadline - Date.now()
    if (remaining <= 0) {
      break
    }
    await wait(Math.min(pollMs, remaining))
    const nextRead = await readScreenBefore(api, promptDeadline)
    if (!nextRead.ok) {
      const inTransition = isTransientTransition(layout)
      return {
        kind: 'stopped',
        detail: inTransition
          ? `Trezor screen stayed in transition after ${waitPromptMs} ms (${screen.mainComponent || 'empty'}, components=${JSON.stringify(screen.components)})`
          : `no prompt on Trezor screen after ${waitPromptMs} ms (screen read timed out)`,
        ended: screen,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    layout = nextRead.layout
    screen = classifyTrezorScreen(layout)
  }

  if (screen.kind === 'idle') {
    return {
      kind: 'stopped',
      detail: `no prompt on Trezor screen after ${waitPromptMs} ms (screen is idle)`,
      ended: screen,
      trace,
      screenshot: null,
    }
  }
  if (isTransientTransition(layout)) {
    return {
      kind: 'stopped',
      detail: `Trezor screen stayed in transition after ${waitPromptMs} ms (${screen.mainComponent || 'empty'}, components=${JSON.stringify(screen.components)})`,
      ended: screen,
      trace,
      screenshot: await safeScreenshotBase64(api),
    }
  }
  if (screen.kind === 'unknown') {
    return {
      kind: 'stopped',
      detail: `unknown Trezor screen (${screen.mainComponent || 'empty'}, components=${JSON.stringify(screen.components)})`,
      ended: screen,
      trace,
      screenshot: await safeScreenshotBase64(api),
    }
  }
  if (options.expectedMethod !== undefined && !isScreenAllowedForMethod(screen, options.expectedMethod)) {
    return {
      kind: 'stopped',
      detail: `unexpected Trezor screen for ${options.expectedMethod} (buttonRequestCode=${String(screen.buttonRequestCode)}, mainComponent=${screen.mainComponent || 'empty'})`,
      ended: screen,
      trace,
      screenshot: await safeScreenshotBase64(api),
    }
  }

  if (action === 'reject') {
    const beforeLayout = layout
    const beforeFp = layoutFingerprint(beforeLayout)
    trace.push(`${screen.kind} (${screen.mainComponent}) -> no`)
    options.beforePress?.()
    await api.press('no', false)
    let afterLayout = await waitForLayoutChange(api, beforeFp, stepTimeoutMs, pollMs)
    let steps = 1
    if (afterLayout === null) {
      return {
        kind: 'stopped',
        detail: `Trezor screen read timed out after reject`,
        ended: null,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    if (layoutFingerprint(afterLayout) === beforeFp) {
      const stuck = classifyTrezorScreen(afterLayout)
      return {
        kind: 'stopped',
        detail: `Trezor screen did not change after reject (${stuck.mainComponent || 'empty'})`,
        ended: stuck,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    if (isBoltQuitDialog(beforeLayout, afterLayout)) {
      const confirmFp = layoutFingerprint(afterLayout)
      trace.push(`confirm (${afterLayout.main_component}) -> yes`)
      options.beforePress?.()
      await api.press('yes', false)
      steps += 1
      afterLayout = await waitForLayoutChange(api, confirmFp, stepTimeoutMs, pollMs)
      if (afterLayout === null) {
        return {
          kind: 'stopped',
          detail: `Trezor Quit dialog screen read timed out after confirming reject`,
          ended: null,
          trace,
          screenshot: await safeScreenshotBase64(api),
        }
      }
      if (layoutFingerprint(afterLayout) === confirmFp) {
        const stuck = classifyTrezorScreen(afterLayout)
        return {
          kind: 'stopped',
          detail: `Trezor Quit dialog did not close after confirming reject (${stuck.mainComponent || 'empty'})`,
          ended: stuck,
          trace,
          screenshot: await safeScreenshotBase64(api),
        }
      }
    }
    const ended = classifyTrezorScreen(afterLayout)
    if (ended.kind !== 'idle') {
      return {
        kind: 'stopped',
        detail: `Trezor did not leave prompt after reject (now ${ended.kind}: ${ended.mainComponent || 'empty'}, components=${JSON.stringify(ended.components)}, code=${String(ended.buttonRequestCode ?? null)}, pages=${String(afterLayout.page_count)})`,
        ended,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    return { kind: 'decided', action: 'reject', steps, ended, trace }
  }

  let steps = 0
  while (steps < maxSteps) {
    if (options.shouldContinue?.() === false) {
      return {
        kind: 'stopped',
        detail: 'auto-approve cancelled by manual takeover, call transition, or bridge shutdown',
        ended: screen,
        trace,
        screenshot: null,
      }
    }
    if (options.expectedMethod !== undefined && !isScreenAllowedForMethod(screen, options.expectedMethod)) {
      return {
        kind: 'stopped',
        detail: `unexpected Trezor screen for ${options.expectedMethod} (buttonRequestCode=${String(screen.buttonRequestCode)}, mainComponent=${screen.mainComponent || 'empty'})`,
        ended: screen,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    const role = approveRoleForScreen(screen)
    const button = approveButtonForScreen(screen)
    if (role === 'unknown' || role === 'idle' || button === null) {
      return {
        kind: 'stopped',
        detail: `no approve action for Trezor screen ${screen.kind} (${screen.mainComponent || 'empty'}, components=${JSON.stringify(screen.components)})`,
        ended: screen,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    const allowedSuccessors = ALLOWED_APPROVE_SUCCESSORS[role]
    const beforeFp = layoutFingerprint(layout)
    const codeTag = hasDangerWarningCode(screen) ? ` [${screen.buttonRequestCode ?? ''}]` : ''
    trace.push(`${screen.kind} (${screen.mainComponent})${codeTag} -> ${button}`)
    options.beforePress?.()
    await api.press(button, false)
    steps += 1
    const nextLayout = await waitForLayoutChange(api, beforeFp, stepTimeoutMs, pollMs)
    if (nextLayout === null) {
      return {
        kind: 'stopped',
        detail: `Trezor screen read timed out after pressing ${button}`,
        ended: null,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    const nextScreen = classifyTrezorScreen(nextLayout)
    if (isTransientTransition(nextLayout)) {
      return {
        kind: 'stopped',
        detail: `Trezor screen stayed in transition after pressing ${button} (${nextScreen.mainComponent || 'empty'}, components=${JSON.stringify(nextScreen.components)})`,
        ended: nextScreen,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    const nextRole = approveRoleForScreen(nextScreen)
    if (!allowedSuccessors.has(nextRole)) {
      return {
        kind: 'stopped',
        detail: `unexpected successor after ${role} (${button}): expected ${[...allowedSuccessors].join(' | ')}, got ${nextRole} (${nextScreen.mainComponent || 'empty'}, components=${JSON.stringify(nextScreen.components)})`,
        ended: nextScreen,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    if (nextRole === 'idle') {
      return { kind: 'decided', action: 'approve', steps, ended: nextScreen, trace }
    }
    if (layoutFingerprint(nextLayout) === beforeFp) {
      return {
        kind: 'stopped',
        detail: `Trezor screen did not advance after pressing ${button} (${nextScreen.mainComponent})`,
        ended: nextScreen,
        trace,
        screenshot: await safeScreenshotBase64(api),
      }
    }
    layout = nextLayout
    screen = nextScreen
  }

  return {
    kind: 'stopped',
    detail: `Trezor prompt did not finish within ${maxSteps} steps (last screen: ${screen.kind} ${screen.mainComponent})`,
    ended: screen,
    trace,
    screenshot: await safeScreenshotBase64(api),
  }
}

/** Sends a single button/swipe step for debugging (`emulator press --device trezor --button <button>`). */
export async function pressTrezorOnce(
  api: TrezorAgentApi,
  button: TrezorButton,
  options: Pick<TrezorDriveOptions, 'beforePress'> = {},
): Promise<TrezorDriveOutcome> {
  const before = classifyTrezorScreen(await api.screen())
  options.beforePress?.()
  const afterLayout = await api.press(button, false)
  const ended = classifyTrezorScreen(afterLayout)
  return {
    kind: 'stepped',
    button,
    ended,
    trace: [`${before.kind} (${before.mainComponent}) -> ${button}`],
  }
}

/** Polls until the Trezor emulator reports idle (Homescreen) on `/health`. */
export async function waitForTrezorIdle(api: TrezorAgentApi, timeoutMs = 30_000, pollMs = 150): Promise<TrezorHealth> {
  const deadline = Date.now() + timeoutMs
  let lastError = 'not answering'
  while (Date.now() < deadline) {
    try {
      const health = await api.health()
      if (health.ok && health.screen !== null && health.screen !== undefined) {
        const classified = classifyTrezorScreen(health.screen)
        if (classified.kind === 'idle') {
          return health
        }
        lastError = `screen is ${classified.kind} (${classified.mainComponent})`
      } else {
        lastError = health.error ?? 'emulator not ready'
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await wait(Math.min(pollMs, Math.max(1, deadline - Date.now())))
  }
  throw new Error(`Trezor emulator did not reach idle within ${timeoutMs} ms (${lastError})`)
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_COLOR_CHANNELS = new Map<number, number>([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
])
const PNG_VALID_DEPTHS = new Map<number, ReadonlySet<number>>([
  [0, new Set([1, 2, 4, 8, 16])],
  [2, new Set([8, 16])],
  [3, new Set([1, 2, 4, 8])],
  [4, new Set([8, 16])],
  [6, new Set([8, 16])],
])
const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
]

function validatePngScanlines(
  raw: Buffer,
  width: number,
  height: number,
  channels: number,
  bitDepth: number,
  interlace: number,
): string | null {
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8)
    const stride = 1 + rowBytes
    const expectedLen = height * stride
    if (raw.byteLength !== expectedLen) {
      return `unexpected decompressed PNG size ${raw.byteLength}, expected ${expectedLen}`
    }
    for (let y = 0; y < height; y += 1) {
      const flt = raw[y * stride]
      if (flt === undefined || flt > 4) {
        return `invalid PNG row filter ${String(flt)} on row ${y}`
      }
    }
    return null
  }
  if (interlace === 1) {
    let offset = 0
    for (let passIdx = 0; passIdx < ADAM7_PASSES.length; passIdx += 1) {
      const pass = ADAM7_PASSES[passIdx]
      if (pass === undefined) {
        continue
      }
      const [x0, y0, dx, dy] = pass
      const pw = width > x0 ? Math.floor((width - x0 + dx - 1) / dx) : 0
      const ph = height > y0 ? Math.floor((height - y0 + dy - 1) / dy) : 0
      if (pw === 0 || ph === 0) {
        continue
      }
      const stride = 1 + Math.ceil((pw * channels * bitDepth) / 8)
      const passLen = ph * stride
      if (offset + passLen > raw.byteLength) {
        return `truncated Adam7 pass ${passIdx}`
      }
      for (let y = 0; y < ph; y += 1) {
        const flt = raw[offset + y * stride]
        if (flt === undefined || flt > 4) {
          return `invalid PNG row filter ${String(flt)} in Adam7 pass ${passIdx} row ${y}`
        }
      }
      offset += passLen
    }
    if (offset !== raw.byteLength) {
      return `unexpected decompressed Adam7 PNG size ${raw.byteLength}, expected ${offset}`
    }
    return null
  }
  return `unsupported PNG interlace method ${interlace}`
}

/** Validates PNG signature, chunk CRCs, IHDR metadata, IDAT decompression, exact scanline length, and row filters. */
export function validatePng(buf: Buffer): string | null {
  if (buf.byteLength < PNG_SIGNATURE.byteLength + 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return 'missing PNG signature'
  }
  let offset = 8
  let seenIhdr = false
  let seenPlte = false
  let seenIend = false
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idatChunks: Buffer[] = []
  while (offset < buf.byteLength) {
    if (offset + 12 > buf.byteLength) {
      return 'truncated PNG chunk header'
    }
    const length = buf.readUInt32BE(offset)
    const typeBuf = buf.subarray(offset + 4, offset + 8)
    const type = typeBuf.toString('ascii')
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const crcEnd = dataEnd + 4
    if (crcEnd > buf.byteLength) {
      return `truncated PNG chunk ${type}`
    }
    const chunkData = buf.subarray(dataStart, dataEnd)
    const expectedCrc = buf.readUInt32BE(dataEnd)
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0
    if (actualCrc !== expectedCrc) {
      return `PNG CRC mismatch in chunk ${type}`
    }
    if (!seenIhdr) {
      if (type !== 'IHDR' || length !== 13) {
        return 'first PNG chunk is not valid IHDR'
      }
      width = chunkData.readUInt32BE(0)
      height = chunkData.readUInt32BE(4)
      bitDepth = chunkData[8] ?? 0
      colorType = chunkData[9] ?? 255
      const compression = chunkData[10] ?? 255
      const filterMethod = chunkData[11] ?? 255
      interlace = chunkData[12] ?? 255
      const validDepths = PNG_VALID_DEPTHS.get(colorType)
      if (width === 0 || height === 0) {
        return `invalid PNG dimensions ${width}x${height}`
      }
      if (validDepths === undefined || !validDepths.has(bitDepth)) {
        return `invalid PNG color_type=${colorType} bit_depth=${bitDepth}`
      }
      if (compression !== 0 || filterMethod !== 0 || (interlace !== 0 && interlace !== 1)) {
        return `invalid PNG compression=${compression} filter=${filterMethod} interlace=${interlace}`
      }
      seenIhdr = true
    } else if (type === 'PLTE') {
      seenPlte = true
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData)
    } else if (type === 'IEND') {
      if (length !== 0) {
        return 'non-empty IEND chunk'
      }
      seenIend = true
      offset = crcEnd
      break
    }
    offset = crcEnd
  }
  if (!seenIhdr || !seenIend) {
    return 'incomplete PNG (missing IHDR or IEND)'
  }
  if (colorType === 3 && !seenPlte) {
    return 'indexed PNG missing PLTE chunk'
  }
  if (offset !== buf.byteLength) {
    return 'trailing bytes after IEND'
  }
  if (idatChunks.length === 0) {
    return 'missing IDAT chunks'
  }
  let raw: Buffer
  try {
    raw = inflateSync(Buffer.concat(idatChunks))
  } catch (error) {
    return `IDAT inflate failed: ${error instanceof Error ? error.message : String(error)}`
  }
  const channels = PNG_COLOR_CHANNELS.get(colorType)
  if (channels === undefined) {
    return `invalid PNG color_type=${colorType}`
  }
  return validatePngScanlines(raw, width, height, channels, bitDepth, interlace)
}
