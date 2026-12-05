import { execFileSync } from 'node:child_process'
import dns from 'node:dns'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result'
import { eq } from 'drizzle-orm'
import pino from 'pino'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { createAppContext } from '../../context'
import { settings } from '../../db/schema'
import * as environment from '../../env'
import { appRouter } from '../../modules/trpc/router'
import { PLAIN_USER_AGENT, RELEASE_CHECK_LAST_TAGGED_DATE_KEY, utcDateString } from './release-check'

const logger = pino({ level: 'silent' })
const TcpAddressSchema = z.object({ port: z.number().int().positive() })
const ElectrumRequestSchema = z.object({
  id: z.union([z.number(), z.string(), z.null()]).optional(),
  method: z.string(),
})

interface TestCertBundle {
  key: string
  cert: string
}

function tcpPort(address: net.AddressInfo | string | null): number {
  return parseUnknown(TcpAddressSchema, address).expect('Expected TCP listener').port
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value
}

function createTestCert(): TestCertBundle {
  const dir = mkdtempSync(join(tmpdir(), 'bcc-rc-int-tls-'))
  try {
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-nodes',
        '-subj',
        '/CN=release-integration.invalid',
        '-addext',
        'subjectAltName=DNS:release-integration.invalid,IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    )
    return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function startFakeElectrum(): Promise<{ port: number }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => {
      sockets.delete(socket)
    })
    socket.on('error', () => undefined)
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString()
      for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        const parsed = parseUnknown(ElectrumRequestSchema, JSON.parse(line)).expect('JSON-RPC request')
        const result = parsed.method === 'server.version' ? ['TestElectrum', '1.4'] : null
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? null, result })}\n`)
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = tcpPort(server.address())
  onTestFinished(async () => {
    for (const s of sockets) {
      s.destroy()
    }
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  })
  return { port }
}

async function startHttpLatestFake(): Promise<{
  port: number
  requests: Array<{ url: string; userAgent: string | undefined }>
}> {
  const requests: Array<{ url: string; userAgent: string | undefined }> = []
  const server = http.createServer((req, res) => {
    requests.push({
      url: req.url ?? '',
      userAgent: singleHeader(req.headers['user-agent']),
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ tag: 'v99.0.0_0' }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = tcpPort(server.address())
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  })
  return { port, requests }
}

async function startHttpsLatestFake(certBundle: TestCertBundle): Promise<{
  port: number
  requests: Array<{ url: string; userAgent: string | undefined }>
}> {
  const requests: Array<{ url: string; userAgent: string | undefined }> = []
  const server = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
    requests.push({
      url: req.url ?? '',
      userAgent: singleHeader(req.headers['user-agent']),
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ tag: 'v99.0.0_0' }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = tcpPort(server.address())
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  })
  return { port, requests }
}

async function startSocksForwarder(
  targetHost: string,
  targetPort: number,
): Promise<{ port: number; connects: number }> {
  const state = { port: 0, connects: 0 }
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => {
      sockets.delete(client)
    })
    client.on('error', () => undefined)
    let stage: 'greeting' | 'auth' | 'command' | 'piped' = 'greeting'
    let buf = Buffer.alloc(0)
    client.on('data', (chunk) => {
      if (stage === 'piped') {
        return
      }
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        if (stage === 'greeting') {
          if (buf.length < 2) {
            return
          }
          const n = buf[1] ?? 0
          if (buf.length < 2 + n) {
            return
          }
          const methods = [...buf.subarray(2, 2 + n)]
          buf = buf.subarray(2 + n)
          if (methods.includes(0x02)) {
            stage = 'auth'
            client.write(Buffer.from([0x05, 0x02]))
          } else {
            stage = 'command'
            client.write(Buffer.from([0x05, 0x00]))
          }
        } else if (stage === 'auth') {
          if (buf.length < 2) {
            return
          }
          const ulen = buf[1] ?? 0
          if (buf.length < 3 + ulen) {
            return
          }
          const plen = buf[2 + ulen] ?? 0
          if (buf.length < 3 + ulen + plen) {
            return
          }
          buf = buf.subarray(3 + ulen + plen)
          stage = 'command'
          client.write(Buffer.from([0x01, 0x00]))
        } else {
          if (buf.length < 5) {
            return
          }
          const len = buf[4] ?? 0
          if (buf.length < 5 + len + 2) {
            return
          }
          const host = buf.subarray(5, 5 + len).toString('utf8')
          buf = buf.subarray(5 + len + 2)
          if (host !== 'release-integration.invalid') {
            client.end(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }
          state.connects += 1
          stage = 'piped'
          const upstream = net.connect({ host: targetHost, port: targetPort }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (buf.length > 0) {
              upstream.write(buf)
              buf = Buffer.alloc(0)
            }
            client.pipe(upstream)
            upstream.pipe(client)
          })
          sockets.add(upstream)
          upstream.on('close', () => {
            sockets.delete(upstream)
            client.destroy()
          })
          upstream.on('error', () => {
            client.destroy()
          })
          return
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  state.port = tcpPort(server.address())
  onTestFinished(async () => {
    for (const s of sockets) {
      s.destroy()
    }
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  })
  return state
}

function stubEnv(dataDir: string, electrumPort: number): void {
  const spy = vi.spyOn(environment, 'loadEnv').mockReturnValue({
    HOST: '127.0.0.1',
    PORT: 3400,
    ELECTRUM_HOST: '127.0.0.1',
    ELECTRUM_PORT: electrumPort,
    ELECTRUM_PROTOCOL: 'tcp',
    BITCOIN_NETWORK: 'mainnet',
    DATA_DIR: dataDir,
    APP_DIR: dataDir,
    MEMPOOL_API_URL: 'http://127.0.0.1:1',
    STRIKE_API_URL: 'http://127.0.0.1:1',
    LOG_LEVEL: 'silent',
    SENTINEL_ALLOW_IP_HOSTS: false,
    SENTINEL_WAIT_FOR_ELECTRUM: false,
  })
  onTestFinished(() => {
    spy.mockRestore()
  })
}

describe('release-check real-SQLite persistence and Tor integration', () => {
  it('persists the UTC tagged date in SQLite, hides it from the settings API, and sends plain UA after a same-day restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bcc-rc-restart-'))
    onTestFinished(() => {
      rmSync(dataDir, { recursive: true, force: true })
    })
    const electrum = await startFakeElectrum()
    const fake = await startHttpLatestFake()
    stubEnv(dataDir, electrum.port)

    const releaseCheckUrl = `http://127.0.0.1:${fake.port}/latest.json`
    const firstCtx = (
      await createAppContext(logger, {
        connectionProfiles: true,
        waitForElectrum: false,
        releaseVersion: '1.4.4:0',
        releasePlatform: 'mac',
        releaseCheckUrl,
      })
    ).unwrap()
    try {
      const beforeUtc = utcDateString(Date.now())
      await firstCtx.releaseCheckService.checkIfDue()
      const afterUtc = utcDateString(Date.now())
      expect(firstCtx.releaseCheckService.status()).toEqual({ newVersion: '99.0.0', pending: false })
      const [row] = await firstCtx.database
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, RELEASE_CHECK_LAST_TAGGED_DATE_KEY))
      expect([beforeUtc, afterUtc]).toContain(row?.value)

      const caller = appRouter.createCaller({ app: firstCtx })
      await expect(caller.portalProve.settings.get({ key: RELEASE_CHECK_LAST_TAGGED_DATE_KEY })).rejects.toThrow(
        'Setting is not readable',
      )
      await expect(
        caller.portalProve.settings.update({ key: RELEASE_CHECK_LAST_TAGGED_DATE_KEY, value: '2020-01-01' }),
      ).rejects.toThrow('Setting is not writable')
    } finally {
      await firstCtx.releaseCheckService.stop()
      firstCtx.stopElectrum()
      firstCtx.database.$client.close()
    }

    const secondCtx = (
      await createAppContext(logger, {
        connectionProfiles: true,
        waitForElectrum: false,
        releaseVersion: '1.4.4:0',
        releasePlatform: 'mac',
        releaseCheckUrl,
      })
    ).unwrap()
    try {
      await secondCtx.releaseCheckService.checkIfDue()
      expect(secondCtx.releaseCheckService.status()).toEqual({ newVersion: '99.0.0', pending: false })
    } finally {
      await secondCtx.releaseCheckService.stop()
      secondCtx.stopElectrum()
      secondCtx.database.$client.close()
    }

    expect(fake.requests).toEqual([
      { url: '/latest.json', userAgent: 'BitcoinControlCenter/1.4.4 (mac)' },
      { url: '/latest.json', userAgent: PLAIN_USER_AGENT },
    ])
  })

  it('makes zero clearnet hits when Tor is enabled and unavailable, and routes over SOCKS5h with zero destination DNS when ready', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bcc-rc-tor-int-'))
    onTestFinished(() => {
      rmSync(dataDir, { recursive: true, force: true })
    })
    const electrum = await startFakeElectrum()
    const clearnetFake = await startHttpLatestFake()
    const certBundle = createTestCert()
    const httpsFake = await startHttpsLatestFake(certBundle)
    const socksProxy = await startSocksForwarder('127.0.0.1', httpsFake.port)
    stubEnv(dataDir, electrum.port)

    const seedCtx = (
      await createAppContext(logger, {
        waitForElectrum: false,
      })
    ).unwrap()
    await seedCtx.database.insert(settings).values({ key: 'tor_enabled', value: 'true' })
    await seedCtx.releaseCheckService.stop()
    seedCtx.stopElectrum()
    seedCtx.database.$client.close()

    const stoppedTor = {
      start: vi.fn(async () => ({ state: 'failed' })),
      waitUntilSettled: vi.fn(async () => ({ state: 'stopped' })),
      getStatus: () => ({ state: 'stopped' as const }),
      getSocksProxy: () => null,
    }
    const skipCtx = (
      await createAppContext(logger, {
        connectionProfiles: true,
        waitForElectrum: false,
        tor: stoppedTor,
        releaseVersion: '1.4.4:0',
        releasePlatform: 'mac',
        releaseCheckUrl: `http://127.0.0.1:${clearnetFake.port}/latest.json`,
      })
    ).unwrap()
    try {
      await skipCtx.releaseCheckService.checkIfDue()
      expect(clearnetFake.requests).toEqual([])
      const [row] = await skipCtx.database
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, RELEASE_CHECK_LAST_TAGGED_DATE_KEY))
      expect(row).toBeUndefined()
    } finally {
      await skipCtx.releaseCheckService.stop()
      skipCtx.stopElectrum()
      skipCtx.database.$client.close()
    }

    const dnsSpy = vi.spyOn(dns, 'lookup')
    onTestFinished(() => {
      dnsSpy.mockRestore()
    })

    const readyTor = {
      start: vi.fn(async () => ({ state: 'ready' })),
      waitUntilSettled: vi.fn(async () => ({ state: 'ready' })),
      getStatus: () => ({ state: 'ready' as const }),
      getSocksProxy: () => ({ host: '127.0.0.1', port: socksProxy.port }),
    }
    const torUrl = `https://release-integration.invalid:${httpsFake.port}/latest.json`
    const torCtx1 = (
      await createAppContext(logger, {
        connectionProfiles: true,
        waitForElectrum: false,
        tor: readyTor,
        releaseVersion: '1.4.4:0',
        releasePlatform: 'mac',
        releaseCheckUrl: torUrl,
        releaseCheckTls: { ca: certBundle.cert },
      })
    ).unwrap()
    try {
      await torCtx1.releaseCheckService.checkIfDue()
      expect(torCtx1.releaseCheckService.status().newVersion).toBe('99.0.0')
    } finally {
      await torCtx1.releaseCheckService.stop()
      torCtx1.stopElectrum()
      torCtx1.database.$client.close()
    }

    const torCtx2 = (
      await createAppContext(logger, {
        connectionProfiles: true,
        waitForElectrum: false,
        tor: readyTor,
        releaseVersion: '1.4.4:0',
        releasePlatform: 'mac',
        releaseCheckUrl: torUrl,
        releaseCheckTls: { ca: certBundle.cert },
      })
    ).unwrap()
    try {
      await torCtx2.releaseCheckService.checkIfDue()
      expect(torCtx2.releaseCheckService.status().newVersion).toBe('99.0.0')
    } finally {
      await torCtx2.releaseCheckService.stop()
      torCtx2.stopElectrum()
      torCtx2.database.$client.close()
    }

    expect(dnsSpy.mock.calls.map(([hostname]) => hostname)).not.toContain('release-integration.invalid')
    expect(socksProxy.connects).toBe(2)
    expect(httpsFake.requests).toEqual([
      { url: '/latest.json', userAgent: 'BitcoinControlCenter/1.4.4 (mac)' },
      { url: '/latest.json', userAgent: PLAIN_USER_AGENT },
    ])
  })
})
