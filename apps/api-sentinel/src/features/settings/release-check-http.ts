import { randomBytes } from 'node:crypto'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import type { Duplex } from 'node:stream'
import * as tls from 'node:tls'
import { Err, Ok } from '@hoseki/packages/result'
import type { Result } from '@hoseki/packages/result'
import { SocksClient } from 'socks'

const TOR_ISOLATION_USERNAME = '<torS0X>0'

export interface ReleaseHttpProxy {
  host: string
  port: number
  isolate: boolean
}

export interface ReleaseHttpTlsOptions {
  ca?: string | Buffer | Array<string | Buffer>
}

interface Socks5ProxyOptions {
  host: string
  port: number
  type: 5
  userId?: string
  password?: string
}

export interface ReleaseHttpRequestOptions {
  url: string
  proxy: ReleaseHttpProxy | null
  timeoutMs: number
  maxBodyBytes: number
  signal: AbortSignal
  onConnected: () => Promise<Record<string, string> | null>
  tls?: ReleaseHttpTlsOptions
}

export interface ReleaseHttpResponse {
  statusCode: number
  body: string
}

export interface ReleaseHttpError {
  kind: 'unreachable' | 'bad-answer' | 'skipped'
  message: string
}

export type ReleaseHttpGet = (
  options: ReleaseHttpRequestOptions,
) => Promise<Result<ReleaseHttpResponse, ReleaseHttpError>>

class OwnedSocket<T extends net.Socket> {
  public readonly socket: T
  private readonly signal: AbortSignal
  private readonly underlying: OwnedSocket<net.Socket> | null
  private failed = false
  private detached = false

  public constructor(socket: T, signal: AbortSignal, underlying: OwnedSocket<net.Socket> | null = null) {
    this.socket = socket
    this.signal = signal
    this.underlying = underlying
    socket.on('error', this.onFailure)
    socket.on('end', this.onFailure)
    socket.on('close', this.onFailure)
    signal.addEventListener('abort', this.onAbort, { once: true })
    if (signal.aborted || socket.destroyed) {
      this.onAbort()
    }
  }

  public isUsable(): boolean {
    return (
      !this.failed &&
      !this.signal.aborted &&
      !this.socket.destroyed &&
      !this.socket.readableEnded &&
      this.socket.writable
    )
  }

  public destroy(): void {
    this.failed = true
    if (!this.detached) {
      this.detached = true
      this.socket.off('error', this.onFailure)
      this.socket.off('end', this.onFailure)
      this.socket.off('close', this.onFailure)
      this.signal.removeEventListener('abort', this.onAbort)
    }
    this.socket.destroy()
    this.underlying?.destroy()
  }

  private readonly onFailure = (): void => {
    this.failed = true
  }

  private readonly onAbort = (): void => {
    this.failed = true
    this.socket.destroy()
    this.underlying?.destroy()
  }
}

class SingleHttpSocketAgent extends http.Agent {
  private socket: Duplex | null

  public constructor(socket: Duplex) {
    super({ keepAlive: false, maxSockets: 1 })
    this.socket = socket
  }

  public override createConnection(): Duplex {
    const socket = this.socket
    if (socket === null) {
      throw new Error('Prepared HTTP socket was already used')
    }
    this.socket = null
    return socket
  }
}

class SingleHttpsSocketAgent extends https.Agent {
  private socket: Duplex | null

  public constructor(socket: Duplex) {
    super({ keepAlive: false, maxSockets: 1 })
    this.socket = socket
  }

  public override createConnection(): Duplex {
    const socket = this.socket
    if (socket === null) {
      throw new Error('Prepared HTTPS socket was already used')
    }
    this.socket = null
    return socket
  }
}

function unbracketHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function defaultPort(protocol: string): number {
  return protocol === 'https:' ? 443 : 80
}

function resolvePort(url: URL): number {
  return url.port !== '' ? Number(url.port) : defaultPort(url.protocol)
}

function remainingTimeout(deadline: number): number {
  return Math.max(1, deadline - Date.now())
}

function createAbortError(): Error {
  return new Error('Release check aborted')
}

async function openTcpSocket(host: string, port: number, signal: AbortSignal): Promise<OwnedSocket<net.Socket>> {
  if (signal.aborted) {
    throw createAbortError()
  }
  const owned = new OwnedSocket(net.connect({ host, port }), signal)
  return new Promise<OwnedSocket<net.Socket>>((resolve, reject) => {
    let settled = false

    const cleanup = (): void => {
      owned.socket.off('connect', onConnect)
      owned.socket.off('error', onError)
      owned.socket.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }

    const fail = (error: Error): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      owned.destroy()
      reject(error)
    }

    const onConnect = (): void => {
      if (settled) {
        return
      }
      if (!owned.isUsable()) {
        fail(createAbortError())
        return
      }
      settled = true
      cleanup()
      resolve(owned)
    }

    const onError = (error: Error): void => {
      fail(error)
    }

    const onClose = (): void => {
      fail(new Error('TCP connection closed before connecting'))
    }

    const onAbort = (): void => {
      fail(createAbortError())
    }

    owned.socket.once('connect', onConnect)
    owned.socket.once('error', onError)
    owned.socket.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function openSocksSocket(
  proxy: ReleaseHttpProxy,
  destinationHost: string,
  destinationPort: number,
  deadline: number,
  signal: AbortSignal,
): Promise<OwnedSocket<net.Socket>> {
  const ownedProxy = await openTcpSocket(unbracketHost(proxy.host), proxy.port, signal)
  try {
    const proxyOptions: Socks5ProxyOptions = {
      host: unbracketHost(proxy.host),
      port: proxy.port,
      type: 5,
    }
    if (proxy.isolate) {
      proxyOptions.userId = TOR_ISOLATION_USERNAME
      proxyOptions.password = randomBytes(16).toString('hex')
    }
    const { socket } = await SocksClient.createConnection({
      proxy: proxyOptions,
      command: 'connect',
      destination: {
        host: destinationHost,
        port: destinationPort,
      },
      existing_socket: ownedProxy.socket,
      timeout: remainingTimeout(deadline),
    })
    const owned = socket === ownedProxy.socket ? ownedProxy : new OwnedSocket(socket, signal, ownedProxy)
    if (!owned.isUsable()) {
      owned.destroy()
      throw createAbortError()
    }
    return owned
  } catch (error) {
    ownedProxy.destroy()
    throw error
  }
}

async function openTlsSocket(
  options: {
    underlying?: OwnedSocket<net.Socket>
    host?: string
    port?: number
    servername?: string
    ca?: string | Buffer | Array<string | Buffer>
  },
  signal: AbortSignal,
): Promise<OwnedSocket<tls.TLSSocket>> {
  if (signal.aborted || (options.underlying !== undefined && !options.underlying.isUsable())) {
    options.underlying?.destroy()
    throw createAbortError()
  }
  const tlsOptions: tls.ConnectionOptions = {
    rejectUnauthorized: true,
  }
  if (options.underlying !== undefined) {
    tlsOptions.socket = options.underlying.socket
  }
  if (options.host !== undefined) {
    tlsOptions.host = options.host
  }
  if (options.port !== undefined) {
    tlsOptions.port = options.port
  }
  if (options.servername !== undefined) {
    tlsOptions.servername = options.servername
  }
  if (options.ca !== undefined) {
    tlsOptions.ca = options.ca
  }

  const owned = new OwnedSocket(tls.connect(tlsOptions), signal, options.underlying ?? null)
  return new Promise<OwnedSocket<tls.TLSSocket>>((resolve, reject) => {
    let settled = false

    const cleanup = (): void => {
      owned.socket.off('secureConnect', onSecureConnect)
      owned.socket.off('error', onError)
      owned.socket.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }

    const fail = (error: Error): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      owned.destroy()
      reject(error)
    }

    const onSecureConnect = (): void => {
      if (settled) {
        return
      }
      if (!owned.socket.authorized) {
        fail(new Error('TLS certificate was not authorized'))
        return
      }
      if (!owned.isUsable()) {
        fail(createAbortError())
        return
      }
      settled = true
      cleanup()
      resolve(owned)
    }

    const onError = (error: Error): void => {
      fail(error)
    }

    const onClose = (): void => {
      fail(new Error('TLS connection closed before handshake completed'))
    }

    const onAbort = (): void => {
      fail(createAbortError())
    }

    owned.socket.once('secureConnect', onSecureConnect)
    owned.socket.once('error', onError)
    owned.socket.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function prepareSocket(
  url: URL,
  proxy: ReleaseHttpProxy | null,
  deadline: number,
  signal: AbortSignal,
  tlsOverrides?: ReleaseHttpTlsOptions,
): Promise<OwnedSocket<net.Socket | tls.TLSSocket>> {
  const host = unbracketHost(url.hostname)
  const port = resolvePort(url)
  const isHttps = url.protocol === 'https:'
  const servername = net.isIP(host) === 0 ? host : undefined

  if (proxy !== null) {
    const ownedSocks = await openSocksSocket(proxy, host, port, deadline, signal)
    if (!isHttps) {
      return ownedSocks
    }
    return openTlsSocket({ underlying: ownedSocks, servername, ca: tlsOverrides?.ca }, signal)
  }

  if (isHttps) {
    return openTlsSocket({ host, port, servername, ca: tlsOverrides?.ca }, signal)
  }
  return openTcpSocket(host, port, signal)
}

async function sendGetOverSocket(
  url: URL,
  owned: OwnedSocket<net.Socket | tls.TLSSocket>,
  headers: Record<string, string>,
  maxBodyBytes: number,
  signal: AbortSignal,
): Promise<Result<ReleaseHttpResponse, ReleaseHttpError>> {
  if (!owned.isUsable()) {
    owned.destroy()
    return Err({ kind: 'unreachable', message: 'The release check could not reach the website' })
  }

  const isHttps = url.protocol === 'https:'
  const host = unbracketHost(url.hostname)
  const port = resolvePort(url)
  const agent = isHttps ? new SingleHttpsSocketAgent(owned.socket) : new SingleHttpSocketAgent(owned.socket)
  const requestOptions: http.RequestOptions = {
    method: 'GET',
    hostname: host,
    port,
    path: `${url.pathname}${url.search}`,
    headers: {
      ...headers,
      Connection: 'close',
    },
    agent,
  }

  return new Promise<Result<ReleaseHttpResponse, ReleaseHttpError>>((resolve) => {
    let settled = false
    let activeResponse: http.IncomingMessage | null = null

    const finish = (result: Result<ReleaseHttpResponse, ReleaseHttpError>): void => {
      if (settled) {
        return
      }
      settled = true
      signal.removeEventListener('abort', onAbort)
      activeResponse?.destroy()
      request.destroy()
      owned.destroy()
      agent.destroy()
      resolve(result)
    }

    const onAbort = (): void => {
      finish(Err({ kind: 'unreachable', message: 'The release check could not reach the website' }))
    }

    const onResponse = (response: http.IncomingMessage): void => {
      activeResponse = response
      const statusCode = response.statusCode ?? 0
      if (statusCode < 200 || statusCode >= 300) {
        finish(Err({ kind: 'bad-answer', message: `Release check failed with status ${statusCode}` }))
        return
      }

      const chunks: Buffer[] = []
      let size = 0
      let ended = false

      response.on('data', (chunk: Buffer | string) => {
        if (settled) {
          return
        }
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += buffer.byteLength
        if (size > maxBodyBytes) {
          finish(Err({ kind: 'bad-answer', message: 'The release check response was too large' }))
          return
        }
        chunks.push(buffer)
      })

      response.once('end', () => {
        ended = true
        finish(Ok({ statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      })

      response.once('error', () => {
        finish(Err({ kind: 'unreachable', message: 'The release check could not finish reading the response' }))
      })

      response.once('close', () => {
        if (!ended) {
          finish(Err({ kind: 'unreachable', message: 'The release check could not finish reading the response' }))
        }
      })
    }

    const request = isHttps ? https.request(requestOptions, onResponse) : http.request(requestOptions, onResponse)
    request.once('error', () => {
      finish(Err({ kind: 'unreachable', message: 'The release check could not reach the website' }))
    })
    signal.addEventListener('abort', onAbort, { once: true })
    request.end()
  })
}

export async function releaseHttpGet(
  options: ReleaseHttpRequestOptions,
): Promise<Result<ReleaseHttpResponse, ReleaseHttpError>> {
  let url: URL
  try {
    url = new URL(options.url)
  } catch {
    return Err({ kind: 'unreachable', message: 'The release check URL is invalid' })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return Err({ kind: 'unreachable', message: 'The release check URL protocol is unsupported' })
  }

  const controller = new AbortController()
  const onParentAbort = (): void => {
    controller.abort()
  }
  if (options.signal.aborted) {
    return Err({ kind: 'unreachable', message: 'The release check could not reach the website' })
  }
  options.signal.addEventListener('abort', onParentAbort, { once: true })
  const timeout = setTimeout(() => {
    controller.abort()
  }, options.timeoutMs)
  const deadline = Date.now() + options.timeoutMs

  let owned: OwnedSocket<net.Socket | tls.TLSSocket> | null = null
  try {
    owned = await prepareSocket(url, options.proxy, deadline, controller.signal, options.tls)
    if (!owned.isUsable()) {
      owned.destroy()
      return Err({ kind: 'unreachable', message: 'The release check could not reach the website' })
    }
    const headers = await options.onConnected()
    if (headers === null) {
      owned.destroy()
      return Err({ kind: 'skipped', message: 'Release check route changed before sending' })
    }
    if (!owned.isUsable()) {
      owned.destroy()
      return Err({ kind: 'unreachable', message: 'The release check could not reach the website' })
    }
    return await sendGetOverSocket(url, owned, headers, options.maxBodyBytes, controller.signal)
  } catch {
    owned?.destroy()
    return Err({ kind: 'unreachable', message: 'The release check could not reach the website' })
  } finally {
    clearTimeout(timeout)
    options.signal.removeEventListener('abort', onParentAbort)
  }
}
