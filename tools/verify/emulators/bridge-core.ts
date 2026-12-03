import { timingSafeEqual } from 'node:crypto'
import { type IncomingMessage, type Server, type ServerResponse, createServer, request } from 'node:http'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { build } from 'esbuild'
import type { z } from 'zod'
import { REPO_ROOT, boundPort } from '../run'

export type ScriptInjectPosition = 'head-end' | 'head-start'

function findRealHeadOpen(html: string): { start: number; end: number } | null {
  let index = 0
  while (index < html.length) {
    const lt = html.indexOf('<', index)
    if (lt === -1) {
      return null
    }
    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4)
      if (commentEnd === -1) {
        return null
      }
      index = commentEnd + 3
      continue
    }
    if (/^<head(?:[\s/>]|$)/i.test(html.slice(lt, lt + 6))) {
      let cursor = lt + 5
      let quote: '"' | "'" | null = null
      while (cursor < html.length) {
        const ch = html[cursor]
        if (quote !== null) {
          if (ch === quote) {
            quote = null
          }
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '>') {
          return { start: lt, end: cursor + 1 }
        }
        cursor += 1
      }
      return null
    }
    index = lt + 1
  }
  return null
}

export function injectScriptTag(html: string, scriptPath: string, position: ScriptInjectPosition = 'head-end'): string {
  const tag = `<script src="${scriptPath}"></script>`
  if (position === 'head-start') {
    const headOpen = findRealHeadOpen(html)
    if (headOpen === null) {
      throw new Error(`Refusing HTML without <head> for head-start script injection (${scriptPath})`)
    }
    if (html.slice(headOpen.end).startsWith(tag)) {
      return html
    }
    return `${html.slice(0, headOpen.end)}${tag}${html.slice(headOpen.end)}`
  }
  if (html.includes(tag)) {
    return html
  }
  const at = /<\/head>/i.exec(html) ?? /<\/body>/i.exec(html)
  return at === null ? `${html}${tag}` : `${html.slice(0, at.index)}${tag}${html.slice(at.index)}`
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

function headerPairs(raw: readonly string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  for (let index = 0; index + 1 < raw.length; index += 2) {
    pairs.push([raw[index] ?? '', raw[index + 1] ?? ''])
  }
  return pairs
}

export interface ProxyOptions {
  strictHtml?: boolean
}

export function proxyToTarget(
  target: URL,
  req: IncomingMessage,
  res: ServerResponse,
  transformHtml: (html: string) => string,
  options: ProxyOptions = {},
): void {
  const upstreamHeaders = options.strictHtml === true ? { ...req.headers, 'accept-encoding': 'identity' } : req.headers
  const upstream = request(
    { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: upstreamHeaders },
    (answer) => {
      const status = answer.statusCode ?? 502
      const html = /^text\/html\b/i.test(answer.headers['content-type'] ?? '')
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
          if (options.strictHtml === true) {
            reply(
              res,
              502,
              `Refusing HTML with undecodable content-encoding (${answer.headers['content-encoding'] ?? 'unknown'})`,
            )
            return
          }
          res.writeHead(status, answer.statusMessage, answer.rawHeaders)
          res.end(raw)
          return
        }
        let transformed: string
        try {
          transformed = transformHtml(page.toString('utf8'))
        } catch (error) {
          reply(res, 502, error instanceof Error ? error.message : String(error))
          return
        }
        const body = Buffer.from(transformed)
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
  res.on('close', () => {
    if (!res.writableFinished) {
      upstream.destroy()
    }
  })
  req.pipe(upstream)
}

export async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  let body = ''
  for await (const chunk of req) {
    body += String(chunk)
    if (body.length > limit) {
      throw new Error('request body too large')
    }
  }
  return body
}

export async function answered(res: ServerResponse, status: number, route: () => Promise<void>): Promise<void> {
  try {
    await route()
  } catch (error) {
    if (!res.headersSent && !res.destroyed && !res.writableEnded) {
      reply(res, status, error instanceof Error ? error.message : String(error))
    }
  }
}

export function reply(res: ServerResponse, status: number, body: string, type = 'text/plain'): void {
  if (res.headersSent || res.destroyed || res.writableEnded) {
    return
  }
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

export function parseStrictJson<S extends z.ZodType>(schema: S, body: string): z.infer<S> | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(body)
  } catch {
    return null
  }
  return parseUnknown(schema, decoded).unwrapOr(null)
}

export function loopbackHost(req: Pick<IncomingMessage, 'headers'>, port: number): string | null {
  const host = (req.headers.host ?? '').toLowerCase()
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` ? host : null
}

export function isSameOriginLoopback(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const { origin } = req.headers
  const host = loopbackHost(req, port)
  return (
    host !== null &&
    req.headers['sec-fetch-site'] !== 'cross-site' &&
    (origin === undefined || origin === `http://${host}`)
  )
}

export interface TokenControlServerOptions {
  token: string
  onRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

export interface StartedTokenControlServer {
  server: Server
  port: number
}

export async function startTokenControlServer(options: TokenControlServerOptions): Promise<StartedTokenControlServer> {
  const expectedAuth = Buffer.from(`Bearer ${options.token}`)
  let boundControlPort = 0
  const server = createServer((req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? '')
    if (req.headers.origin !== undefined || loopbackHost(req, boundControlPort) === null) {
      reply(res, 403, 'the control API is not for web pages')
      return
    }
    if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
      reply(res, 401, 'missing or wrong bearer token')
      return
    }
    void answered(res, 500, async () => options.onRequest(req, res))
  })
  boundControlPort = await listenLoopback(server)
  return { server, port: boundControlPort }
}

export async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((done, failed) => {
    server.once('error', failed)
    server.listen(0, '127.0.0.1', () => {
      done()
    })
  })
  return boundPort(server.address())
}

export async function closeServers(servers: readonly Server[]): Promise<void> {
  for (const server of servers) {
    server.closeAllConnections()
    await new Promise<void>((done) => {
      server.close(() => {
        done()
      })
    })
  }
}

export async function bundleBrowserShim(contents: string, sourcefile: string): Promise<string> {
  const result = await build({
    stdin: {
      contents,
      resolveDir: join(REPO_ROOT, 'tools', 'verify', 'emulators'),
      sourcefile,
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
