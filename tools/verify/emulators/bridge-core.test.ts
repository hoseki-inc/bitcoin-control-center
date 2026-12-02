import assert from 'node:assert/strict'
import { type Server, createServer, request } from 'node:http'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { describe, it } from 'vitest'
import { z } from 'zod'
import {
  bundleBrowserShim,
  closeServers,
  createTokenControlServer,
  injectScriptTag,
  isSameOriginLoopback,
  listenLoopback,
  loopbackHost,
  parseStrictJson,
  proxyToTarget,
  readBody,
  reply,
} from './bridge-core'

interface RawReply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

async function rawRequest(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawReply> {
  return new Promise((done, failed) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        res.on('end', () => {
          done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
        })
        res.on('error', failed)
      },
    )
    req.on('error', failed)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

describe('bridge-core', () => {
  it('injects script tags at head-end (default) and head-start idempotently', () => {
    const html = '<html><head data-x="1"><title>App</title></head><body>Hi</body></html>'
    const endInjected = injectScriptTag(html, '/__bcc_verify/a.js')
    assert.equal(
      endInjected,
      '<html><head data-x="1"><title>App</title><script src="/__bcc_verify/a.js"></script></head><body>Hi</body></html>',
    )
    assert.equal(injectScriptTag(endInjected, '/__bcc_verify/a.js'), endInjected)

    const startInjected = injectScriptTag(html, '/__bcc_verify/b.js', 'head-start')
    assert.equal(
      startInjected,
      '<html><head data-x="1"><script src="/__bcc_verify/b.js"></script><title>App</title></head><body>Hi</body></html>',
    )
    assert.equal(injectScriptTag(startInjected, '/__bcc_verify/b.js', 'head-start'), startInjected)

    assert.equal(
      injectScriptTag('<body>Hi</body>', '/__bcc_verify/a.js'),
      '<body>Hi<script src="/__bcc_verify/a.js"></script></body>',
    )
    assert.equal(injectScriptTag('plain', '/__bcc_verify/a.js'), 'plain<script src="/__bcc_verify/a.js"></script>')
  })

  it('proxies non-HTML byte-for-byte, transforms plain/gzip/br HTML, preserves unknown encoding, and returns 502 on upstream failure', async () => {
    const upstream: Server = createServer((req, res) => {
      if (req.url === '/asset.bin') {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-custom': 'yes' })
        res.end(Buffer.from([1, 2, 3, 4]))
        return
      }
      if (req.url === '/plain') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><head></head><body>ok</body></html>')
        return
      }
      if (req.url === '/gzip') {
        const compressed = gzipSync(Buffer.from('<html><head></head><body>gz</body></html>'))
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
        res.end(compressed)
        return
      }
      if (req.url === '/br') {
        const compressed = brotliCompressSync(Buffer.from('<html><head></head><body>br</body></html>'))
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'br' })
        res.end(compressed)
        return
      }
      if (req.url === '/weird') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'zstd' })
        res.end('raw-zstd-bytes')
        return
      }
      if (req.url === '/not-modified') {
        res.writeHead(304, { 'content-type': 'text/html' })
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
    const upstreamPort = await listenLoopback(upstream)
    const target = new URL(`http://127.0.0.1:${upstreamPort}`)
    const proxyServer = createServer((req, res) => {
      proxyToTarget(target, req, res, (html) => injectScriptTag(html, '/__bcc_verify/shim.js', 'head-start'))
    })
    const proxyPort = await listenLoopback(proxyServer)
    try {
      const bin = await rawRequest(proxyPort, '/asset.bin')
      assert.equal(bin.status, 200)
      assert.equal(bin.headers['x-custom'], 'yes')
      assert.deepEqual(bin.body, Buffer.from([1, 2, 3, 4]))

      for (const path of ['/plain', '/gzip', '/br']) {
        const page = await rawRequest(proxyPort, path)
        assert.equal(page.status, 200)
        assert.equal(page.headers['content-encoding'], undefined)
        const text = page.body.toString('utf8')
        assert.equal(page.headers['content-length'], String(page.body.length))
        assert.ok(text.includes('<head><script src="/__bcc_verify/shim.js"></script></head>'))
      }

      const weird = await rawRequest(proxyPort, '/weird')
      assert.equal(weird.status, 200)
      assert.equal(weird.headers['content-encoding'], 'zstd')
      assert.equal(weird.body.toString('utf8'), 'raw-zstd-bytes')

      const notMod = await rawRequest(proxyPort, '/not-modified')
      assert.equal(notMod.status, 304)
      assert.equal(notMod.body.length, 0)

      await closeServers([upstream])
      const down = await rawRequest(proxyPort, '/plain')
      assert.equal(down.status, 502)
      assert.match(down.body.toString('utf8'), /could not reach Sentinel/)
    } finally {
      await closeServers([proxyServer, upstream])
    }
  })

  it('enforces loopback host, no-Origin, and timing-safe bearer auth on the token control server', async () => {
    let controlPort = 0
    const controlServer = createTokenControlServer({
      token: 'secret-token',
      port: () => controlPort,
      onRequest: async (req, res) => {
        if (req.url === '/boom') {
          throw new Error('handler exploded')
        }
        const body = await readBody(req, 32)
        reply(res, 200, `ok:${body}`)
      },
    })
    controlPort = await listenLoopback(controlServer)
    try {
      const withOrigin = await rawRequest(controlPort, '/ok', {
        headers: { origin: `http://127.0.0.1:${controlPort}`, authorization: 'Bearer secret-token' },
      })
      assert.equal(withOrigin.status, 403)

      const badHost = await rawRequest(controlPort, '/ok', {
        headers: { host: 'evil.example:80', authorization: 'Bearer secret-token' },
      })
      assert.equal(badHost.status, 403)

      const noAuth = await rawRequest(controlPort, '/ok')
      assert.equal(noAuth.status, 401)

      const wrongAuth = await rawRequest(controlPort, '/ok', {
        headers: { authorization: 'Bearer wrong-token!' },
      })
      assert.equal(wrongAuth.status, 401)

      const ok = await rawRequest(controlPort, '/ok', {
        method: 'POST',
        headers: { host: `localhost:${controlPort}`, authorization: 'Bearer secret-token' },
        body: 'hi',
      })
      assert.equal(ok.status, 200)
      assert.equal(ok.body.toString('utf8'), 'ok:hi')

      const tooBig = await rawRequest(controlPort, '/ok', {
        method: 'POST',
        headers: { authorization: 'Bearer secret-token' },
        body: 'x'.repeat(64),
      })
      assert.equal(tooBig.status, 500)
      assert.match(tooBig.body.toString('utf8'), /request body too large/)

      const boom = await rawRequest(controlPort, '/boom', {
        headers: { authorization: 'Bearer secret-token' },
      })
      assert.equal(boom.status, 500)
      assert.equal(boom.body.toString('utf8'), 'handler exploded')
    } finally {
      await closeServers([controlServer])
    }
  })

  it('validates loopback host/origin helpers, strict JSON parsing, and in-memory browser shim bundling', async () => {
    const req = (headers: Record<string, string>) => ({ headers })
    assert.equal(loopbackHost(req({ host: '127.0.0.1:4000' }), 4000), '127.0.0.1:4000')
    assert.equal(loopbackHost(req({ host: 'LOCALHOST:4000' }), 4000), 'localhost:4000')
    assert.equal(loopbackHost(req({ host: '127.0.0.1:4001' }), 4000), null)

    assert.equal(isSameOriginLoopback(req({ host: '127.0.0.1:4000', origin: 'http://127.0.0.1:4000' }), 4000), true)
    assert.equal(
      isSameOriginLoopback(
        req({ host: '127.0.0.1:4000', origin: 'http://127.0.0.1:4000', 'sec-fetch-site': 'cross-site' }),
        4000,
      ),
      false,
    )
    assert.equal(isSameOriginLoopback(req({ host: '127.0.0.1:4000', origin: 'http://evil.example' }), 4000), false)

    const Schema = z.object({ a: z.number() }).strict()
    assert.deepEqual(parseStrictJson(Schema, '{"a":1}'), { a: 1 })
    assert.equal(parseStrictJson(Schema, '{"a":1,"extra":true}'), null)
    assert.equal(parseStrictJson(Schema, 'not-json'), null)

    const bundled = await bundleBrowserShim('export const answer = 42\nconsole.log(answer)\n', 'test-shim-entry.ts')
    assert.ok(bundled.includes('42'))
  })
})
