import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { runInNewContext } from 'node:vm'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { describe, it } from 'vitest'
import { z } from 'zod'
import {
  bundleBrowserShim,
  closeServers,
  injectScriptTag,
  isSameOriginLoopback,
  listenLoopback,
  loopbackHost,
  parseStrictJson,
  proxyToTarget,
  readBody,
  reply,
  startTokenControlServer,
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

describe('bridge-core injectScriptTag', () => {
  it('injects at head-end by default with body and end fallbacks, idempotently', () => {
    const html = '<html><head data-x="1"><title>App</title></head><body>Hi</body></html>'
    const injected = injectScriptTag(html, '/__bcc_verify/a.js')
    assert.equal(
      injected,
      '<html><head data-x="1"><title>App</title><script src="/__bcc_verify/a.js"></script></head><body>Hi</body></html>',
    )
    assert.equal(injectScriptTag(injected, '/__bcc_verify/a.js'), injected)
    assert.equal(
      injectScriptTag('<body>Hi</body>', '/__bcc_verify/a.js'),
      '<body>Hi<script src="/__bcc_verify/a.js"></script></body>',
    )
    assert.equal(injectScriptTag('plain', '/__bcc_verify/a.js'), 'plain<script src="/__bcc_verify/a.js"></script>')
  })

  it('injects at head-start immediately after <head> and never matches <header>', () => {
    const html = '<html><header>Top</header><head data-x="1"><title>App</title></head><body>Hi</body></html>'
    const injected = injectScriptTag(html, '/__bcc_verify/b.js', 'head-start')
    assert.equal(
      injected,
      '<html><header>Top</header><head data-x="1"><script src="/__bcc_verify/b.js"></script><title>App</title></head><body>Hi</body></html>',
    )
    assert.equal(injectScriptTag(injected, '/__bcc_verify/b.js', 'head-start'), injected)
  })

  it('throws on head-start injection when no <head> tag is present (including <header>-only or commented <head> HTML)', () => {
    assert.throws(
      () => injectScriptTag('<html><header>Top</header><body>Hi</body></html>', '/__bcc_verify/b.js', 'head-start'),
      /Refusing HTML without <head>/,
    )
    assert.throws(
      () => injectScriptTag('<!-- <head> --><body>Hi</body>', '/__bcc_verify/b.js', 'head-start'),
      /Refusing HTML without <head>/,
    )
  })

  it('ignores <head> and shim tags inside HTML comments when injecting at head-start', () => {
    const html =
      '<!-- <head><script src="/__bcc_verify/b.js"></script> --><html><head><title>App</title></head><body>Hi</body></html>'
    const injected = injectScriptTag(html, '/__bcc_verify/b.js', 'head-start')
    assert.equal(
      injected,
      '<!-- <head><script src="/__bcc_verify/b.js"></script> --><html><head><script src="/__bcc_verify/b.js"></script><title>App</title></head><body>Hi</body></html>',
    )
  })

  it('handles > inside quoted <head> attributes when injecting at head-start', () => {
    const html = '<html><head data-x="a>b" data-y=\'c>d\'><title>App</title></head><body>Hi</body></html>'
    const injected = injectScriptTag(html, '/__bcc_verify/b.js', 'head-start')
    assert.equal(
      injected,
      '<html><head data-x="a>b" data-y=\'c>d\'><script src="/__bcc_verify/b.js"></script><title>App</title></head><body>Hi</body></html>',
    )
  })
})

describe('bridge-core proxyToTarget', () => {
  it('forwards non-HTML responses byte-for-byte with original headers', async () => {
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-custom': 'yes' })
      res.end(Buffer.from([1, 2, 3, 4]))
    })
    const upstreamPort = await listenLoopback(upstream)
    const proxyServer = createServer((req, res) => {
      proxyToTarget(new URL(`http://127.0.0.1:${upstreamPort}`), req, res, (html) =>
        injectScriptTag(html, '/__bcc_verify/shim.js', 'head-start'),
      )
    })
    const proxyPort = await listenLoopback(proxyServer)
    try {
      const bin = await rawRequest(proxyPort, '/asset.bin')
      assert.equal(bin.status, 200)
      assert.equal(bin.headers['x-custom'], 'yes')
      assert.deepEqual(bin.body, Buffer.from([1, 2, 3, 4]))
    } finally {
      await closeServers([proxyServer, upstream])
    }
  })

  it('transforms plain, gzip, br, and deflate HTML while stripping transfer-encoding and content-encoding', async () => {
    const upstream = createServer((req, res) => {
      const doc = '<html><head></head><body>ok</body></html>'
      if (req.url === '/plain') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'transfer-encoding': 'chunked' })
        res.write('<html><head></head>')
        res.end('<body>ok</body></html>')
        return
      }
      if (req.url === '/gzip') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
        res.end(gzipSync(Buffer.from(doc)))
        return
      }
      if (req.url === '/br') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'br' })
        res.end(brotliCompressSync(Buffer.from(doc)))
        return
      }
      if (req.url === '/deflate') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'deflate' })
        res.end(deflateSync(Buffer.from(doc)))
        return
      }
      res.writeHead(404)
      res.end()
    })
    const upstreamPort = await listenLoopback(upstream)
    const proxyServer = createServer((req, res) => {
      proxyToTarget(new URL(`http://127.0.0.1:${upstreamPort}`), req, res, (html) =>
        injectScriptTag(html, '/__bcc_verify/shim.js', 'head-start'),
      )
    })
    const proxyPort = await listenLoopback(proxyServer)
    try {
      for (const path of ['/plain', '/gzip', '/br', '/deflate']) {
        const page = await rawRequest(proxyPort, path)
        assert.equal(page.status, 200)
        assert.equal(page.headers['content-encoding'], undefined)
        assert.equal(page.headers['transfer-encoding'], undefined)
        assert.equal(page.headers['content-length'], String(page.body.length))
        assert.ok(page.body.toString('utf8').includes('<head><script src="/__bcc_verify/shim.js"></script></head>'))
      }
    } finally {
      await closeServers([proxyServer, upstream])
    }
  })

  it('passes through HEAD, 304, and unknown-encoding HTML without transforming, and refuses missing-<head> HTML with 502', async () => {
    const upstream = createServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html', 'x-head': '1' })
        res.end()
        return
      }
      if (req.url === '/not-modified') {
        res.writeHead(304, { 'content-type': 'text/html' })
        res.end()
        return
      }
      if (req.url === '/weird') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'zstd' })
        res.end('raw-zstd-bytes')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<body>no-head</body>')
    })
    const upstreamPort = await listenLoopback(upstream)
    const proxyServer = createServer((req, res) => {
      proxyToTarget(new URL(`http://127.0.0.1:${upstreamPort}`), req, res, (html) =>
        injectScriptTag(html, '/__bcc_verify/shim.js', 'head-start'),
      )
    })
    const proxyPort = await listenLoopback(proxyServer)
    try {
      const head = await rawRequest(proxyPort, '/plain', { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(head.headers['x-head'], '1')
      assert.equal(head.body.length, 0)

      const notMod = await rawRequest(proxyPort, '/not-modified')
      assert.equal(notMod.status, 304)
      assert.equal(notMod.body.length, 0)

      const weird = await rawRequest(proxyPort, '/weird')
      assert.equal(weird.status, 200)
      assert.equal(weird.headers['content-encoding'], 'zstd')
      assert.equal(weird.body.toString('utf8'), 'raw-zstd-bytes')

      const refused = await rawRequest(proxyPort, '/no-head')
      assert.equal(refused.status, 502)
      assert.match(refused.body.toString('utf8'), /Refusing HTML without <head>/)
    } finally {
      await closeServers([proxyServer, upstream])
    }
  })

  it('returns 502 when upstream is unreachable', async () => {
    const upstream = createServer((_req, res) => {
      res.end('ok')
    })
    const upstreamPort = await listenLoopback(upstream)
    await closeServers([upstream])
    const proxyServer = createServer((req, res) => {
      proxyToTarget(new URL(`http://127.0.0.1:${upstreamPort}`), req, res, (html) => html)
    })
    const proxyPort = await listenLoopback(proxyServer)
    try {
      const down = await rawRequest(proxyPort, '/plain')
      assert.equal(down.status, 502)
      assert.match(down.body.toString('utf8'), /could not reach Sentinel/)
    } finally {
      await closeServers([proxyServer])
    }
  })

  it('destroys the downstream response on upstream reset after headers and propagates browser abort upstream', async () => {
    const state = { upstreamAborted: false }
    const upstream = createServer((req, res) => {
      if (req.url === '/reset') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.write('partial')
        setTimeout(() => {
          res.socket?.destroy()
        }, 15)
        return
      }
      if (req.url === '/hang') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: hi\n\n')
        req.on('close', () => {
          state.upstreamAborted = true
        })
      }
    })
    const upstreamPort = await listenLoopback(upstream)
    const proxyServer = createServer((req, res) => {
      proxyToTarget(new URL(`http://127.0.0.1:${upstreamPort}`), req, res, (html) => html)
    })
    const proxyPort = await listenLoopback(proxyServer)
    try {
      await assert.rejects(rawRequest(proxyPort, '/reset'))

      await new Promise<void>((done, failed) => {
        const client = request({ hostname: '127.0.0.1', port: proxyPort, path: '/hang' }, (res) => {
          res.once('data', () => {
            client.destroy()
            done()
          })
        })
        client.on('error', (err) => {
          if (!client.destroyed) {
            failed(err)
          }
        })
        client.end()
      })
      const deadline = Date.now() + 2_000
      while (!state.upstreamAborted && Date.now() < deadline) {
        await new Promise<void>((r) => {
          setTimeout(r, 15)
        })
      }
      assert.equal(state.upstreamAborted, true)
    } finally {
      await closeServers([proxyServer, upstream])
    }
  })
})

describe('bridge-core token control server and helpers', () => {
  it('enforces loopback host, no-Origin, and bearer token auth on startTokenControlServer', async () => {
    const { server: controlServer, port: controlPort } = await startTokenControlServer({
      token: 'secret-token',
      onRequest: async (req, res) => {
        if (req.url === '/boom') {
          throw new Error('handler exploded')
        }
        const body = await readBody(req, 32)
        reply(res, 200, `ok:${body}`)
      },
    })
    try {
      const withOrigin = await rawRequest(controlPort, '/ok', {
        headers: { origin: `http://127.0.0.1:${controlPort}`, authorization: 'Bearer secret-token' },
      })
      assert.equal(withOrigin.status, 403)

      const badHost = await rawRequest(controlPort, '/ok', {
        headers: { host: `evil.example:${controlPort}`, authorization: 'Bearer secret-token' },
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

  it('validates loopbackHost and isSameOriginLoopback including missing headers and DNS rebinding hosts', () => {
    const req = (headers: Record<string, string>) => ({ headers })
    assert.equal(loopbackHost(req({ host: '127.0.0.1:4000' }), 4000), '127.0.0.1:4000')
    assert.equal(loopbackHost(req({ host: 'LOCALHOST:4000' }), 4000), 'localhost:4000')
    assert.equal(loopbackHost(req({ host: '127.0.0.1:4001' }), 4000), null)
    assert.equal(loopbackHost(req({ host: 'rebind.example:4000' }), 4000), null)
    assert.equal(loopbackHost(req({}), 4000), null)

    assert.equal(isSameOriginLoopback(req({ host: '127.0.0.1:4000' }), 4000), true)
    assert.equal(isSameOriginLoopback(req({ host: '127.0.0.1:4000', origin: 'http://127.0.0.1:4000' }), 4000), true)
    assert.equal(isSameOriginLoopback(req({}), 4000), false)
    assert.equal(
      isSameOriginLoopback(req({ host: 'rebind.example:4000', origin: 'http://rebind.example:4000' }), 4000),
      false,
    )
    assert.equal(
      isSameOriginLoopback(
        req({ host: '127.0.0.1:4000', origin: 'http://127.0.0.1:4000', 'sec-fetch-site': 'cross-site' }),
        4000,
      ),
      false,
    )
    assert.equal(isSameOriginLoopback(req({ host: '127.0.0.1:4000', origin: 'http://evil.example' }), 4000), false)
  })

  it('parses strict JSON and executes a bundled browser shim entry point', async () => {
    const Schema = z.object({ a: z.number() }).strict()
    assert.deepEqual(parseStrictJson(Schema, '{"a":1}'), { a: 1 })
    assert.equal(parseStrictJson(Schema, '{"a":1,"extra":true}'), null)
    assert.equal(parseStrictJson(Schema, 'not-json'), null)

    const bundled = await bundleBrowserShim(
      "import { installWebHidShim } from './webhid-shim'\ninstallWebHidShim(globalThis)\n",
      'test-webhid-entry.ts',
    )
    interface FakeNavigator {
      hid?: { getDevices?: () => Promise<unknown[]> }
    }
    interface WebHidSandbox {
      navigator: FakeNavigator
      location: { origin: string }
      Event: typeof Event
      EventTarget: typeof EventTarget
      CustomEvent: typeof CustomEvent
      AbortController: typeof AbortController
      URLSearchParams: typeof URLSearchParams
      Uint8Array: typeof Uint8Array
      DataView: typeof DataView
      ArrayBuffer: typeof ArrayBuffer
      Map: typeof Map
      Set: typeof Set
      Promise: typeof Promise
      fetch: () => Promise<Response>
      EventSource: new () => { addEventListener: () => void }
      globalThis?: WebHidSandbox
      window?: WebHidSandbox
    }
    const nav: FakeNavigator = {}
    const sandbox: WebHidSandbox = {
      navigator: nav,
      location: { origin: 'http://127.0.0.1:4000' },
      Event,
      EventTarget,
      CustomEvent,
      AbortController,
      URLSearchParams,
      Uint8Array,
      DataView,
      ArrayBuffer,
      Map,
      Set,
      Promise,
      fetch: async () => new Response(''),
      EventSource: class {
        public addEventListener(): void {}
      },
    }
    sandbox.globalThis = sandbox
    sandbox.window = sandbox
    runInNewContext(bundled, sandbox)
    assert.ok(nav.hid !== undefined)
    assert.ok(nav.hid.getDevices !== undefined)
  })
})
