import { Err, Ok } from '@hoseki/packages/result'
import type { Result } from '@hoseki/packages/result'
import pino from 'pino'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  PLAIN_USER_AGENT,
  type ReleaseCheckDateStore,
  type ReleaseCheckRoute,
  ReleaseCheckService,
  displayVersion,
  isNewerRelease,
  parseInstalledVersion,
  parseReleaseTag,
  taggedUserAgent,
  utcDateString,
} from './release-check'
import type {
  ReleaseHttpError,
  ReleaseHttpGet,
  ReleaseHttpRequestOptions,
  ReleaseHttpResponse,
} from './release-check-http'

const logger = pino({ level: 'silent' })
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const SIX_HOURS = 6 * HOUR
const DAY = 24 * HOUR
const DAY_1 = Date.parse('2026-11-29T08:00:00.000Z')

interface RecordedCall {
  options: ReleaseHttpRequestOptions
  headers: Record<string, string> | null
}

interface Harness {
  service: ReleaseCheckService
  calls: RecordedCall[]
  httpGet: ReturnType<typeof vi.fn<ReleaseHttpGet>>
  dateStore: ReleaseCheckDateStore
  readSpy: ReturnType<typeof vi.fn<ReleaseCheckDateStore['readLastTaggedDate']>>
  writeSpy: ReturnType<typeof vi.fn<ReleaseCheckDateStore['writeLastTaggedDate']>>
}

function setup(options?: {
  installedVersion?: string | null
  platform?: string | null
  url?: string
  resolveRoute?: () => ReleaseCheckRoute
  initialTaggedDate?: string | null
  readResult?: () => Promise<Result<string | null, Error>>
  writeResult?: (date: string) => Promise<Result<void, Error>>
  respond?: (
    req: ReleaseHttpRequestOptions,
    headers: Record<string, string>,
  ) => Promise<Result<ReleaseHttpResponse, ReleaseHttpError>>
  preConnectFail?: (req: ReleaseHttpRequestOptions) => Promise<Result<ReleaseHttpResponse, ReleaseHttpError>>
  torWaitTimeoutMs?: number
}): Harness {
  const calls: RecordedCall[] = []
  let persistedDate: string | null = options?.initialTaggedDate ?? null

  const readSpy = vi.fn<ReleaseCheckDateStore['readLastTaggedDate']>(async () => {
    if (options?.readResult) {
      return options.readResult()
    }
    return Ok(persistedDate)
  })
  const writeSpy = vi.fn<ReleaseCheckDateStore['writeLastTaggedDate']>(async (date) => {
    if (options?.writeResult) {
      return options.writeResult(date)
    }
    persistedDate = date
    return Ok(undefined)
  })
  const dateStore: ReleaseCheckDateStore = {
    readLastTaggedDate: readSpy,
    writeLastTaggedDate: writeSpy,
  }

  const httpGet = vi.fn<ReleaseHttpGet>(async (req) => {
    if (options?.preConnectFail) {
      calls.push({ options: req, headers: null })
      return options.preConnectFail(req)
    }
    const headers = await req.onConnected()
    calls.push({ options: req, headers })
    if (headers === null) {
      return Err({ kind: 'skipped', message: 'Release check route changed before sending' })
    }
    if (options?.respond) {
      return options.respond(req, headers)
    }
    return Ok({ statusCode: 200, body: JSON.stringify({ tag: 'v0.6.0_0' }) })
  })

  const service = new ReleaseCheckService({
    logger,
    installedVersion: options?.installedVersion === null ? undefined : (options?.installedVersion ?? '0.5.0:0'),
    platform: options?.platform === null ? undefined : (options?.platform ?? 'mac'),
    url: options?.url,
    resolveRoute: options?.resolveRoute,
    dateStore,
    httpGet,
    torWaitTimeoutMs: options?.torWaitTimeoutMs,
  })
  onTestFinished(async () => {
    await service.stop()
  })
  return { service, calls, httpGet, dateStore, readSpy, writeSpy }
}

describe('release versions', () => {
  it('reads release tags and installed versions', () => {
    expect(parseReleaseTag('v0.6.0_1').unwrap()).toEqual({ major: 0, minor: 6, patch: 0, revision: 1 })
    expect(parseInstalledVersion('0.6.0:1').unwrap()).toEqual({ major: 0, minor: 6, patch: 0, revision: 1 })
    for (const tag of ['0.6.0_0', 'v0.6.0', 'v0.6.0_0-beta', 'v0.6_0', '']) {
      expect(parseReleaseTag(tag).isErr()).toBe(true)
    }
    expect(parseInstalledVersion('0.0.0-dev').isErr()).toBe(true)
  })

  it('compares every part in order, including the package revision', () => {
    const installed = parseInstalledVersion('1.2.3:0').unwrap()
    const newer = (tag: string): boolean => isNewerRelease(parseReleaseTag(tag).unwrap(), installed)
    expect(newer('v1.2.3_1')).toBe(true)
    expect(newer('v1.2.4_0')).toBe(true)
    expect(newer('v1.10.0_0')).toBe(true)
    expect(newer('v2.0.0_0')).toBe(true)
    expect(newer('v1.2.3_0')).toBe(false)
    expect(newer('v1.2.2_9')).toBe(false)
    expect(newer('v0.9.9_0')).toBe(false)
  })

  it('formats display versions and tagged User-Agent strings', () => {
    const v0 = parseInstalledVersion('1.4.5:0').unwrap()
    const v1 = parseInstalledVersion('1.4.5:1').unwrap()
    expect(displayVersion(v0)).toBe('1.4.5')
    expect(displayVersion(v1)).toBe('1.4.5_1')
    expect(taggedUserAgent(v0, 'mac')).toBe('BitcoinControlCenter/1.4.5 (mac)')
    expect(taggedUserAgent(v1, 'start9')).toBe('BitcoinControlCenter/1.4.5_1 (start9)')
    expect(utcDateString(DAY_1)).toBe('2026-11-29')
  })
})

describe('release check', () => {
  it('tags only the first check each UTC day via User-Agent with no query string, and sends plain UA afterwards', async () => {
    const { service, calls, writeSpy } = setup({ installedVersion: '1.4.5:0', platform: 'mac' })
    expect(service.status()).toEqual({ newVersion: null, pending: true })

    await service.checkIfDue(DAY_1)
    expect(service.status()).toEqual({ newVersion: null, pending: false })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options.url).toBe('https://www.bitcoincontrolcenter.com/latest.json')
    expect(calls[0]?.options.url).not.toContain('?')
    expect(calls[0]?.headers).toEqual({
      Accept: 'application/json',
      'User-Agent': 'BitcoinControlCenter/1.4.5 (mac)',
    })
    expect(writeSpy).toHaveBeenCalledWith('2026-11-29')

    await service.checkIfDue(DAY_1 + SIX_HOURS)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.options.url).toBe('https://www.bitcoincontrolcenter.com/latest.json')
    expect(calls[1]?.headers).toEqual({
      Accept: 'application/json',
      'User-Agent': PLAIN_USER_AGENT,
    })
    expect(writeSpy).toHaveBeenCalledTimes(1)

    const nextUtcDay = Date.parse('2026-11-30T00:00:00.000Z')
    await service.checkIfDue(nextUtcDay)
    expect(calls).toHaveLength(3)
    expect(calls[2]?.headers?.['User-Agent']).toBe('BitcoinControlCenter/1.4.5 (mac)')
    expect(writeSpy).toHaveBeenCalledWith('2026-11-30')
  })

  it('does not retag after a restart on the same UTC day', async () => {
    let storedDate: string | null = null
    const sharedStore: ReleaseCheckDateStore = {
      readLastTaggedDate: async () => Ok(storedDate),
      writeLastTaggedDate: async (date) => {
        storedDate = date
        return Ok(undefined)
      },
    }
    const headersSeen: string[] = []
    const httpGet: ReleaseHttpGet = async (req) => {
      const headers = await req.onConnected()
      if (headers === null) {
        return Err({ kind: 'skipped', message: 'skipped' })
      }
      headersSeen.push(headers['User-Agent'] ?? '')
      return Ok({ statusCode: 200, body: JSON.stringify({ tag: 'v9.0.0_0' }) })
    }

    const first = new ReleaseCheckService({
      logger,
      installedVersion: '1.4.5:1',
      platform: 'start9',
      dateStore: sharedStore,
      httpGet,
    })
    await first.checkIfDue(DAY_1)
    await first.stop()

    const second = new ReleaseCheckService({
      logger,
      installedVersion: '1.4.5:1',
      platform: 'start9',
      dateStore: sharedStore,
      httpGet,
    })
    await second.checkIfDue(DAY_1 + HOUR)
    await second.stop()

    expect(storedDate).toBe('2026-11-29')
    expect(headersSeen).toEqual(['BitcoinControlCenter/1.4.5_1 (start9)', PLAIN_USER_AGENT])
    expect(second.status().newVersion).toBe('9.0.0')
  })

  it('uses !== date comparison so a future stored date does not suppress tags after clock recovery', async () => {
    const { service, calls, writeSpy } = setup({
      installedVersion: '1.4.5:0',
      platform: 'umbrel',
      initialTaggedDate: '2030-01-01',
    })
    await service.checkIfDue(DAY_1)
    expect(calls[0]?.headers?.['User-Agent']).toBe('BitcoinControlCenter/1.4.5 (umbrel)')
    expect(writeSpy).toHaveBeenCalledWith('2026-11-29')
  })

  it('requires both valid version and platform, disables silently when both are omitted, and warns when misconfigured', async () => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })

    const lines: string[] = []
    const recording = pino(
      { level: 'warn' },
      {
        write: (line: string): void => {
          lines.push(line)
        },
      },
    )

    const source = new ReleaseCheckService({ logger: recording })
    source.start()
    expect(vi.getTimerCount()).toBe(0)
    expect(source.status()).toEqual({ newVersion: null, pending: false })

    const valid = new ReleaseCheckService({ logger: recording, installedVersion: '1.4.5:0', platform: 'windows' })
    await valid.stop()
    expect(lines).toEqual([])

    const invalidCases: Array<{ installedVersion?: string; platform?: string }> = [
      { installedVersion: '1.4.5:0' },
      { platform: 'mac' },
      { installedVersion: '', platform: 'mac' },
      { installedVersion: '1.4.5:0', platform: '' },
      { installedVersion: '1.4.5:0', platform: 'linux' },
      { installedVersion: 'bad', platform: 'start9' },
    ]
    for (const config of invalidCases) {
      const httpGet = vi.fn<ReleaseHttpGet>()
      const svc = new ReleaseCheckService({ logger: recording, ...config, httpGet })
      svc.start()
      await svc.checkIfDue(DAY_1)
      expect(httpGet).not.toHaveBeenCalled()
      expect(svc.status()).toEqual({ newVersion: null, pending: false })
      await svc.stop()
    }
    expect(lines).toHaveLength(invalidCases.length)
    for (const line of lines) {
      expect(line).toContain('Release checks are off')
    }
  })

  it('checks every 6 hours, honors due tolerance, and handles clock set back', async () => {
    const { service, httpGet } = setup()
    await service.checkIfDue(DAY_1)
    await service.checkIfDue(DAY_1 + SIX_HOURS - 10 * MINUTE)
    expect(httpGet).toHaveBeenCalledOnce()
    await service.checkIfDue(DAY_1 + SIX_HOURS - 1)
    expect(httpGet).toHaveBeenCalledTimes(2)
    await service.checkIfDue(DAY_1)
    expect(httpGet).toHaveBeenCalledTimes(3)
  })

  it('backs off unusable answers 1h -> 2h -> 4h -> 6h cap and keeps the claimed day on 503 or lost reply', async () => {
    let fail = true
    const { service, calls, writeSpy } = setup({
      installedVersion: '0.5.0:0',
      platform: 'mac',
      respond: async () =>
        fail
          ? Err({ kind: 'bad-answer', message: 'Release check failed with status 503' })
          : Ok({ statusCode: 200, body: JSON.stringify({ tag: 'v0.6.0_0' }) }),
    })

    let now = Date.parse('2026-11-29T00:00:00.000Z')
    const step = async (delta: number): Promise<number> => {
      now += delta
      await service.checkIfDue(now)
      return calls.length
    }

    await expect(step(0)).resolves.toBe(1)
    expect(calls[0]?.headers?.['User-Agent']).toBe('BitcoinControlCenter/0.5.0 (mac)')
    expect(writeSpy).toHaveBeenCalledTimes(1)

    await expect(step(HOUR)).resolves.toBe(2)
    expect(calls[1]?.headers?.['User-Agent']).toBe(PLAIN_USER_AGENT)

    await expect(step(HOUR)).resolves.toBe(2)
    await expect(step(HOUR)).resolves.toBe(3)

    await expect(step(3 * HOUR)).resolves.toBe(3)
    await expect(step(HOUR)).resolves.toBe(4)

    await expect(step(5 * HOUR)).resolves.toBe(4)
    await expect(step(HOUR)).resolves.toBe(5)

    fail = false
    await expect(step(SIX_HOURS)).resolves.toBe(6)
    expect(service.status().newVersion).toBe('0.6.0')
    expect(writeSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps the claimed day when the reply drops after GET was sent, and retries hourly untagged', async () => {
    let drop = true
    const { service, calls, writeSpy } = setup({
      respond: async () =>
        drop
          ? Err({ kind: 'unreachable', message: 'The release check could not finish reading the response' })
          : Ok({ statusCode: 200, body: JSON.stringify({ tag: 'v0.6.0_0' }) }),
    })

    await service.checkIfDue(DAY_1)
    expect(calls[0]?.headers?.['User-Agent']).toBe('BitcoinControlCenter/0.5.0 (mac)')
    expect(writeSpy).toHaveBeenCalledTimes(1)

    drop = false
    await service.checkIfDue(DAY_1 + HOUR)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.headers?.['User-Agent']).toBe(PLAIN_USER_AGENT)
    expect(service.status().newVersion).toBe('0.6.0')
  })

  it('does not claim the day on pre-connect failure so the hourly retry sends tagged', async () => {
    let offline = true
    const calls: Array<Record<string, string> | null> = []
    const writeSpy = vi.fn<ReleaseCheckDateStore['writeLastTaggedDate']>(async () => Ok(undefined))
    const httpGet = vi.fn<ReleaseHttpGet>(async (req) => {
      if (offline) {
        calls.push(null)
        return Err({ kind: 'unreachable', message: 'The release check could not reach the website' })
      }
      const headers = await req.onConnected()
      calls.push(headers)
      return Ok({ statusCode: 200, body: JSON.stringify({ tag: 'v0.6.0_0' }) })
    })
    const service = new ReleaseCheckService({
      logger,
      installedVersion: '0.5.0:0',
      platform: 'mac',
      dateStore: { readLastTaggedDate: async () => Ok(null), writeLastTaggedDate: writeSpy },
      httpGet,
    })
    onTestFinished(async () => {
      await service.stop()
    })

    await service.checkIfDue(DAY_1)
    expect(writeSpy).not.toHaveBeenCalled()
    expect(calls).toEqual([null])

    offline = false
    await service.checkIfDue(DAY_1 + HOUR)
    expect(writeSpy).toHaveBeenCalledWith('2026-11-29')
    expect(calls[1]?.['User-Agent']).toBe('BitcoinControlCenter/0.5.0 (mac)')
  })

  it('sends untagged when reading or writing the claim date fails', async () => {
    const failedRead = setup({
      readResult: async () => Err(new Error('disk unreadable')),
    })
    await failedRead.service.checkIfDue(DAY_1)
    expect(failedRead.calls[0]?.headers?.['User-Agent']).toBe(PLAIN_USER_AGENT)
    expect(failedRead.writeSpy).not.toHaveBeenCalled()

    const failedWrite = setup({
      writeResult: async () => Err(new Error('disk full')),
    })
    await failedWrite.service.checkIfDue(DAY_1)
    expect(failedWrite.calls[0]?.headers?.['User-Agent']).toBe(PLAIN_USER_AGENT)
    expect(failedWrite.service.status().newVersion).toBe('0.6.0')
  })

  it('skips when Tor is unavailable without consuming the tagged day, and waits read-only while Tor is starting', async () => {
    let state: 'skip' | 'starting' | 'ready' = 'skip'
    let releaseTor!: () => void
    const torReady = new Promise<void>((resolve) => {
      releaseTor = resolve
    })
    const { service, calls, writeSpy } = setup({
      resolveRoute: () => {
        if (state === 'skip') {
          return { kind: 'skip', reason: 'Tor is not ready' }
        }
        if (state === 'starting') {
          return { kind: 'wait-tor', wait: async () => torReady }
        }
        return { kind: 'proxy', proxy: { host: '127.0.0.1', port: 9050, isolate: true } }
      },
    })

    await service.checkIfDue(DAY_1)
    expect(calls).toHaveLength(0)
    expect(writeSpy).not.toHaveBeenCalled()
    expect(service.status()).toEqual({ newVersion: null, pending: false })

    state = 'starting'
    const waiting = service.checkIfDue(DAY_1 + HOUR)
    await vi.waitFor(() => {
      expect(calls).toHaveLength(0)
    })
    state = 'ready'
    releaseTor()
    await waiting

    expect(calls).toHaveLength(1)
    expect(calls[0]?.options.proxy).toEqual({ host: '127.0.0.1', port: 9050, isolate: true })
    expect(calls[0]?.options.timeoutMs).toBe(60_000)
    expect(calls[0]?.headers?.['User-Agent']).toBe('BitcoinControlCenter/0.5.0 (mac)')
    expect(writeSpy).toHaveBeenCalledWith('2026-11-29')
  })

  it('fails closed when resolveRoute throws and bounds Tor wait by timeout', async () => {
    const throwing = setup({
      resolveRoute: () => {
        throw new Error('corrupt state')
      },
    })
    await throwing.service.checkIfDue(DAY_1)
    expect(throwing.calls).toHaveLength(0)
    expect(throwing.writeSpy).not.toHaveBeenCalled()

    const stuck = setup({
      torWaitTimeoutMs: 50,
      resolveRoute: () => ({ kind: 'wait-tor', wait: async () => new Promise<void>(() => undefined) }),
    })
    await stuck.service.checkIfDue(DAY_1)
    expect(stuck.calls).toHaveLength(0)
    expect(stuck.writeSpy).not.toHaveBeenCalled()
  })

  it('drains in-flight checks on stop() and writes nothing after stop()', async () => {
    let releaseConnect!: () => void
    const connected = new Promise<void>((resolve) => {
      releaseConnect = resolve
    })
    let finishedConnect = false
    const writeSpy = vi.fn<ReleaseCheckDateStore['writeLastTaggedDate']>(async () => Ok(undefined))
    const httpGet = vi.fn<ReleaseHttpGet>(async (req) => {
      await connected
      const headers = await req.onConnected()
      finishedConnect = true
      return Ok({ statusCode: 200, body: JSON.stringify({ tag: headers?.['User-Agent'] ?? '' }) })
    })
    const service = new ReleaseCheckService({
      logger,
      installedVersion: '0.5.0:0',
      platform: 'mac',
      dateStore: { readLastTaggedDate: async () => Ok(null), writeLastTaggedDate: writeSpy },
      httpGet,
    })

    const inFlight = service.checkIfDue(DAY_1)
    await vi.waitFor(() => {
      expect(httpGet).toHaveBeenCalledOnce()
    })

    let stopSettled = false
    const stopping = service.stop().then(() => {
      stopSettled = true
    })
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
    expect(stopSettled).toBe(false)

    releaseConnect()
    await Promise.all([stopping, inFlight])
    expect(stopSettled).toBe(true)
    expect(finishedConnect).toBe(true)
    expect(writeSpy).not.toHaveBeenCalled()
    expect(service.status()).toEqual({ newVersion: null, pending: false })
  })

  it('uses 30s timeout on direct path and keeps a release already found across bad answers', async () => {
    let mode: 'ok' | 'bad-json' | 'bad-shape' | 'bad-tag' | '503' = 'ok'
    const { service, calls } = setup({
      respond: async () => {
        if (mode === 'bad-json') {
          return Ok({ statusCode: 200, body: '<html>nope</html>' })
        }
        if (mode === 'bad-shape') {
          return Ok({ statusCode: 200, body: JSON.stringify({ version: '0.6.0' }) })
        }
        if (mode === 'bad-tag') {
          return Ok({ statusCode: 200, body: JSON.stringify({ tag: 'latest' }) })
        }
        if (mode === '503') {
          return Err({ kind: 'bad-answer', message: 'Release check failed with status 503' })
        }
        return Ok({ statusCode: 200, body: JSON.stringify({ tag: 'v0.6.0_0' }) })
      },
    })

    await service.checkIfDue(DAY_1)
    expect(calls[0]?.options.timeoutMs).toBe(30_000)
    expect(service.status().newVersion).toBe('0.6.0')

    let now = Date.parse('2026-11-29T00:00:00.000Z')
    for (const nextMode of ['bad-json', 'bad-shape', 'bad-tag', '503'] as const) {
      mode = nextMode
      now += DAY
      await service.checkIfDue(now)
      expect(service.status().newVersion).toBe('0.6.0')
    }
  })

  it('checks at start, then every 6 hours on its hourly wake, until stopped', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(DAY_1)
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const { service, httpGet } = setup()
    service.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(httpGet).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(SIX_HOURS - HOUR)
    expect(httpGet).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(httpGet).toHaveBeenCalledTimes(2)
    await service.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('computes the UTC claim date at claim time so a check crossing UTC midnight claims the new day', async () => {
    let currentTime = Date.parse('2026-11-29T23:59:55.000Z')
    let storedDate: string | null = null
    const writtenDates: string[] = []
    const seenUa: string[] = []
    let firstConnect = true

    const service = new ReleaseCheckService({
      logger,
      installedVersion: '1.4.5:0',
      platform: 'mac',
      clock: () => currentTime,
      dateStore: {
        readLastTaggedDate: async () => Ok(storedDate),
        writeLastTaggedDate: async (date) => {
          storedDate = date
          writtenDates.push(date)
          return Ok(undefined)
        },
      },
      httpGet: async (req) => {
        if (firstConnect) {
          firstConnect = false
          currentTime = Date.parse('2026-11-30T00:00:05.000Z')
        }
        const headers = await req.onConnected()
        if (headers === null) {
          return Err({ kind: 'skipped', message: 'skipped' })
        }
        seenUa.push(headers['User-Agent'] ?? '')
        return Ok({ statusCode: 200, body: JSON.stringify({ tag: 'v1.4.5_0' }) })
      },
    })
    onTestFinished(async () => {
      await service.stop()
    })

    await service.checkIfDue()
    expect(writtenDates).toEqual(['2026-11-30'])
    expect(seenUa).toEqual(['BitcoinControlCenter/1.4.5 (mac)'])

    currentTime = Date.parse('2026-11-30T06:00:05.000Z')
    await service.checkIfDue()
    expect(writtenDates).toEqual(['2026-11-30'])
    expect(seenUa).toEqual(['BitcoinControlCenter/1.4.5 (mac)', PLAIN_USER_AGENT])
  })

  it('aborts and writes no claim when a direct check loses direct policy before onConnected completes', async () => {
    let route: ReleaseCheckRoute = { kind: 'direct' }
    const writeSpy = vi.fn<ReleaseCheckDateStore['writeLastTaggedDate']>(async () => Ok(undefined))
    const sent: Array<Record<string, string>> = []

    const service = new ReleaseCheckService({
      logger,
      installedVersion: '1.4.5:0',
      platform: 'mac',
      resolveRoute: () => route,
      dateStore: {
        readLastTaggedDate: async () => Ok(null),
        writeLastTaggedDate: writeSpy,
      },
      httpGet: async (req) => {
        route = { kind: 'skip', reason: 'Switching Electrum connection to Tor' }
        const headers = await req.onConnected()
        if (headers === null) {
          return Err({ kind: 'skipped', message: 'Release check route changed before sending' })
        }
        sent.push(headers)
        return Ok({ statusCode: 200, body: JSON.stringify({ tag: 'v9.0.0_0' }) })
      },
    })
    onTestFinished(async () => {
      await service.stop()
    })

    await service.checkIfDue(DAY_1)
    expect(sent).toEqual([])
    expect(writeSpy).not.toHaveBeenCalled()
    expect(service.status()).toEqual({ newVersion: null, pending: false })
  })
})
