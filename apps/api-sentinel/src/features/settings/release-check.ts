import { Err, Ok } from '@hoseki/packages/result'
import type { Result } from '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { eq } from 'drizzle-orm'
import type { Logger } from 'pino'
import { z } from 'zod'
import type { SentinelDb } from '../../db/drizzle'
import { settings } from '../../db/schema'
import {
  type ReleaseHttpError,
  type ReleaseHttpGet,
  type ReleaseHttpProxy,
  type ReleaseHttpTlsOptions,
  releaseHttpGet,
} from './release-check-http'

const LATEST_RELEASE_URL = 'https://www.bitcoincontrolcenter.com/latest.json'
const HOUR_MS = 60 * 60 * 1000
const CHECK_INTERVAL_MS = 6 * HOUR_MS
const WAKE_INTERVAL_MS = HOUR_MS
const DUE_TOLERANCE_MS = 60 * 1000
const DIRECT_REQUEST_TIMEOUT_MS = 30_000
const TOR_REQUEST_TIMEOUT_MS = 60_000
const MAX_BODY_BYTES = 4096

export const PLAIN_USER_AGENT = 'BitcoinControlCenter'
export const RELEASE_CHECK_LAST_TAGGED_DATE_KEY = 'release_check_last_tagged_date'
export const RELEASE_PLATFORMS = ['mac', 'windows', 'start9', 'umbrel'] as const
export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number]

const LatestReleaseSchema = z.object({ tag: z.string() })

export interface ReleaseVersion {
  major: number
  minor: number
  patch: number
  revision: number
}

export function isReleasePlatform(value: string): value is ReleasePlatform {
  return RELEASE_PLATFORMS.some((platform) => platform === value)
}

function toVersion(match: RegExpExecArray | null): Result<ReleaseVersion, Error> {
  if (!match) {
    return Err(new Error('Unrecognized release version'))
  }
  const [major, minor, patch, revision] = match.slice(1).map(Number)
  if (major === undefined || minor === undefined || patch === undefined || revision === undefined) {
    return Err(new Error('Unrecognized release version'))
  }
  return Ok({ major, minor, patch, revision })
}

export function parseReleaseTag(tag: string): Result<ReleaseVersion, Error> {
  return toVersion(/^v(\d{1,6})\.(\d{1,6})\.(\d{1,6})_(\d{1,6})$/.exec(tag))
}

export function parseInstalledVersion(version: string): Result<ReleaseVersion, Error> {
  return toVersion(/^(\d{1,6})\.(\d{1,6})\.(\d{1,6}):(\d{1,6})$/.exec(version))
}

export function isNewerRelease(candidate: ReleaseVersion, installed: ReleaseVersion): boolean {
  for (const part of ['major', 'minor', 'patch', 'revision'] as const) {
    if (candidate[part] !== installed[part]) {
      return candidate[part] > installed[part]
    }
  }
  return false
}

export function displayVersion(version: ReleaseVersion): string {
  const base = `${version.major}.${version.minor}.${version.patch}`
  return version.revision === 0 ? base : `${base}_${version.revision}`
}

export function taggedUserAgent(version: ReleaseVersion, platform: ReleasePlatform): string {
  return `${PLAIN_USER_AGENT}/${displayVersion(version)} (${platform})`
}

export function utcDateString(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

export interface ReleaseCheckStatus {
  newVersion: string | null
  pending: boolean
}

export type ReleaseCheckRoute =
  | { kind: 'direct' }
  | { kind: 'proxy'; proxy: ReleaseHttpProxy }
  | { kind: 'wait-tor'; wait: (() => Promise<void>) | null }
  | { kind: 'skip'; reason: string }

export interface ReleaseCheckDateStore {
  readLastTaggedDate: () => Promise<Result<string | null, Error>>
  writeLastTaggedDate: (date: string) => Promise<Result<void, Error>>
}

export function createReleaseCheckDateStore(db: SentinelDb): ReleaseCheckDateStore {
  return {
    readLastTaggedDate: async (): Promise<Result<string | null, Error>> => {
      try {
        const [row] = await db
          .select({ value: settings.value })
          .from(settings)
          .where(eq(settings.key, RELEASE_CHECK_LAST_TAGGED_DATE_KEY))
        return Ok(row?.value ?? null)
      } catch (error) {
        return Err(error instanceof Error ? error : new Error(String(error)))
      }
    },
    writeLastTaggedDate: async (date: string): Promise<Result<void, Error>> => {
      try {
        await db
          .insert(settings)
          .values({ key: RELEASE_CHECK_LAST_TAGGED_DATE_KEY, value: date })
          .onConflictDoUpdate({ target: settings.key, set: { value: date } })
        return Ok(undefined)
      } catch (error) {
        return Err(error instanceof Error ? error : new Error(String(error)))
      }
    },
  }
}

function createMemoryDateStore(): ReleaseCheckDateStore {
  let value: string | null = null
  return {
    readLastTaggedDate: async (): Promise<Result<string | null, Error>> => Ok(value),
    writeLastTaggedDate: async (date: string): Promise<Result<void, Error>> => {
      value = date
      return Ok(undefined)
    },
  }
}

function badAnswer(message: string): Result<never, ReleaseHttpError> {
  return Err({ kind: 'bad-answer', message })
}

export class ReleaseCheckService {
  private readonly logger: Logger
  private readonly installed: ReleaseVersion | null
  private readonly platform: ReleasePlatform | null
  private readonly url: string
  private readonly httpGet: ReleaseHttpGet
  private readonly resolveRoute: () => ReleaseCheckRoute
  private readonly dateStore: ReleaseCheckDateStore
  private readonly torWaitTimeoutMs: number
  private readonly clock: (() => number) | undefined
  private readonly tls?: ReleaseHttpTlsOptions
  private lastTaggedDate: string | null | undefined = undefined
  private newer: ReleaseVersion | null = null
  private dueAt: number | null = null
  private checkedAt: number | null = null
  private badAnswers = 0
  private finishedFirstCheck = false
  private checking: Promise<void> | null = null
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly stopping = new AbortController()
  private stopped = false

  public constructor(deps: {
    logger: Logger
    installedVersion?: string
    platform?: string
    url?: string
    httpGet?: ReleaseHttpGet
    resolveRoute?: () => ReleaseCheckRoute
    dateStore?: ReleaseCheckDateStore
    torWaitTimeoutMs?: number
    clock?: () => number
    tls?: ReleaseHttpTlsOptions
  }) {
    this.logger = deps.logger.child({ module: 'release-check' })
    const configured = deps.installedVersion !== undefined || deps.platform !== undefined
    const parsedVersion = deps.installedVersion === undefined ? null : parseInstalledVersion(deps.installedVersion)
    const parsedPlatform = deps.platform !== undefined && isReleasePlatform(deps.platform) ? deps.platform : null

    if (configured && (parsedVersion === null || parsedVersion.isErr() || parsedPlatform === null)) {
      this.logger.warn('Release checks are off: this build has no valid release version or platform')
      this.installed = null
      this.platform = null
    } else if (parsedVersion !== null && parsedVersion.isOk() && parsedPlatform !== null) {
      this.installed = parsedVersion.unwrap()
      this.platform = parsedPlatform
    } else {
      this.installed = null
      this.platform = null
    }

    this.url = deps.url ?? LATEST_RELEASE_URL
    this.httpGet = deps.httpGet ?? releaseHttpGet
    this.resolveRoute = deps.resolveRoute ?? (() => ({ kind: 'direct' }))
    this.dateStore = deps.dateStore ?? createMemoryDateStore()
    this.torWaitTimeoutMs = deps.torWaitTimeoutMs ?? TOR_REQUEST_TIMEOUT_MS
    this.clock = deps.clock
    this.tls = deps.tls
  }

  public status(): ReleaseCheckStatus {
    return {
      newVersion: this.newer ? displayVersion(this.newer) : null,
      pending: this.installed !== null && !this.finishedFirstCheck && !this.stopped,
    }
  }

  public start(): void {
    if (this.installed === null || this.timer !== undefined || this.stopped) {
      return
    }
    void this.checkIfDue()
    this.timer = setInterval(() => void this.checkIfDue(), WAKE_INTERVAL_MS)
  }

  public async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    this.timer = undefined
    this.stopping.abort()
    if (this.checking) {
      await this.checking.catch(() => undefined)
    }
  }

  public async checkIfDue(now?: number): Promise<void> {
    if (this.stopped || this.checking) {
      return
    }
    const startedAt = now ?? (this.clock ? this.clock() : Date.now())
    const claimNow = (): number => (this.clock ? this.clock() : (now ?? Date.now()))
    const clockMovedBack = this.checkedAt !== null && startedAt < this.checkedAt
    if (this.dueAt !== null && startedAt < this.dueAt - DUE_TOLERANCE_MS && !clockMovedBack) {
      return
    }
    this.checking = this.check(startedAt, claimNow).finally(() => {
      this.checking = null
    })
    await this.checking
  }

  private isStopped(): boolean {
    return this.stopped
  }

  private readRoute(): ReleaseCheckRoute {
    try {
      return this.resolveRoute()
    } catch {
      return { kind: 'skip', reason: 'Tor policy is unavailable' }
    }
  }

  private async waitForTor(wait: () => Promise<void>): Promise<void> {
    if (this.stopping.signal.aborted) {
      return
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        this.stopping.signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, this.torWaitTimeoutMs)
      this.stopping.signal.addEventListener('abort', done, { once: true })
      void wait().then(done, done)
    })
  }

  private async readStoredDate(): Promise<Result<string | null, Error>> {
    try {
      return await this.dateStore.readLastTaggedDate()
    } catch (error) {
      return Err(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private async writeStoredDate(date: string): Promise<Result<void, Error>> {
    try {
      return await this.dateStore.writeLastTaggedDate(date)
    } catch (error) {
      return Err(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private async check(now: number, claimNow: () => number): Promise<void> {
    const installed = this.installed
    const platform = this.platform
    if (!installed || !platform) {
      return
    }
    this.checkedAt = now

    let route = this.readRoute()
    if (route.kind === 'wait-tor') {
      if (route.wait === null) {
        route = { kind: 'skip', reason: 'Tor is not ready' }
      } else {
        await this.waitForTor(route.wait)
        if (this.stopped) {
          return
        }
        route = this.readRoute()
        if (route.kind === 'wait-tor') {
          route = { kind: 'skip', reason: 'Tor did not become ready in time' }
        }
      }
    }

    if (route.kind === 'skip') {
      if (this.stopped) {
        return
      }
      this.finishedFirstCheck = true
      this.dueAt = now + HOUR_MS
      this.logger.info({ reason: route.reason }, 'Skipped release check')
      return
    }

    const outcome = await this.fetchLatest(route, installed, platform, claimNow)
    if (this.stopped) {
      return
    }
    this.finishedFirstCheck = true
    if (outcome.isErr()) {
      const failure = outcome.unwrapErr()
      if (failure.kind === 'skipped') {
        this.dueAt = now + HOUR_MS
        this.logger.info({ reason: failure.message }, 'Skipped release check')
        return
      }
      if (failure.kind === 'unreachable') {
        this.dueAt = now + HOUR_MS
      } else {
        this.badAnswers += 1
        this.dueAt = now + Math.min(HOUR_MS * 2 ** (this.badAnswers - 1), CHECK_INTERVAL_MS)
      }
      this.logger.warn({ reason: failure.message }, 'Could not check for a new release')
      return
    }
    this.badAnswers = 0
    this.dueAt = now + CHECK_INTERVAL_MS
    const { release, tagged } = outcome.unwrap()
    this.newer = isNewerRelease(release, installed) ? release : null
    this.logger.info(
      { newer: this.newer !== null, tagged, route: route.kind === 'proxy' ? 'tor' : 'direct' },
      'Checked for a new release',
    )
  }

  private async fetchLatest(
    route: { kind: 'direct' } | { kind: 'proxy'; proxy: ReleaseHttpProxy },
    installed: ReleaseVersion,
    platform: ReleasePlatform,
    claimNow: () => number,
  ): Promise<Result<{ release: ReleaseVersion; tagged: boolean }, ReleaseHttpError>> {
    let tagged = false
    const response = await this.httpGet({
      url: this.url,
      proxy: route.kind === 'proxy' ? route.proxy : null,
      timeoutMs: route.kind === 'proxy' ? TOR_REQUEST_TIMEOUT_MS : DIRECT_REQUEST_TIMEOUT_MS,
      maxBodyBytes: MAX_BODY_BYTES,
      signal: this.stopping.signal,
      tls: this.tls,
      onConnected: async (): Promise<Record<string, string> | null> => {
        if (route.kind === 'direct' && this.readRoute().kind !== 'direct') {
          return null
        }
        const plain = { Accept: 'application/json', 'User-Agent': PLAIN_USER_AGENT }
        if (this.isStopped()) {
          return plain
        }
        if (this.lastTaggedDate === undefined) {
          const stored = await this.readStoredDate()
          if (stored.isErr()) {
            this.logger.warn(
              { reason: stored.unwrapErr().message },
              'Could not read release check date; sending untagged check',
            )
            return plain
          }
          this.lastTaggedDate = stored.unwrap()
        }
        if (route.kind === 'direct' && this.readRoute().kind !== 'direct') {
          return null
        }
        const today = utcDateString(claimNow())
        if (this.lastTaggedDate === today || this.isStopped()) {
          return plain
        }
        const saved = await this.writeStoredDate(today)
        if (saved.isErr()) {
          this.logger.warn(
            { reason: saved.unwrapErr().message },
            'Could not persist release check date; sending untagged check',
          )
          return plain
        }
        this.lastTaggedDate = today
        tagged = true
        return { Accept: 'application/json', 'User-Agent': taggedUserAgent(installed, platform) }
      },
    })
    if (response.isErr()) {
      return Err(response.unwrapErr())
    }
    let json: unknown
    try {
      json = JSON.parse(response.unwrap().body)
    } catch {
      return badAnswer('The release check did not return JSON')
    }
    const body = parseUnknown(LatestReleaseSchema, json)
    if (body.isErr()) {
      return badAnswer('The release check returned an unexpected response')
    }
    const tag = parseReleaseTag(body.unwrap().tag)
    return tag.isErr()
      ? badAnswer('The release check returned an unrecognized version')
      : Ok({ release: tag.unwrap(), tagged })
  }
}
