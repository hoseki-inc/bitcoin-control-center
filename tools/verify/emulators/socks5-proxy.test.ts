import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'vitest'
import { listenLoopback } from './bridge-core'
import { socks5HttpGet, startLoopbackSocks5Proxy } from './socks5-proxy'

describe('startLoopbackSocks5Proxy', () => {
  it('rewrites configured loopback port, forwards other loopback ports, and refuses non-loopback hosts', async () => {
    const rewrittenServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ target: 'rewritten' }))
    })
    const directServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ target: 'direct' }))
    })
    const rewrittenPort = await listenLoopback(rewrittenServer)
    const directPort = await listenLoopback(directServer)
    const proxy = await startLoopbackSocks5Proxy({ rewrites: new Map([[21335, rewrittenPort]]) })
    try {
      const viaRewrite = await socks5HttpGet(proxy.port, '127.0.0.1', 21335, '/probe')
      assert.equal(viaRewrite.status, 200)
      assert.equal(viaRewrite.body, JSON.stringify({ target: 'rewritten' }))

      const viaDirect = await socks5HttpGet(proxy.port, '127.0.0.1', directPort, '/health')
      assert.equal(viaDirect.status, 200)
      assert.equal(viaDirect.body, JSON.stringify({ target: 'direct' }))

      await assert.rejects(
        async () => socks5HttpGet(proxy.port, 'connect.trezor.io', 443, '/'),
        /SOCKS5 CONNECT rejected \(reply 2\)/,
      )
      assert.deepEqual(proxy.refusedHosts(), ['connect.trezor.io:443'])

      proxy.setRewrite(directPort, rewrittenPort)
      const afterDynamicRewrite = await socks5HttpGet(proxy.port, '127.0.0.1', directPort, '/probe')
      assert.equal(afterDynamicRewrite.body, JSON.stringify({ target: 'rewritten' }))
    } finally {
      await proxy.close()
      await new Promise<void>((resolve) => {
        rewrittenServer.close(() => {
          resolve()
        })
      })
      await new Promise<void>((resolve) => {
        directServer.close(() => {
          resolve()
        })
      })
    }
  })
})
