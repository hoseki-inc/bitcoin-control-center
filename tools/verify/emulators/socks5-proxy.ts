import { type Socket, connect, createServer } from 'node:net'
import { boundPort } from '../run'

export interface LoopbackSocks5Options {
  rewrites?: ReadonlyMap<number, number>
  log?: (line: string) => void
}

export interface LoopbackSocks5Proxy {
  readonly port: number
  setRewrite: (fromPort: number, toPort: number) => void
  clearRewrite: (fromPort: number) => void
  blockPort: (port: number) => void
  refusedHosts: () => readonly string[]
  close: () => Promise<void>
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]'
}

function socks5Reply(code: number): Buffer {
  return Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
}

interface ParsedConnectRequest {
  host: string
  port: number
  consumed: number
}

function parseConnectRequest(buf: Buffer): ParsedConnectRequest | 'need-more' | 'invalid' {
  if (buf.length < 4) {
    return 'need-more'
  }
  if (buf[0] !== 0x05 || buf[1] !== 0x01) {
    return 'invalid'
  }
  const atyp = buf[3]
  if (atyp === 0x01) {
    if (buf.length < 10) {
      return 'need-more'
    }
    const host = `${buf.readUInt8(4)}.${buf.readUInt8(5)}.${buf.readUInt8(6)}.${buf.readUInt8(7)}`
    const port = buf.readUInt16BE(8)
    return { host, port, consumed: 10 }
  }
  if (atyp === 0x03) {
    if (buf.length < 5) {
      return 'need-more'
    }
    const len = buf[4] ?? 0
    if (buf.length < 5 + len + 2) {
      return 'need-more'
    }
    const host = buf.subarray(5, 5 + len).toString('utf8')
    const port = buf.readUInt16BE(5 + len)
    return { host, port, consumed: 5 + len + 2 }
  }
  if (atyp === 0x04) {
    if (buf.length < 22) {
      return 'need-more'
    }
    const parts: string[] = []
    for (let i = 0; i < 8; i += 1) {
      parts.push(buf.readUInt16BE(4 + i * 2).toString(16))
    }
    const host = parts.every((p, idx) => (idx < 7 ? p === '0' : p === '1')) ? '::1' : parts.join(':')
    const port = buf.readUInt16BE(20)
    return { host, port, consumed: 22 }
  }
  return 'invalid'
}

export async function startLoopbackSocks5Proxy(options: LoopbackSocks5Options = {}): Promise<LoopbackSocks5Proxy> {
  const rewrites = new Map<number, number>(options.rewrites ?? [])
  const blockedPorts = new Set<number>()
  const log = options.log ?? (() => undefined)
  const refused: string[] = []
  const sockets = new Set<Socket>()
  const tunnels = new Set<{ fromPort: number; client: Socket; upstream: Socket }>()

  const server = createServer((client) => {
    sockets.add(client)
    client.on('close', () => {
      sockets.delete(client)
    })
    client.on('error', () => {
      client.destroy()
    })

    let phase: 'greeting' | 'request' | 'tunnel' = 'greeting'
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    let upstream: Socket | null = null

    const onData = (chunk: Buffer): void => {
      if (phase === 'tunnel') {
        return
      }
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      if (phase === 'greeting') {
        if (buffer.length < 2) {
          return
        }
        if (buffer[0] !== 0x05) {
          client.destroy()
          return
        }
        const nmethods = buffer[1] ?? 0
        if (buffer.length < 2 + nmethods) {
          return
        }
        const methods = buffer.subarray(2, 2 + nmethods)
        if (!methods.includes(0x00)) {
          client.end(Buffer.from([0x05, 0xff]))
          return
        }
        buffer = buffer.subarray(2 + nmethods)
        phase = 'request'
        client.write(Buffer.from([0x05, 0x00]))
      }

      const parsed = parseConnectRequest(buffer)
      if (parsed === 'need-more') {
        return
      }
      if (parsed === 'invalid') {
        client.end(socks5Reply(0x07))
        return
      }
      const remainder = buffer.subarray(parsed.consumed)
      buffer = Buffer.alloc(0)
      if (!isLoopbackHost(parsed.host)) {
        const entry = `${parsed.host}:${parsed.port}`
        refused.push(entry)
        log(`socks5 refuse non-loopback ${entry}`)
        client.end(socks5Reply(0x02))
        return
      }
      if (blockedPorts.has(parsed.port)) {
        log(`socks5 refuse blocked loopback port ${parsed.host}:${parsed.port}`)
        client.end(socks5Reply(0x05))
        return
      }
      const rewrittenPort = rewrites.get(parsed.port)
      const targetPort = rewrittenPort ?? parsed.port
      const targetHost = parsed.host === '::1' && rewrittenPort === undefined ? '::1' : '127.0.0.1'
      if (rewrittenPort !== undefined) {
        log(`socks5 rewrite ${parsed.host}:${parsed.port} -> 127.0.0.1:${rewrittenPort}`)
      }
      phase = 'tunnel'
      client.off('data', onData)
      upstream = connect({ host: targetHost, port: targetPort })
      sockets.add(upstream)
      const sock = upstream
      const tunnel = { fromPort: parsed.port, client, upstream: sock }
      tunnels.add(tunnel)
      sock.on('close', () => {
        sockets.delete(sock)
        tunnels.delete(tunnel)
        client.destroy()
      })
      sock.on('connect', () => {
        client.write(socks5Reply(0x00))
        if (remainder.length > 0) {
          sock.write(remainder)
        }
        client.pipe(sock)
        sock.pipe(client)
      })
      sock.on('error', () => {
        if (!client.destroyed) {
          client.end(socks5Reply(0x05))
        }
        sock.destroy()
      })
      client.on('close', () => {
        sock.destroy()
      })
    }

    client.on('data', onData)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve()
    })
  })
  const port = boundPort(server.address())
  return {
    port,
    setRewrite: (fromPort, toPort) => {
      blockedPorts.delete(fromPort)
      rewrites.set(fromPort, toPort)
      for (const tunnel of tunnels) {
        if (tunnel.fromPort === fromPort) {
          tunnel.client.destroy()
          tunnel.upstream.destroy()
        }
      }
    },
    clearRewrite: (fromPort) => {
      rewrites.delete(fromPort)
      for (const tunnel of tunnels) {
        if (tunnel.fromPort === fromPort) {
          tunnel.client.destroy()
          tunnel.upstream.destroy()
        }
      }
    },
    blockPort: (blockedPort) => {
      blockedPorts.add(blockedPort)
      rewrites.delete(blockedPort)
      for (const tunnel of tunnels) {
        if (tunnel.fromPort === blockedPort) {
          tunnel.client.destroy()
          tunnel.upstream.destroy()
        }
      }
    },
    refusedHosts: () => [...refused],
    close: async () => {
      for (const socket of sockets) {
        socket.destroy()
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    },
  }
}

export async function socks5HttpGet(
  socksPort: number,
  targetHost: string,
  targetPort: number,
  path: string,
  timeoutMs = 5_000,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: socksPort })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`SOCKS5 probe to ${targetHost}:${targetPort}${path} timed out after ${timeoutMs} ms`))
    }, timeoutMs)

    const finish = (err: Error | null, result?: { status: number; body: string }): void => {
      clearTimeout(timer)
      socket.destroy()
      if (err !== null) {
        reject(err)
      } else if (result !== undefined) {
        resolve(result)
      }
    }

    let stage: 'greeting' | 'connect' | 'http' = 'greeting'
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0)

    socket.on('error', (error) => {
      finish(error)
    })

    socket.on('connect', () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]))
    })

    socket.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
      if (stage === 'greeting') {
        if (buf.length < 2) {
          return
        }
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          finish(new Error(`SOCKS5 greeting rejected (${String(buf[0])}, ${String(buf[1])})`))
          return
        }
        buf = buf.subarray(2)
        stage = 'connect'
        const hostBytes = Buffer.from(targetHost, 'utf8')
        const req = Buffer.alloc(4 + 1 + hostBytes.length + 2)
        req[0] = 0x05
        req[1] = 0x01
        req[2] = 0x00
        req[3] = 0x03
        req[4] = hostBytes.length
        hostBytes.copy(req, 5)
        req.writeUInt16BE(targetPort, 5 + hostBytes.length)
        socket.write(req)
      }

      const currentStage: 'greeting' | 'connect' | 'http' = stage
      if (currentStage === 'connect') {
        if (buf.length < 10) {
          return
        }
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          finish(new Error(`SOCKS5 CONNECT rejected (reply ${String(buf[1])})`))
          return
        }
        buf = buf.subarray(10)
        stage = 'http'
        socket.write(`GET ${path} HTTP/1.0\r\nHost: ${targetHost}:${targetPort}\r\nConnection: close\r\n\r\n`)
      }
    })

    socket.on('end', () => {
      if (stage !== 'http') {
        finish(new Error(`SOCKS5 connection closed during ${stage}`))
        return
      }
      const raw = buf.toString('utf8')
      const splitIdx = raw.indexOf('\r\n\r\n')
      if (splitIdx === -1) {
        finish(new Error(`Malformed HTTP response over SOCKS5: ${raw.slice(0, 120)}`))
        return
      }
      const statusLine = raw.slice(0, raw.indexOf('\r\n'))
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine)
      if (statusMatch === null) {
        finish(new Error(`Unparseable HTTP status line over SOCKS5: ${statusLine}`))
        return
      }
      finish(null, { status: Number(statusMatch[1]), body: raw.slice(splitIdx + 4) })
    })
  })
}
