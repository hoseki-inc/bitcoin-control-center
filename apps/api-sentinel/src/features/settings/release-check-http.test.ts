import { execFileSync } from 'node:child_process'
import dns from 'node:dns'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { releaseHttpGet } from './release-check-http'

const TcpAddressSchema = z.object({ port: z.number().int().positive() })
const SocketConnectTargetSchema = z.object({
  port: z.number(),
  host: z.string().optional(),
})

function tcpPort(address: net.AddressInfo | string | null): number {
  return parseUnknown(TcpAddressSchema, address).expect('Expected TCP listener').port
}

interface TestCertificate {
  key: string
  cert: string
}

function createTestCertificate(san: string): TestCertificate {
  const dir = mkdtempSync(join(tmpdir(), 'bcc-release-tls-'))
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
        '/CN=release-check-fixture.invalid',
        '-addext',
        `subjectAltName=${san}`,
      ],
      { stdio: 'ignore' },
    )
    return {
      key: readFileSync(keyPath, 'utf8'),
      cert: readFileSync(certPath, 'utf8'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

interface RecordedHttpRequest {
  method: string | undefined
  url: string | undefined
  headers: Record<string, string | string[] | undefined>
}

interface TestHttpsServer {
  port: number
  cert: string
  requests: RecordedHttpRequest[]
  close: () => Promise<void>
}

async function startHttpsServer(
  certBundle: TestCertificate,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<TestHttpsServer> {
  const requests: RecordedHttpRequest[] = []
  const sockets = new Set<net.Socket>()
  const server = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers } })
    handler(req, res)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => {
      sockets.delete(socket)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = tcpPort(server.address())
  const close = async (): Promise<void> => {
    for (const socket of sockets) {
      socket.destroy()
    }
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  }
  onTestFinished(close)
  return { port, cert: certBundle.cert, requests, close }
}

interface SocksConnectionRecord {
  methods: number[]
  auth: { userId: string; password: string } | null
  atyp: number | null
  destinationHost: string | null
  destinationPort: number | null
}

interface TestSocksProxy {
  port: number
  records: SocksConnectionRecord[]
  close: () => Promise<void>
}

async function startSocks5Proxy(options: {
  routes: ReadonlyMap<string, { host: string; port: number }>
  mode?: 'forward' | 'reject-connect' | 'hang-handshake'
}): Promise<TestSocksProxy> {
  const mode = options.mode ?? 'forward'
  const records: SocksConnectionRecord[] = []
  const activeSockets = new Set<net.Socket>()

  const server = net.createServer((client) => {
    activeSockets.add(client)
    client.on('close', () => {
      activeSockets.delete(client)
    })
    client.on('error', () => undefined)

    const record: SocksConnectionRecord = {
      methods: [],
      auth: null,
      atyp: null,
      destinationHost: null,
      destinationPort: null,
    }
    records.push(record)

    let stage: 'greeting' | 'auth' | 'command' | 'piped' = 'greeting'
    let buf = Buffer.alloc(0)

    const processBuffer = (): void => {
      for (;;) {
        if (stage === 'greeting') {
          if (buf.length < 2) {
            return
          }
          const nmethods = buf[1] ?? 0
          if (buf.length < 2 + nmethods) {
            return
          }
          record.methods = [...buf.subarray(2, 2 + nmethods)]
          buf = buf.subarray(2 + nmethods)
          if (mode === 'hang-handshake') {
            return
          }
          if (record.methods.includes(0x02)) {
            stage = 'auth'
            client.write(Buffer.from([0x05, 0x02]))
          } else if (record.methods.includes(0x00)) {
            stage = 'command'
            client.write(Buffer.from([0x05, 0x00]))
          } else {
            client.end(Buffer.from([0x05, 0xff]))
            return
          }
        } else if (stage === 'auth') {
          if (buf.length < 2) {
            return
          }
          const ulen = buf[1] ?? 0
          if (buf.length < 2 + ulen + 1) {
            return
          }
          const plen = buf[2 + ulen] ?? 0
          if (buf.length < 3 + ulen + plen) {
            return
          }
          const userId = buf.subarray(2, 2 + ulen).toString('utf8')
          const password = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8')
          record.auth = { userId, password }
          buf = buf.subarray(3 + ulen + plen)
          stage = 'command'
          client.write(Buffer.from([0x01, 0x00]))
        } else if (stage === 'command') {
          if (buf.length < 4) {
            return
          }
          const atyp = buf[3] ?? 0
          let host = ''
          let headerLen = 0
          if (atyp === 0x03) {
            if (buf.length < 5) {
              return
            }
            const len = buf[4] ?? 0
            headerLen = 5 + len + 2
            if (buf.length < headerLen) {
              return
            }
            host = buf.subarray(5, 5 + len).toString('utf8')
          } else if (atyp === 0x01) {
            headerLen = 4 + 4 + 2
            if (buf.length < headerLen) {
              return
            }
            host = `${buf[4] ?? 0}.${buf[5] ?? 0}.${buf[6] ?? 0}.${buf[7] ?? 0}`
          } else {
            client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }
          const port = buf.readUInt16BE(headerLen - 2)
          record.atyp = atyp
          record.destinationHost = host
          record.destinationPort = port
          buf = buf.subarray(headerLen)

          if (mode === 'reject-connect') {
            client.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }

          const target = options.routes.get(`${host}:${port}`)
          if (target === undefined) {
            client.end(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }

          stage = 'piped'
          const upstream = net.connect({ host: target.host, port: target.port }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (buf.length > 0) {
              upstream.write(buf)
              buf = Buffer.alloc(0)
            }
            client.pipe(upstream)
            upstream.pipe(client)
          })
          activeSockets.add(upstream)
          upstream.on('close', () => {
            activeSockets.delete(upstream)
            client.destroy()
          })
          upstream.on('error', () => {
            client.destroy()
          })
          return
        } else {
          return
        }
      }
    }

    client.on('data', (chunk) => {
      if (stage === 'piped') {
        return
      }
      buf = Buffer.concat([buf, chunk])
      processBuffer()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = tcpPort(server.address())
  const close = async (): Promise<void> => {
    for (const socket of activeSockets) {
      socket.destroy()
    }
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  }
  onTestFinished(close)
  return { port, records, close }
}

interface NetworkActivity {
  dnsLookups: () => string[]
  dialedTargets: () => Array<{ host: string; port: number }>
}

function recordNetworkActivity(): NetworkActivity {
  const dnsSpy = vi.spyOn(dns, 'lookup')
  onTestFinished(() => {
    dnsSpy.mockRestore()
  })

  const socketSpy = vi.spyOn(net.Socket.prototype, 'connect')
  onTestFinished(() => {
    socketSpy.mockRestore()
  })

  return {
    dnsLookups: (): string[] => dnsSpy.mock.calls.map(([hostname]) => hostname),
    dialedTargets: (): Array<{ host: string; port: number }> => {
      const targets: Array<{ host: string; port: number }> = []
      for (const call of socketSpy.mock.calls) {
        const first: unknown = call[0]
        const candidate: unknown = Array.isArray(first) ? first[0] : first
        const parsed = parseUnknown(SocketConnectTargetSchema, candidate)
        if (parsed.isOk()) {
          const target = parsed.unwrap()
          targets.push({ host: target.host ?? 'localhost', port: target.port })
        }
      }
      return targets
    },
  }
}

const VALID_CERT = createTestCertificate('DNS:release-check-fixture.invalid,IP:127.0.0.1')
const WRONG_HOST_CERT = createTestCertificate('DNS:other-host.invalid')
const UNTRUSTED_CERT = createTestCertificate('DNS:release-check-fixture.invalid,IP:127.0.0.1')

describe('release-check HTTP(S) transport', () => {
  it('routes HTTPS over SOCKS5h with domain ATYP, ephemeral isolation auth, zero destination DNS lookups, and zero direct dials', async () => {
    const server = await startHttpsServer(VALID_CERT, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ tag: 'v1.4.5_0' }))
    })
    const proxy = await startSocks5Proxy({
      routes: new Map([[`release-check-fixture.invalid:${server.port}`, { host: '127.0.0.1', port: server.port }]]),
    })

    const activity = recordNetworkActivity()

    const url = `https://release-check-fixture.invalid:${server.port}/latest.json`
    const first = await releaseHttpGet({
      url,
      proxy: { host: '127.0.0.1', port: proxy.port, isolate: true },
      timeoutMs: 10_000,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      tls: { ca: server.cert },
      onConnected: async () => ({
        Accept: 'application/json',
        'User-Agent': 'BitcoinControlCenter/1.4.5 (mac)',
      }),
    })
    const second = await releaseHttpGet({
      url,
      proxy: { host: '127.0.0.1', port: proxy.port, isolate: true },
      timeoutMs: 10_000,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      tls: { ca: server.cert },
      onConnected: async () => ({
        Accept: 'application/json',
        'User-Agent': 'BitcoinControlCenter',
      }),
    })

    expect(first.isOk()).toBe(true)
    expect(first.unwrap()).toEqual({ statusCode: 200, body: '{"tag":"v1.4.5_0"}' })
    expect(second.isOk()).toBe(true)
    expect(activity.dnsLookups()).not.toContain('release-check-fixture.invalid')
    expect(activity.dialedTargets().some((target) => target.host === 'release-check-fixture.invalid')).toBe(false)
    expect(activity.dialedTargets().filter((target) => target.port === proxy.port)).toHaveLength(2)
    expect(proxy.records).toHaveLength(2)
    expect(proxy.records[0]?.atyp).toBe(0x03)
    expect(proxy.records[0]?.destinationHost).toBe('release-check-fixture.invalid')
    expect(proxy.records[0]?.destinationPort).toBe(server.port)
    expect(proxy.records[0]?.auth).not.toBeNull()
    expect(proxy.records[1]?.auth).not.toBeNull()
    expect(proxy.records[0]?.auth?.userId).toBe('<torS0X>0')
    expect(proxy.records[1]?.auth?.userId).toBe('<torS0X>0')
    expect(proxy.records[0]?.auth?.password).not.toBe(proxy.records[1]?.auth?.password)
    expect(server.requests).toHaveLength(2)
    expect(server.requests[0]?.url).toBe('/latest.json')
    expect(server.requests[0]?.headers['accept']).toBe('application/json')
    expect(server.requests[0]?.headers['user-agent']).toBe('BitcoinControlCenter/1.4.5 (mac)')
    expect(server.requests[0]?.headers['cookie']).toBeUndefined()
    expect(server.requests[1]?.headers['user-agent']).toBe('BitcoinControlCenter')
  })

  it('omits SOCKS auth for operator-supplied proxies when isolate is false', async () => {
    const server = await startHttpsServer(VALID_CERT, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"tag":"v1.4.5_0"}')
    })
    const proxy = await startSocks5Proxy({
      routes: new Map([[`release-check-fixture.invalid:${server.port}`, { host: '127.0.0.1', port: server.port }]]),
    })

    const result = await releaseHttpGet({
      url: `https://release-check-fixture.invalid:${server.port}/latest.json`,
      proxy: { host: '127.0.0.1', port: proxy.port, isolate: false },
      timeoutMs: 10_000,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      tls: { ca: server.cert },
      onConnected: async () => ({ Accept: 'application/json', 'User-Agent': 'BitcoinControlCenter' }),
    })

    expect(result.isOk()).toBe(true)
    expect(proxy.records[0]?.methods).toEqual([0x00])
    expect(proxy.records[0]?.auth).toBeNull()
  })

  it('never leaks DNS or direct dials on SOCKS refusal, bad cert, timeout, or abort, and never calls onConnected pre-TLS', async () => {
    const activity = recordNetworkActivity()

    const onConnected = vi.fn(async () => ({ Accept: 'application/json', 'User-Agent': 'BitcoinControlCenter' }))

    const closedProxy = net.createServer()
    await new Promise<void>((resolve) => {
      closedProxy.listen(0, '127.0.0.1', resolve)
    })
    const closedPort = tcpPort(closedProxy.address())
    await new Promise<void>((resolve) => {
      closedProxy.close(() => {
        resolve()
      })
    })

    const refused = await releaseHttpGet({
      url: 'https://release-check-fixture.invalid:443/latest.json',
      proxy: { host: '127.0.0.1', port: closedPort, isolate: true },
      timeoutMs: 5_000,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      onConnected,
    })
    expect(refused.isErr()).toBe(true)
    expect(refused.unwrapErr().kind).toBe('unreachable')

    const rejectingProxy = await startSocks5Proxy({ routes: new Map(), mode: 'reject-connect' })
    const rejected = await releaseHttpGet({
      url: 'https://release-check-fixture.invalid:443/latest.json',
      proxy: { host: '127.0.0.1', port: rejectingProxy.port, isolate: true },
      timeoutMs: 5_000,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      onConnected,
    })
    expect(rejected.isErr()).toBe(true)

    const wrongHostServer = await startHttpsServer(WRONG_HOST_CERT, (_req, res) => {
      res.writeHead(200)
      res.end('{"tag":"v1.4.5_0"}')
    })
    const untrustedServer = await startHttpsServer(UNTRUSTED_CERT, (_req, res) => {
      res.writeHead(200)
      res.end('{"tag":"v1.4.5_0"}')
    })
    const certProxy = await startSocks5Proxy({
      routes: new Map([
        [`release-check-fixture.invalid:${wrongHostServer.port}`, { host: '127.0.0.1', port: wrongHostServer.port }],
        [`release-check-fixture.invalid:${untrustedServer.port}`, { host: '127.0.0.1', port: untrustedServer.port }],
      ]),
    })

    const wrongHost = await releaseHttpGet({
      url: `https://release-check-fixture.invalid:${wrongHostServer.port}/latest.json`,
      proxy: { host: '127.0.0.1', port: certProxy.port, isolate: true },
      timeoutMs: 5_000,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      tls: { ca: wrongHostServer.cert },
      onConnected,
    })
    expect(wrongHost.isErr()).toBe(true)
    expect(wrongHostServer.requests).toHaveLength(0)

    const untrusted = await releaseHttpGet({
      url: `https://release-check-fixture.invalid:${untrustedServer.port}/latest.json`,
      proxy: { host: '127.0.0.1', port: certProxy.port, isolate: true },
      timeoutMs: 5_000,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      tls: { ca: VALID_CERT.cert },
      onConnected,
    })
    expect(untrusted.isErr()).toBe(true)
    expect(untrustedServer.requests).toHaveLength(0)

    const hangingProxy = await startSocks5Proxy({ routes: new Map(), mode: 'hang-handshake' })
    const timedOut = await releaseHttpGet({
      url: 'https://release-check-fixture.invalid:443/latest.json',
      proxy: { host: '127.0.0.1', port: hangingProxy.port, isolate: true },
      timeoutMs: 150,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      onConnected,
    })
    expect(timedOut.isErr()).toBe(true)
    expect(timedOut.unwrapErr().kind).toBe('unreachable')

    const abortController = new AbortController()
    const aborting = releaseHttpGet({
      url: 'https://release-check-fixture.invalid:443/latest.json',
      proxy: { host: '127.0.0.1', port: hangingProxy.port, isolate: true },
      timeoutMs: 10_000,
      maxBodyBytes: 4096,
      signal: abortController.signal,
      onConnected,
    })
    setTimeout(() => {
      abortController.abort()
    }, 50)
    const aborted = await aborting
    expect(aborted.isErr()).toBe(true)
    expect(aborted.unwrapErr().kind).toBe('unreachable')

    expect(onConnected).not.toHaveBeenCalled()
    expect(activity.dnsLookups()).not.toContain('release-check-fixture.invalid')
    expect(activity.dialedTargets().some((target) => target.host === 'release-check-fixture.invalid')).toBe(false)
    expect(activity.dialedTargets().some((target) => target.port === 443)).toBe(false)
  })

  it('uses identical headers on direct HTTPS, does not follow redirects, and enforces the 4 KiB cap', async () => {
    let mode: 'ok' | 'redirect' | 'exact' | 'too-large' | 'truncated' = 'ok'
    const server = await startHttpsServer(VALID_CERT, (_req, res) => {
      if (mode === 'redirect') {
        res.writeHead(308, { location: 'https://example.invalid/latest.json' })
        res.end()
        return
      }
      if (mode === 'exact') {
        const answer = '{"tag":"v1.4.5_0"}'
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(answer + ' '.repeat(4096 - answer.length))
        return
      }
      if (mode === 'too-large') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(' '.repeat(4097))
        return
      }
      if (mode === 'truncated') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' })
        res.write('{"tag":')
        res.socket?.destroy()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"tag":"v1.4.5_0"}')
    })

    const request = async () =>
      releaseHttpGet({
        url: `https://127.0.0.1:${server.port}/latest.json`,
        proxy: null,
        timeoutMs: 10_000,
        maxBodyBytes: 4096,
        signal: new AbortController().signal,
        tls: { ca: server.cert },
        onConnected: async () => ({ Accept: 'application/json', 'User-Agent': 'BitcoinControlCenter' }),
      })

    const ok = await request()
    expect(ok.isOk()).toBe(true)
    expect(server.requests[0]?.headers['accept']).toBe('application/json')
    expect(server.requests[0]?.headers['user-agent']).toBe('BitcoinControlCenter')
    expect(server.requests[0]?.headers['connection']).toBe('close')
    expect(server.requests[0]?.headers['cookie']).toBeUndefined()

    mode = 'redirect'
    const redirect = await request()
    expect(redirect.isErr()).toBe(true)
    expect(redirect.unwrapErr().kind).toBe('bad-answer')
    expect(server.requests).toHaveLength(2)

    mode = 'exact'
    const exact = await request()
    expect(exact.isOk()).toBe(true)
    expect(exact.unwrap().body).toHaveLength(4096)

    mode = 'too-large'
    const tooLarge = await request()
    expect(tooLarge.isErr()).toBe(true)
    expect(tooLarge.unwrapErr().kind).toBe('bad-answer')

    mode = 'truncated'
    const truncated = await request()
    expect(truncated.isErr()).toBe(true)
    expect(truncated.unwrapErr().kind).toBe('unreachable')
  })

  it('catches a peer socket reset or close during onConnected without uncaught exceptions and sends nothing', async () => {
    const uncaught: Error[] = []
    const onUncaught = (error: Error): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', onUncaught)
    onTestFinished(() => {
      process.off('uncaughtException', onUncaught)
    })

    for (const mode of ['reset', 'end'] as const) {
      let releaseServerDrop!: () => void
      const dropReady = new Promise<void>((resolve) => {
        releaseServerDrop = resolve
      })
      const sockets = new Set<net.Socket>()
      const requests: string[] = []
      const server = https.createServer({ key: VALID_CERT.key, cert: VALID_CERT.cert }, (req, res) => {
        requests.push(req.url ?? '')
        res.writeHead(200)
        res.end('{"tag":"v1.4.5_0"}')
      })
      server.on('connection', (rawSocket) => {
        if (!(rawSocket instanceof net.Socket)) {
          return
        }
        sockets.add(rawSocket)
        rawSocket.on('close', () => {
          sockets.delete(rawSocket)
        })
        if (mode === 'reset') {
          void dropReady.then(() => {
            rawSocket.resetAndDestroy()
          })
        }
      })
      server.on('secureConnection', (tlsSocket) => {
        if (mode === 'end') {
          void dropReady.then(() => {
            tlsSocket.end()
          })
        }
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

      const result = await releaseHttpGet({
        url: `https://127.0.0.1:${port}/latest.json`,
        proxy: null,
        timeoutMs: 5_000,
        maxBodyBytes: 4096,
        signal: new AbortController().signal,
        tls: { ca: VALID_CERT.cert },
        onConnected: async () => {
          releaseServerDrop()
          await new Promise((resolve) => {
            setTimeout(resolve, 60)
          })
          return { Accept: 'application/json', 'User-Agent': 'BitcoinControlCenter/1.4.5 (mac)' }
        },
      })

      expect(result.isErr()).toBe(true)
      expect(result.unwrapErr().kind).toBe('unreachable')
      expect(requests).toEqual([])
    }

    const skippedServer = await startHttpsServer(VALID_CERT, (_req, res) => {
      res.writeHead(200)
      res.end('{"tag":"v1.4.5_0"}')
    })
    const skipped = await releaseHttpGet({
      url: `https://127.0.0.1:${skippedServer.port}/latest.json`,
      proxy: null,
      timeoutMs: 5_000,
      maxBodyBytes: 4096,
      signal: new AbortController().signal,
      tls: { ca: skippedServer.cert },
      onConnected: async () => null,
    })
    expect(skipped.isErr()).toBe(true)
    expect(skipped.unwrapErr().kind).toBe('skipped')
    expect(skippedServer.requests).toHaveLength(0)
    expect(uncaught).toEqual([])
  })
})
