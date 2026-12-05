import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { type IncomingMessage, type Server, type ServerResponse, createServer, request } from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { parseUnknown } from '@hoseki/packages/result'
import { encodeHwAppBtcSignature } from '@hoseki/packages/ui/wallet-ui/ledger/ledger-utils'
import { Verifier } from 'bip322-js'
import { describe, it } from 'vitest'
import { z } from 'zod'
import { ChildEnv, runCommandResult, startGroup } from '../process'
import {
  BridgeRecordSchema,
  HELPER,
  REPO_ROOT,
  type RunPaths,
  type RunState,
  boundPort,
  bridgeRecordFile,
  isOurProcess,
  portOwnedBy,
  processGroup,
  processStartTime,
  readJsonFile,
  readProcessesFile,
  runPaths,
  stopProcess,
  stopRecordedGroups,
  wait,
  writeJson,
} from '../run'
import { bridgeModeNow, launchBridge } from './ledger'
import {
  ApduQueue,
  type Bridge,
  type BridgeControl,
  type BridgeSession,
  SHIM_FILE,
  bridgeControl,
  injectShim,
  speculosApdu,
  startBridge,
} from './ledger-bridge'
import type { ScreenElement, SpeculosApi } from './ledger-driver'
import { mutateBadSignature } from './ledger-fault'
import { SHIM_ROUTE } from './webhid-shim'

interface HeldSender {
  send: (apdu: Buffer) => Promise<Buffer>
  sent: string[]
  /** The most APDUs that were ever on the device at once. */
  inFlight: () => number
  answer: (hex: string) => void
}

/** An APDU sender whose answers the test releases one by one. */
function heldSender(): HeldSender {
  const sent: string[] = []
  const pending: Array<(data: Buffer) => void> = []
  let inFlight = 0
  let peak = 0
  return {
    sent,
    inFlight: () => peak,
    send: async (apdu) =>
      new Promise((done) => {
        sent.push(apdu.toString('hex'))
        inFlight += 1
        peak = Math.max(peak, inFlight)
        pending.push((data) => {
          inFlight -= 1
          done(data)
        })
      }),
    answer: (hex) => {
      pending.shift()?.(Buffer.from(hex, 'hex'))
    },
  }
}

const settle = async (): Promise<void> => {
  await wait(5)
}

const openOk = (queue: ApduQueue): BridgeSession => {
  const opened = queue.openSession()
  assert.equal(opened.ok, true, opened.ok ? '' : opened.error)
  return opened.session
}

describe('ApduQueue', { timeout: 15_000 }, () => {
  it('forwards one APDU at a time, in order', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const { sessionId } = openOk(queue)
    const answers = ['01', '02', '03'].map(async (apdu) =>
      queue.submit({ sessionId, channel: 1, apdu: Buffer.from(apdu, 'hex') }),
    )
    await settle()
    assert.deepEqual(device.sent, ['01'])
    assert.equal(queue.queued(), 2)
    for (const hex of ['9001', '9002', '9003']) {
      device.answer(hex)
      await settle()
    }
    const results = await Promise.all(answers)
    assert.deepEqual(
      results.map((result) => (result.status === 200 ? result.data.toString('hex') : result.error)),
      ['9001', '9002', '9003'],
    )
    assert.deepEqual(device.sent, ['01', '02', '03'])
    assert.equal(device.inFlight(), 1)
  })

  it('after SW 0xE000 lets only the same generation, session and channel go next', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const { sessionId } = openOk(queue)
    const first = queue.submit({ sessionId, channel: 7, apdu: Buffer.from('a1', 'hex') })
    await settle()
    const other = queue.submit({ sessionId, channel: 8, apdu: Buffer.from('b1', 'hex') })
    const continuation = queue.submit({ sessionId, channel: 7, apdu: Buffer.from('f80100000100', 'hex') })
    device.answer('e000')
    await settle()
    assert.deepEqual(device.sent, ['a1', 'f80100000100'])
    device.answer('9000')
    await settle()
    assert.deepEqual(device.sent, ['a1', 'f80100000100', 'b1'])
    device.answer('9000')
    const done = await Promise.all([first, continuation, other])
    assert.deepEqual(
      done.map((result) => result.status),
      [200, 200, 200],
    )
  })

  it('gives the device to the newest session and refuses the older one with 409 after a terminal reply, and detaches cleanly', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const old = openOk(queue)
    const finished = queue.submit({ sessionId: old.sessionId, channel: 1, apdu: Buffer.from('a1', 'hex') })
    await settle()
    device.answer('9000')
    assert.equal((await finished).status, 200)
    const fresh = openOk(queue)
    const late = await queue.submit({ sessionId: old.sessionId, channel: 1, apdu: Buffer.from('a2', 'hex') })
    assert.deepEqual(late, { status: 409, error: 'another page now owns the Ledger' })
    const mine = queue.submit({ sessionId: fresh.sessionId, channel: 2, apdu: Buffer.from('c1', 'hex') })
    await settle()
    device.answer('9000')
    assert.equal((await mine).status, 200)
    assert.deepEqual(device.sent, ['a1', 'c1'])

    const waiting = queue.submit({ sessionId: fresh.sessionId, channel: 2, apdu: Buffer.from('c2', 'hex') })
    const blocker = queue.submit({ sessionId: fresh.sessionId, channel: 2, apdu: Buffer.from('c3', 'hex') })
    await settle()
    queue.disconnect()
    assert.deepEqual(await waiting, { status: 409, error: 'the Ledger was disconnected' })
    assert.deepEqual(await blocker, { status: 409, error: 'the Ledger was disconnected' })
    device.answer('9000')
    await settle()
    assert.equal(queue.quarantineStatus(), null)
    const detachedGen = queue.generation
    assert.equal(queue.disconnect(), false)
    assert.equal(queue.generation, detachedGen)
    assert.deepEqual(queue.setFault('ok'), { ok: true })
    assert.equal(openOk(queue).generation, fresh.generation + 2)
  })

  it('answers a page taken over mid-APDU at once, and quarantines if that superseded APDU returns late 0xE000', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const old = openOk(queue)
    const inFlight = queue.submit({ sessionId: old.sessionId, channel: 1, apdu: Buffer.from('a1', 'hex') })
    await settle()
    const fresh = openOk(queue)
    // Answered before Speculos is: the old page no longer owns the device.
    assert.deepEqual(await inFlight, { status: 409, error: 'another page now owns the Ledger' })
    const mine = queue.submit({ sessionId: fresh.sessionId, channel: 2, apdu: Buffer.from('b1', 'hex') })
    await settle()
    device.answer('e000')
    await settle()
    assert.equal((await mine).status, 409)
    assert.equal(queue.quarantineStatus()?.reason, 'continuation-lost')
    assert.deepEqual(device.sent, ['a1'])
  })

  it('quarantines on a late 0xE000 from an APDU whose page left, answering other channels 409 immediately', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const { sessionId } = openOk(queue)
    const left = new AbortController()
    const gone = queue.submit({ sessionId, channel: 7, apdu: Buffer.from('a1', 'hex') }, left.signal)
    await settle()
    left.abort()
    assert.deepEqual(await gone, { status: 499, error: 'the page went away' })
    const other = queue.submit({ sessionId, channel: 8, apdu: Buffer.from('b1', 'hex') })
    device.answer('e000')
    await settle()
    assert.equal((await other).status, 409)
    assert.equal(queue.quarantineStatus()?.reason, 'continuation-lost')
    assert.deepEqual(device.sent, ['a1'])
  })

  it('quarantines when a new page opens the Ledger while a continuation is owed', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const old = openOk(queue)
    const first = queue.submit({ sessionId: old.sessionId, channel: 1, apdu: Buffer.from('a1', 'hex') })
    await settle()
    device.answer('e000')
    assert.equal((await first).status, 200)
    assert.notEqual(queue.awaitingContinuation(), null)
    const takeover = queue.openSession()
    assert.equal(takeover.ok, false)
    assert.match(takeover.error, /the Ledger is quarantined: continuation-lost/)
    assert.equal(queue.quarantineStatus()?.reason, 'continuation-lost')
    assert.equal(queue.setFault('ok').ok, false)
    assert.deepEqual(device.sent, ['a1'])
  })

  it('quarantines on a malformed continuation under the lock, and forwards unsolicited F8 01 with no lock', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const { sessionId } = openOk(queue)
    const unsolicited = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('f801000000', 'hex') })
    await settle()
    assert.deepEqual(device.sent, ['f801000000'])
    device.answer('6e00')
    assert.equal((await unsolicited).status, 200)

    const root = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('e110000000', 'hex') })
    await settle()
    device.answer('e000')
    assert.equal((await root).status, 200)
    const waiter = queue.submit({ sessionId, channel: 2, apdu: Buffer.from('b001000000', 'hex') })
    const malformed = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('f801000002aa', 'hex') })
    assert.equal((await malformed).status, 409)
    assert.equal((await waiter).status, 409)
    assert.equal(queue.quarantineStatus()?.reason, 'continuation-lost')
    assert.deepEqual(device.sent, ['f801000000', 'e110000000'])
  })

  it('quarantines when disconnected while a continuation is owed', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const { sessionId } = openOk(queue)
    const root = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('e110000000', 'hex') })
    await settle()
    device.answer('e000')
    assert.equal((await root).status, 200)
    queue.disconnect()
    assert.equal(queue.quarantineStatus()?.reason, 'continuation-lost')
    assert.equal(queue.setFault('ok').ok, false)
  })

  it('short-circuits locked and wrong-app with 5515 and 6d00, enforces in-flight and detached fault rules', async () => {
    const device = heldSender()
    let dispatches = 0
    const queue = new ApduQueue(device.send, () => {
      dispatches += 1
    })
    const { sessionId } = openOk(queue)
    assert.deepEqual(queue.setFault('locked'), { ok: true })
    const locked = await queue.submit({ sessionId, channel: 1, apdu: Buffer.from('b001000000', 'hex') })
    assert.deepEqual(locked, { status: 200, data: Buffer.from('5515', 'hex') })
    assert.deepEqual(device.sent, [])
    assert.equal(dispatches, 0)

    assert.deepEqual(queue.setFault('wrong-app'), { ok: true })
    const fresh = openOk(queue)
    const wrongApp = await queue.submit({
      sessionId: fresh.sessionId,
      channel: 1,
      apdu: Buffer.from('b001000000', 'hex'),
    })
    assert.deepEqual(wrongApp, { status: 200, data: Buffer.from('6d00', 'hex') })
    assert.deepEqual(device.sent, [])
    assert.equal(dispatches, 0)

    assert.deepEqual(queue.setFault('ok'), { ok: true })
    const live = queue.submit({ sessionId: fresh.sessionId, channel: 1, apdu: Buffer.from('b001000000', 'hex') })
    await settle()
    assert.equal(queue.setFault('locked').ok, false)
    assert.deepEqual(queue.setFault('ok'), { ok: true })
    device.answer('9000')
    assert.deepEqual(await live, { status: 200, data: Buffer.from('9000', 'hex') })

    const root = queue.submit({ sessionId: fresh.sessionId, channel: 1, apdu: Buffer.from('e110000000', 'hex') })
    await settle()
    device.answer('e000')
    assert.equal((await root).status, 200)
    assert.equal(queue.setFault('locked').ok, false)
    assert.deepEqual(queue.setFault('ok'), { ok: true })
    const cont = queue.submit({ sessionId: fresh.sessionId, channel: 1, apdu: Buffer.from('f801000000', 'hex') })
    await settle()
    device.answer('9000')
    assert.equal((await cont).status, 200)

    queue.disconnect()
    const detachedFault = queue.setFault('locked')
    assert.equal(detachedFault.ok, false)
    assert.match(detachedFault.error, /fault --device ledger --mode ok/)
  })

  it('mutates only terminal 9000 of SIGN_MESSAGE under bad-sig, verifies captured Flex signature false without throwing, and fails closed on mismatch without quarantining', async () => {
    // A signature captured from Speculos Flex (app-bitcoin 2.5.1) at m/84'/0'/0'/0/0.
    const address = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
    const message =
      'I, the owner, affirm sole control of this account. No other third-party claims/access permitted. Ownership revocable solely by me. ID=9nQurUa5DFGSQVgVEYE9Y'
    const rawHex =
      '1fcc9635e0f506853499422d329a01cb8e58dc4d4e7dd774ceb2f039f8f41ed4bc4db655cd56046f65a1a4d0f458d3c20d7a409725ba421756981e7d5ee9f9a8b49000'
    const rawBuf = Buffer.from(rawHex, 'hex')
    const encodeRaw = (buf: Buffer): string =>
      encodeHwAppBtcSignature({
        v: (buf[0] ?? 0) - 31,
        r: buf.subarray(1, 33).toString('hex'),
        s: buf.subarray(33, 65).toString('hex'),
      })
    assert.equal(Verifier.verifySignature(address, message, encodeRaw(rawBuf), false), true)

    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const { sessionId } = openOk(queue)
    assert.deepEqual(queue.setFault('bad-sig'), { ok: true })

    const root = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('e11000000100', 'hex') })
    await settle()
    device.answer('e000')
    assert.equal((await root).status, 200)
    const cont = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('f80100000100', 'hex') })
    await settle()
    device.answer(rawHex)
    const signed = await cont
    assert.equal(signed.status, 200)
    assert.equal(signed.data.length, 67)
    assert.deepEqual(signed.data.subarray(0, 64), rawBuf.subarray(0, 64))
    assert.equal(signed.data[64], (rawBuf[64] ?? 0) ^ 0x01)
    assert.deepEqual(signed.data.subarray(65, 67), Buffer.from('9000', 'hex'))
    assert.equal(Verifier.verifySignature(address, message, encodeRaw(signed.data), false), false)

    for (const apduHex of ['e100000000', 'e104000000', 'b001000000']) {
      const req = queue.submit({ sessionId, channel: 1, apdu: Buffer.from(apduHex, 'hex') })
      await settle()
      device.answer(rawHex)
      const ans = await req
      assert.equal(ans.status, 200)
      assert.equal(ans.data.toString('hex'), rawHex, apduHex)
    }

    const psbtRoot = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('e10400000100', 'hex') })
    await settle()
    device.answer('e000')
    assert.equal((await psbtRoot).status, 200)
    const psbtCont = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('f80100000100', 'hex') })
    await settle()
    device.answer(rawHex)
    const psbtDone = await psbtCont
    assert.equal(psbtDone.status, 200)
    assert.equal(psbtDone.data.toString('hex'), rawHex)

    const rejected = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('e110000000', 'hex') })
    await settle()
    device.answer('6985')
    assert.deepEqual(await rejected, { status: 200, data: Buffer.from('6985', 'hex') })

    const badLayout = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('e110000000', 'hex') })
    await settle()
    device.answer('9000')
    const mismatch = await badLayout
    assert.equal(mismatch.status, 502)
    assert.match(mismatch.error, /bad-sig expected 67-byte/)
    assert.equal(queue.quarantineStatus(), null)

    const sOne = Buffer.concat([
      Buffer.from([32]),
      Buffer.alloc(32, 0x11),
      Buffer.alloc(31, 0x00),
      Buffer.from([0x01]),
      Buffer.from([0x90, 0x00]),
    ])
    const guarded = mutateBadSignature(sOne).expect('s=1 mutates safely')
    assert.equal(guarded[64], 0x03)
    assert.equal(mutateBadSignature(Buffer.concat([Buffer.from([33]), sOne.subarray(1)])).isErr(), true)
  })

  it('quarantines on empty or 1-byte upstream replies and never forwards a second command', async () => {
    for (const shortHex of ['', 'aa']) {
      let calls = 0
      const speculos = await serve((req, res) => {
        calls += 1
        req.resume()
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: shortHex }))
        })
      })
      try {
        const queue = new ApduQueue(speculosApdu(speculos.url))
        const { sessionId } = openOk(queue)
        const first = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('b001000000', 'hex') })
        const second = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('b001000000', 'hex') })
        assert.equal((await first).status, 502, `shortHex=${shortHex}`)
        assert.equal((await second).status, 409, `shortHex=${shortHex}`)
        assert.equal(queue.quarantineStatus()?.reason, 'upstream-uncertain')
        assert.equal(calls, 1)
      } finally {
        await close(speculos.server)
      }
    }
  })

  it('does not quarantine a disconnect while a continuation is on the device (lock clears at dispatch)', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const opened = queue.openSession()
    assert.equal(opened.ok, true)
    const { sessionId } = opened.session
    const root = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('e11000000100', 'hex') })
    await settle()
    device.answer('e000')
    assert.equal((await root).status, 200)
    const promptApdu = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('f80100000100', 'hex') })
    await settle()
    queue.disconnect()
    assert.deepEqual(await promptApdu, { status: 409, error: 'the Ledger was disconnected' })
    assert.equal(queue.quarantineStatus(), null)
    device.answer('6985')
    await settle()
    assert.equal(queue.quarantineStatus(), null)
    assert.deepEqual(queue.setFault('ok'), { ok: true })
    const replugged = queue.openSession()
    assert.equal(replugged.ok, true)
    const after = queue.submit({
      sessionId: replugged.session.sessionId,
      channel: 1,
      apdu: Buffer.from('b001000000', 'hex'),
    })
    await settle()
    device.answer('9000')
    assert.equal((await after).status, 200)
  })

  it('refuses a stale page at once even while the device is busy', async () => {
    const device = heldSender()
    const queue = new ApduQueue(device.send)
    const old = openOk(queue)
    const fresh = openOk(queue)
    const busy = queue.submit({ sessionId: fresh.sessionId, channel: 1, apdu: Buffer.from('a1', 'hex') })
    await settle()
    // Not queued behind the prompt on the device: refused straight away.
    assert.deepEqual(await queue.submit({ sessionId: old.sessionId, channel: 1, apdu: Buffer.from('c1', 'hex') }), {
      status: 409,
      error: 'another page now owns the Ledger',
    })
    device.answer('9000')
    assert.equal((await busy).status, 200)
  })

  it('answers 499 at once for an APDU whose page left, and 502 + quarantine when Speculos fails', async () => {
    const device = heldSender()
    let failNext = false
    const queue = new ApduQueue(async (apdu) => {
      if (failNext) {
        throw new Error('Speculos gone')
      }
      return device.send(apdu)
    })
    const { sessionId } = openOk(queue)
    const onDevice = new AbortController()
    const queued = new AbortController()
    const busy = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('01', 'hex') }, onDevice.signal)
    const behind = queue.submit({ sessionId, channel: 1, apdu: Buffer.from('02', 'hex') }, queued.signal)
    await settle()
    queued.abort()
    assert.deepEqual(await behind, { status: 499, error: 'the page went away' })
    onDevice.abort()
    assert.deepEqual(await busy, { status: 499, error: 'the page went away' })
    assert.equal(queue.current()?.aborted, true)
    device.answer('6985')
    await settle()
    failNext = true
    assert.deepEqual(await queue.submit({ sessionId, channel: 1, apdu: Buffer.from('03', 'hex') }), {
      status: 502,
      error: 'Speculos gone',
    })
    assert.equal(queue.quarantineStatus()?.reason, 'upstream-uncertain')
    assert.equal((await queue.submit({ sessionId, channel: 1, apdu: Buffer.from('04', 'hex') })).status, 409)
  })
})

async function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done)
  })
  return { server, url: `http://127.0.0.1:${boundPort(server.address())}` }
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise((done) => {
    server.close(done)
  })
}

const PAGE = '<!doctype html><html><head><title>Control Center</title></head><body><div id="root"></div></body></html>'
const BINARY = randomBytes(70_000)

/** A Sentinel double: an HTML page (plain, gzipped, or without a head), binary assets, and an echo of each request. */
function fakeSentinel(req: IncomingMessage, res: ServerResponse): void {
  const path = req.url ?? '/'
  if (path === '/' || path === '/accounts') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(PAGE),
      etag: '"p1"',
    })
    res.end(PAGE)
  } else if (path === '/gzip') {
    const body = gzipSync(PAGE)
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': body.length })
    res.end(body)
  } else if (path === '/no-head') {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<p>bare</p></body>')
  } else if (path === '/asset.bin') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BINARY.length })
    res.end(BINARY)
  } else if (path === '/reset.bin' || path === '/reset.html') {
    // Headers, part of the body, then the connection dies, as when Sentinel crashes mid-answer.
    res.writeHead(200, {
      'content-type': path.endsWith('.html') ? 'text/html' : 'application/octet-stream',
      'content-length': 1000,
    })
    res.write('partial')
    setTimeout(() => {
      res.socket?.destroy()
    }, 20)
  } else if (path === '/gz.js') {
    const body = gzipSync('console.log(1)')
    res.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'gzip', 'content-length': body.length })
    res.end(body)
  } else {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'bcc=abc; HttpOnly; Path=/' })
      res.end(
        JSON.stringify({
          method: req.method,
          url: path,
          host: req.headers.host,
          origin: req.headers.origin ?? null,
          tab: req.headers['x-bcc-tab'] ?? null,
          cookie: req.headers.cookie ?? null,
          body: Buffer.concat(chunks).toString('hex'),
        }),
      )
    })
  }
}

/** Raw HTTP to the bridge, so headers come back exactly as sent and nothing is decoded on the way. */
async function raw(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {},
): Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }> {
  return new Promise((done, failed) => {
    const sent = request(url, { method: init.method ?? 'GET', headers: init.headers ?? {} }, (answer) => {
      const chunks: Buffer[] = []
      answer.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      answer.on('end', () => {
        done({ status: answer.statusCode ?? 0, headers: answer.headers, body: Buffer.concat(chunks) })
      })
    })
    sent.on('error', failed)
    sent.end(init.body)
  })
}

const IDLE: ScreenElement[] = [{ text: 'Bitcoin', x: 0, y: 0, w: 10, h: 10 }]

/** Just enough Speculos for a bridge whose prompts nobody drives: a screen and a screenshot. */
const quietApi: SpeculosApi = {
  screen: async () => IDLE,
  screenshot: async () => Buffer.from('png'),
  button: async () => {},
  finger: async () => {},
}

async function withBridge(
  fn: (
    bridge: Bridge,
    ctx: { drive: string; control: string; token: string; speculos: string; releaseApdu: () => Promise<void> },
  ) => Promise<void>,
  options: { apduDelayMs?: number } = {},
): Promise<void> {
  const sentinel = await serve(fakeSentinel)
  // Speculos's /apdu: headers at once, then the body after a delay or when the test releases it, as a prompt does.
  const releases: Array<() => void> = []
  const speculos = await serve((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"data": "')
      const finish = (): void => {
        res.end('9000"}')
      }
      if (options.apduDelayMs === undefined) {
        releases.push(finish)
      } else {
        setTimeout(finish, options.apduDelayMs)
      }
    })
  })
  const token = randomBytes(32).toString('hex')
  const bridge = await startBridge({
    target: sentinel.url,
    speculosUrl: speculos.url,
    model: 'flex',
    mode: 'manual',
    token,
    shim: '/* bcc-verify.webhid-shim */',
    api: quietApi,
    pollMs: 20,
    log: () => {},
  })
  try {
    await fn(bridge, {
      drive: `http://127.0.0.1:${bridge.drivePort}`,
      control: `http://127.0.0.1:${bridge.controlPort}`,
      token,
      speculos: speculos.url,
      // Once Speculos has the APDU, lets it finish its answer.
      releaseApdu: async () => {
        for (let i = 0; i < 200 && releases.length === 0; i += 1) {
          await wait(10)
        }
        releases.shift()?.()
      },
    })
  } finally {
    await bridge.close()
    await close(sentinel.server)
    await close(speculos.server)
  }
}

describe('drive proxy', { timeout: 20_000 }, () => {
  it('injects the shim before </head>, else </body>, else at the end', () => {
    const tag = `<script src="${SHIM_FILE}"></script>`
    assert.equal(injectShim('<head></head><body></body>'), `<head>${tag}</head><body></body>`)
    assert.equal(injectShim('<BODY>x</BODY>'), `<BODY>x${tag}</BODY>`)
    assert.equal(injectShim('x'), `x${tag}`)
  })

  it('passes non-HTML through byte for byte, compressed or not, with its own headers', async () => {
    await withBridge(async (_bridge, { drive }) => {
      const asset = await raw(`${drive}/asset.bin`)
      assert.equal(asset.status, 200)
      assert.ok(asset.body.equals(BINARY))
      assert.equal(asset.headers['content-length'], String(BINARY.length))
      const script = await raw(`${drive}/gz.js`, { headers: { 'accept-encoding': 'gzip' } })
      assert.equal(script.headers['content-encoding'], 'gzip')
      assert.ok(script.body.equals(gzipSync('console.log(1)')))
      // A POST body and the headers the PIN check reads reach Sentinel unchanged, and its cookie comes back.
      const body = randomBytes(300)
      const echo = await raw(`${drive}/api/trpc/x?batch=1`, {
        method: 'POST',
        headers: {
          origin: drive,
          'x-bcc-tab': 'tab-123',
          cookie: 'bcc=abc',
          'content-type': 'application/octet-stream',
        },
        body,
      })
      assert.deepEqual(JSON.parse(echo.body.toString('utf8')), {
        method: 'POST',
        url: '/api/trpc/x?batch=1',
        host: drive.slice('http://'.length),
        origin: drive,
        tab: 'tab-123',
        cookie: 'bcc=abc',
        body: body.toString('hex'),
      })
      assert.deepEqual(echo.headers['set-cookie'], ['bcc=abc; HttpOnly; Path=/'])
    })
  })

  it('adds the shim to every HTML page, on each reload and after gzip, with a matching Content-Length', async () => {
    await withBridge(async (_bridge, { drive }) => {
      const tag = `<script src="${SHIM_FILE}"></script>`
      for (const path of ['/', '/', '/accounts', '/gzip']) {
        const page = await raw(`${drive}${path}`, { headers: { 'accept-encoding': 'gzip, br' } })
        assert.equal(page.status, 200)
        assert.equal(page.body.toString('utf8'), PAGE.replace('</head>', `${tag}</head>`), path)
        assert.equal(page.headers['content-length'], String(page.body.length), path)
        assert.equal(page.headers['content-encoding'], undefined, path)
      }
      const bare = await raw(`${drive}/no-head`)
      assert.equal(bare.body.toString('utf8'), `<p>bare</p>${tag}</body>`)
      const shim = await raw(`${drive}${SHIM_FILE}`)
      assert.match(shim.headers['content-type'] ?? '', /^text\/javascript/)
      assert.match(shim.body.toString('utf8'), /bcc-verify\.webhid-shim/)
    })
  })

  it('serves the Ledger routes only to its own origin', async () => {
    await withBridge(async (_bridge, { drive }) => {
      const mine = await raw(`${drive}${SHIM_ROUTE}/session`, { headers: { origin: drive } })
      assert.equal(mine.status, 200)
      assert.match(mine.body.toString('utf8'), /attached=1&model=flex&productId=28689/)
      const other = await raw(`${drive}${SHIM_ROUTE}/session`, {
        method: 'POST',
        headers: { origin: 'http://evil.test' },
      })
      assert.equal(other.status, 403)
      const crossSite = await raw(`${drive}${SHIM_ROUTE}/session`, { headers: { 'sec-fetch-site': 'cross-site' } })
      assert.equal(crossSite.status, 403)
    })
  })

  it('refuses a page whose name only resolves to loopback (DNS rebinding), on every Ledger route', async () => {
    await withBridge(async (bridge, { drive }) => {
      const port = bridge.drivePort
      // The browser sends the page's own name as Host and Origin, and calls the request same-origin.
      const forged = {
        host: `rebind.test:${port}`,
        origin: `http://rebind.test:${port}`,
        'sec-fetch-site': 'same-origin',
      }
      for (const [method, path] of [
        ['GET', 'session'],
        ['POST', 'session'],
        ['GET', 'events'],
        ['POST', 'apdu'],
      ] as const) {
        const answer = await raw(`${drive}${SHIM_ROUTE}/${path}`, { method, headers: forged })
        assert.equal(answer.status, 403, `${method} ${path}`)
      }
      assert.equal((await raw(`${drive}${SHIM_FILE}`, { headers: forged })).status, 403)
      assert.equal((await raw(`${drive}${SHIM_FILE}`)).status, 200)
      // Another port on loopback is another origin too.
      const otherPort = await raw(`${drive}${SHIM_ROUTE}/session`, { headers: { host: `127.0.0.1:${port + 1}` } })
      assert.equal(otherPort.status, 403)
      for (const name of ['127.0.0.1', 'localhost']) {
        const authority = `${name}:${port}`
        const ok = await raw(`${drive}${SHIM_ROUTE}/session`, {
          method: 'POST',
          headers: { host: authority, origin: `http://${authority}`, 'sec-fetch-site': 'same-origin' },
        })
        assert.equal(ok.status, 200, name)
      }
    })
  })

  it('makes the control port refuse a forged Host even with the token', async () => {
    await withBridge(async (bridge, { control, token }) => {
      const forged = await raw(`${control}/status`, {
        headers: { authorization: `Bearer ${token}`, host: `rebind.test:${bridge.controlPort}` },
      })
      assert.equal(forged.status, 403)
      const ok = await raw(`${control}/status`, { headers: { authorization: `Bearer ${token}` } })
      assert.equal(ok.status, 200)
    })
  })

  it('adds the shim to a page only once, even when the page already carries it', () => {
    const once = injectShim(PAGE)
    assert.equal(injectShim(once), once)
  })

  it('ends the browser answer when Sentinel resets after its headers, and keeps serving', async () => {
    await withBridge(async (_bridge, { drive }) => {
      for (const path of ['/reset.bin', '/reset.html']) {
        // The browser sees the answer cut short, as from Sentinel itself, instead of a hang.
        await assert.rejects(
          fetch(`${drive}${path}`, { signal: AbortSignal.timeout(3_000) }).then(async (answer) => answer.text()),
          /terminated|fetch failed/,
          path,
        )
      }
      // The daemon is still up: the next request is proxied as usual.
      assert.equal((await raw(`${drive}/asset.bin`)).status, 200)
    })
  })
})

describe('control port', { timeout: 20_000 }, () => {
  it('answers only the bearer token, never a page, and is not on the drive port', async () => {
    await withBridge(async (bridge, { drive, control, token }) => {
      assert.equal((await raw(`${control}/status`)).status, 401)
      assert.equal((await raw(`${control}/status`, { headers: { authorization: 'Bearer wrong' } })).status, 401)
      // A page that learned the token still can't use it: a browser always sends Origin, and no CORS header comes back.
      const fromPage = await raw(`${control}/status`, { headers: { authorization: `Bearer ${token}`, origin: drive } })
      assert.equal(fromPage.status, 403)
      assert.equal(fromPage.headers['access-control-allow-origin'], undefined)
      const preflight = await raw(`${control}/press`, {
        method: 'OPTIONS',
        headers: { origin: drive, 'access-control-request-method': 'POST' },
      })
      assert.equal(preflight.status, 403)
      assert.equal(preflight.headers['access-control-allow-origin'], undefined)
      // The drive port proxies these paths to Sentinel instead of driving anything.
      const viaDrive = await raw(`${drive}/press`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
      assert.match(viaDrive.body.toString('utf8'), /"url":"\/press"/)

      const ctrl = bridgeControl({
        pid: 1,
        drivePort: bridge.drivePort,
        controlPort: bridge.controlPort,
        token,
      })
      const status = await ctrl.status()
      assert.deepEqual(status, {
        model: 'flex',
        mode: 'manual',
        generation: 1,
        fault: 'ok',
        attached: true,
        awaitingContinuation: null,
        quarantine: null,
        queued: 0,
        inFlight: null,
      })
      assert.equal(
        (await raw(`${control}/press`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{bad' }))
          .status,
        400,
      )
      const statusNow = async (): Promise<string> =>
        (await raw(`${control}/status`, { headers: { authorization: `Bearer ${token}` } })).body.toString('utf8')
      const beforeStatus = await statusNow()
      for (const body of ['{bad', '{}', '{"mode":"bogus"}', '{"mode":"locked","extra":1}']) {
        const badFault = await raw(`${control}/fault`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body,
        })
        assert.equal(badFault.status, 400, body)
        assert.equal(await statusNow(), beforeStatus)
      }
      for (const body of ['{bad', '{"extra":1}']) {
        const badDisconnect = await raw(`${control}/disconnect`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body,
        })
        assert.equal(badDisconnect.status, 400, body)
        assert.equal(await statusNow(), beforeStatus)
      }
      const mismatch = await raw(`${drive}${SHIM_ROUTE}/session`, {
        method: 'POST',
        headers: { origin: drive },
        body: 'generation=99',
      })
      assert.equal(mismatch.status, 409)
      assert.equal(bridge.queue.owner, null)

      bridge.queue.quarantine('abandoned-screen', 'test')
      const pressQuarantined = await raw(`${control}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: '{}',
      })
      assert.equal(pressQuarantined.status, 409)
      assert.match(pressQuarantined.body.toString('utf8'), /the Ledger is quarantined: abandoned-screen/)
    })
  })

  it('refuses queued manual press and reject with 409 after quarantine with zero device calls, and aborts manual approve on disconnect', async () => {
    const sentinel = await serve(fakeSentinel)
    let releaseShot = (): void => {}
    let shotEntered = false
    let screenCallsAfterQuarantine = 0
    let actionCallsAfterQuarantine = 0
    let quarantined = false
    const heldApi: SpeculosApi = {
      screen: async () => {
        if (quarantined) {
          screenCallsAfterQuarantine += 1
        }
        return [box('Bitcoin', 0, 0, 10, 10)]
      },
      screenshot: async () =>
        new Promise<Buffer>((done) => {
          shotEntered = true
          releaseShot = () => {
            done(Buffer.from('png'))
          }
        }),
      button: async () => {
        if (quarantined) {
          actionCallsAfterQuarantine += 1
        }
      },
      finger: async () => {
        if (quarantined) {
          actionCallsAfterQuarantine += 1
        }
      },
    }
    const token = randomBytes(32).toString('hex')
    let driveQueued = 0
    const bridge = await startBridge({
      target: sentinel.url,
      speculosUrl: 'http://127.0.0.1:1',
      model: 'flex',
      mode: 'auto',
      token,
      shim: '',
      api: heldApi,
      onDriveQueued: () => {
        driveQueued += 1
      },
      log: () => {},
    })
    try {
      const control = bridgeControl({ pid: 1, drivePort: bridge.drivePort, controlPort: bridge.controlPort, token })
      const shot = control.screenshot()
      await until(() => shotEntered, 'screenshot holds drive')
      const queuedPress = control.press('next')
      const queuedReject = control.reject()
      await until(() => driveQueued >= 3, 'screenshot, press, and reject queued on drive')
      quarantined = true
      bridge.queue.quarantine('abandoned-screen', 'while drive held')
      releaseShot()
      await shot
      const resPress = await queuedPress
      const resReject = await queuedReject
      assert.equal(resPress.kind, 'not-acted')
      assert.match(resPress.detail, /quarantined/)
      assert.equal(resReject.kind, 'not-acted')
      assert.match(resReject.detail, /quarantined/)
      assert.equal(screenCallsAfterQuarantine, 0)
      assert.equal(actionCallsAfterQuarantine, 0)
      assert.equal((await control.status()).mode, 'auto')
    } finally {
      await bridge.close()
      await close(sentinel.server)
    }

    await withPromptingBridge('manual', async ({ device, drive, control }) => {
      device.tapMs = 15
      const session = await openSession(drive)
      const pending = postApdu(drive, session, 'e11000000100')
      await until(() => device.shown(), 'prompt shown')
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'next' && holds.length === 0) {
          holds.push(device.holdNextScreen())
        }
      }
      const manualApprove = control.press()
      await until(() => holds.length > 0, 'first navigation step armed hold')
      const [holdAfterFirstNav] = holds
      assert.ok(holdAfterFirstNav !== undefined)
      await holdAfterFirstNav.reached
      const disc = await control.disconnect()
      assert.equal(disc.attached, false)
      holdAfterFirstNav.release()
      const stopped = await manualApprove
      assert.equal(stopped.kind, 'uncertain')
      assert.equal(
        stopped.tapsSent,
        1,
        `expected exactly 1 tap sent before disconnect, got tapsSent=${String(stopped.tapsSent)}`,
      )
      assert.deepEqual(stopped.last, { purpose: 'navigate', ack: 'acked' })
      assert.deepEqual(await pending.answer, { status: 409, text: 'the Ledger was disconnected' })
      await until(() => device.presses.includes('Yes, reject'), 'background reject runs once')
      assert.equal(device.presses.includes('Hold to sign'), false)
      assert.equal(device.presses.filter((p) => p === 'Yes, reject').length, 1)
    })
  })

  it('keeps auto on an idle zero-tap press and latches manual only on a real manual tap', async () => {
    await withPromptingBridge(
      'auto',
      async ({ bridge, device, drive, control, controlBase, token }) => {
        assert.equal((await control.status()).mode, 'auto')
        const idleRaw = await raw(`${controlBase}/press`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
        })
        assert.equal(idleRaw.status, 409)
        assert.equal(parseWire(idleRaw.body).kind, 'not-acted')
        assert.equal(device.presses.length, 0)
        assert.equal(bridge.mode(), 'auto')
        assert.equal((await control.status()).mode, 'auto')

        const session = await openSession(drive)
        const shotHold = device.holdNextScreenshot()
        const shot = control.screenshot()
        await shotHold.reached
        const pending1 = postApdu(drive, session, 'e11000000100')
        await until(() => device.shown(), 'prompt shown')
        const manualPress = control.press()
        shotHold.release()
        await shot
        const decided = await manualPress
        assert.equal(decided.kind, 'decided')
        assert.deepEqual(await pending1.answer, { status: 200, text: '9000' })
        assert.equal(bridge.mode(), 'manual')
        assert.equal((await control.status()).mode, 'manual')

        const pending2 = postApdu(drive, session, 'e11000000100')
        await until(() => device.shown(), 'second prompt shown')
        await wait(120)
        assert.equal(device.presses.filter((p) => p === 'Hold to sign').length, 1)
        const second = await control.press()
        assert.equal(second.kind, 'decided')
        assert.deepEqual(await pending2.answer, { status: 200, text: '9000' })
      },
      { promptTimeoutMs: 120 },
    )
  })
})

/** Opens a session on the bridge and posts one APDU, keeping the request so a test can drop it. */
async function openSession(drive: string): Promise<string> {
  const opened = await raw(`${drive}${SHIM_ROUTE}/session`, { method: 'POST', headers: { origin: drive } })
  return new URLSearchParams(opened.body.toString('utf8')).get('session') ?? ''
}

/** The bridge's answer to a page's APDU as the page sees it: the HTTP status and body, or 0 when it dropped. */
interface PageAnswer {
  status: number
  text: string
}

interface PostedApdu {
  answer: Promise<PageAnswer>
  /** Drops the connection, as a page that goes away does. */
  drop: () => void
}

function postApdu(drive: string, session: string, apdu: string): PostedApdu {
  const sent = request(`${drive}${SHIM_ROUTE}/apdu`, { method: 'POST', headers: { origin: drive } })
  const answer = new Promise<PageAnswer>((done) => {
    sent.on('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      res.on('end', () => {
        done({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
      })
    })
    sent.on('error', () => {
      done({ status: 0, text: 'dropped' })
    })
  })
  sent.end(new URLSearchParams({ session, channel: '257', apdu }).toString())
  return {
    answer,
    drop: () => {
      sent.destroy()
    },
  }
}

describe('bridge APDU path', { timeout: 20_000 }, () => {
  it('holds the slot until Speculos has sent its whole answer, then forwards the next', async () => {
    await withBridge(async (bridge, { drive, releaseApdu }) => {
      const session = await openSession(drive)
      const first = postApdu(drive, session, 'e0c4000000')
      const second = postApdu(drive, session, 'b001000000')
      for (let i = 0; i < 100 && bridge.queue.current() === null; i += 1) {
        await wait(10)
      }
      // Speculos sent its headers and half the body: the first still holds the slot.
      await wait(100)
      assert.equal(bridge.queue.current()?.apdu.toString('hex'), 'e0c4000000')
      assert.equal(bridge.queue.queued(), 1)
      await releaseApdu()
      assert.equal((await first.answer).status, 200)
      for (let i = 0; i < 100 && bridge.queue.current()?.apdu.toString('hex') !== 'b001000000'; i += 1) {
        await wait(10)
      }
      await releaseApdu()
      assert.deepEqual(await second.answer, { status: 200, text: '9000' })
    })
  })

  it('reads a dropped request as the page leaving, but lets a slow healthy answer finish', async () => {
    await withBridge(
      async (bridge, { drive }) => {
        const session = await openSession(drive)
        // Healthy and slow: the request body is long consumed, the answer comes after 600 ms, nothing cancels it.
        const slow = postApdu(drive, session, 'e04200000100')
        await wait(300)
        assert.equal(bridge.queue.current()?.aborted, false)
        assert.deepEqual(await slow.answer, { status: 200, text: '9000' })

        const dropped = postApdu(drive, session, 'e04200000101')
        for (let i = 0; i < 100 && bridge.queue.current() === null; i += 1) {
          await wait(10)
        }
        const item = bridge.queue.current()
        dropped.drop()
        for (let i = 0; i < 100 && item?.aborted !== true; i += 1) {
          await wait(10)
        }
        assert.equal(item?.aborted, true)
        assert.equal((await dropped.answer).status, 0)
      },
      { apduDelayMs: 600 },
    )
  })

  it('refuses a stale page with 409 once a reload opened a new session', async () => {
    await withBridge(
      async (_bridge, { drive }) => {
        const old = await openSession(drive)
        await openSession(drive)
        const stale = postApdu(drive, old, 'b001000000')
        assert.deepEqual(await stale.answer, { status: 409, text: 'another page now owns the Ledger' })
      },
      { apduDelayMs: 10 },
    )
  })

  it('tells pages over SSE when the bridge closes, so the shim can report a disconnect', async () => {
    const seen: string[] = []
    let ended: Promise<void> = Promise.resolve()
    await withBridge(async (bridge, { drive }) => {
      await new Promise<void>((ready) => {
        request(`${drive}${SHIM_ROUTE}/events`, { headers: { origin: drive } }, (res) => {
          res.setEncoding('utf8')
          ended = new Promise((done) => {
            res.on('end', done)
            res.on('close', done)
          })
          res.on('data', (chunk: string) => {
            seen.push(chunk)
            ready()
          })
        }).end()
      })
      await bridge.close()
      await ended
    })
    assert.match(seen.join(''), /event: state\ndata: generation=1&attached=1\n\n/)
    assert.match(seen.join(''), /event: state\ndata: generation=2&attached=0\n\n/)
  })
})

/** PIDs of a run's bridge daemons still running, found by the run ID on their command line. */
function bridgeDaemons(runId: string): string[] {
  return runCommandResult('pgrep', ['-f', `ledger-bridge-daemon.ts --run ${runId} `], {
    env: ChildEnv.with(),
    timeoutMs: 15_000,
  })
    .stdout.split('\n')
    .filter(Boolean)
}

/** A run folder for the real daemon, which finds it through runPaths; removed with any bridge left in it. */
async function withDaemonRun(fn: (paths: RunPaths, sentinelUrl: string) => Promise<void>): Promise<void> {
  const paths = runPaths(`bridge-${Math.random().toString(36).slice(2, 10)}`)
  mkdirSync(paths.runDir, { recursive: true })
  const sentinel = await serve(fakeSentinel)
  try {
    await fn(paths, sentinel.url)
  } finally {
    const journal = readProcessesFile(paths)
    for (const recorded of journal.status === 'ok' ? journal.value : []) {
      await stopProcess(recorded)
    }
    await close(sentinel.server)
    rmSync(paths.runDir, { recursive: true, force: true })
  }
}

/** A run.json with no emulators, as a launched run has before its Ledger starts. */
function minimalRunState(runId: string, url: string): RunState {
  return {
    runId,
    launchedAt: '2026-11-28T10:00:00Z',
    fresh: false,
    desktop: false,
    electron: false,
    setupPinInUi: false,
    pin: false,
    build: { commit: 'abc', tree: 't', dirty: false },
    url,
    sentinel: { name: 'sentinel', pid: 999_999, startedAt: 'never', port: 9 },
    fakes: { name: 'fakes', pid: 999_998, startedAt: 'never', electrumPort: 10, mempoolPort: 11, strikePort: 12 },
  }
}

describe.concurrent('launchBridge', { timeout: 60_000 }, () => {
  it('starts the real daemon as its own group, waits for its record, and stops with it', async () => {
    await withDaemonRun(async (paths, target) => {
      const launched = await launchBridge(paths, {
        mode: 'manual',
        target,
        model: 'nanosp',
        speculosUrl: 'http://127.0.0.1:9',
      })
      const bridge = launched.expect('the bridge starts')
      assert.equal(bridge.mode, 'manual')
      const record = readJsonFile(BridgeRecordSchema, bridgeRecordFile(paths))
      assert.equal(record.status === 'ok' ? record.value.pid : null, bridge.pid)
      assert.equal(statSync(bridgeRecordFile(paths)).mode & 0o777, 0o600)
      assert.equal(portOwnedBy(bridge.port, bridge.pid), true)
      assert.equal(portOwnedBy(bridge.controlPort, bridge.pid), true)
      const page = await raw(`${bridge.url}/`)
      assert.match(page.body.toString('utf8'), /<script src="\/__bcc_verify\/webhid-shim\.js"><\/script><\/head>/)
      const shim = await raw(`${bridge.url}${SHIM_FILE}`)
      assert.match(shim.body.toString('utf8'), /bcc-verify\.webhid-shim/)
      assert.deepEqual(readProcessesFile(paths), {
        status: 'ok',
        value: [{ name: 'ledger-bridge', pid: bridge.pid, startedAt: bridge.startedAt }],
      })
      await stopProcess(bridge)
      // This test started the leader, so it lingers until Node reaps it.
      await until(() => !isOurProcess(bridge), 'the leader to be reaped')
      await until(() => !existsSync(bridgeRecordFile(paths)), 'the record to go')
    })
  })

  it('stops the bridge it started, and leaves no record, when the process journal does not parse', async () => {
    await withDaemonRun(async (paths, target) => {
      writeFileSync(paths.processesFile, '{not json')
      const launched = await launchBridge(paths, {
        mode: 'manual',
        target,
        model: 'flex',
        speculosUrl: 'http://127.0.0.1:9',
      })
      assert.match(launched.isErr() ? launched.unwrapErr() : '', /the Ledger bridge did not start: .*processes\.json/)
      await until(() => bridgeDaemons(paths.runId).length === 0, 'the daemon to stop')
      await wait(500)
      assert.deepEqual(bridgeDaemons(paths.runId), [])
      assert.equal(existsSync(bridgeRecordFile(paths)), false)
    })
  })

  it('asks again when the first start-time read fails, and owns the bridge it started', async () => {
    await withDaemonRun(async (paths, target) => {
      let reads = 0
      const flaky = (pid: number): string | null => (++reads === 1 ? null : processStartTime(pid))
      const bridge = (
        await launchBridge(paths, { mode: 'manual', target, model: 'flex', speculosUrl: 'http://127.0.0.1:9' }, flaky)
      ).expect('the bridge starts after a second read')
      assert.equal(bridge.startedAt, processStartTime(bridge.pid))
      assert.equal(portOwnedBy(bridge.controlPort, bridge.pid), true)
    })
  })

  it('stops the group it started, confirmed gone, and leaves no record when the start time never reads', async () => {
    await withDaemonRun(async (paths, target) => {
      const launched = await launchBridge(
        paths,
        { mode: 'manual', target, model: 'flex', speculosUrl: 'http://127.0.0.1:9' },
        () => null,
      )
      assert.match(launched.isErr() ? launched.unwrapErr() : '', /its start time could not be read/)
      // Stopped before the call returned, so the daemon never gets to write its record afterwards.
      assert.deepEqual(bridgeDaemons(paths.runId), [])
      await wait(1_500)
      assert.deepEqual(bridgeDaemons(paths.runId), [])
      assert.equal(existsSync(bridgeRecordFile(paths)), false)
    })
  })

  it('lets emulator stop find a bridge that only the process journal names, as after a starter died', async () => {
    await withDaemonRun(async (paths, target) => {
      // A run.json with no Ledger yet: the starter died after recording the bridge's process, before run.json.
      writeJson(paths.stateFile, minimalRunState(paths.runId, target))
      const bridge = (
        await launchBridge(paths, { mode: 'manual', target, model: 'flex', speculosUrl: 'http://127.0.0.1:9' })
      ).expect('the bridge starts')
      const stop = runCommandResult(
        join(REPO_ROOT, HELPER),
        ['emulator', 'stop', '--device', 'ledger', '--run', paths.runId],
        { cwd: REPO_ROOT, env: ChildEnv.with(), timeoutMs: 30_000 },
      )
      assert.equal(stop.status, 0, `${stop.stdout}${stop.stderr}`)
      assert.match(stop.stdout, new RegExp(`ledger-bridge: stopped PID ${bridge.pid}`))
      await until(() => bridgeDaemons(paths.runId).length === 0, 'the daemon to stop')
      await assert.rejects(fetch(bridge.url, { signal: AbortSignal.timeout(2_000) }))
      assert.equal(existsSync(bridgeRecordFile(paths)), false)
    })
  })

  it('stops the genuine bridge even when an older journal entry with the same PID comes first', async () => {
    await withDaemonRun(async (paths, target) => {
      writeJson(paths.stateFile, minimalRunState(paths.runId, target))
      const bridge = (
        await launchBridge(paths, { mode: 'manual', target, model: 'flex', speculosUrl: 'http://127.0.0.1:9' })
      ).expect('the bridge starts')
      // An entry from an earlier process that had the same PID: another start time, so another process.
      writeJson(paths.processesFile, [
        { name: 'ledger-bridge', pid: bridge.pid, startedAt: 'Mon Jan  1 00:00:00 2024' },
        { name: 'ledger-bridge', pid: bridge.pid, startedAt: bridge.startedAt },
      ])
      const stop = runCommandResult(
        join(REPO_ROOT, HELPER),
        ['emulator', 'stop', '--device', 'ledger', '--run', paths.runId],
        { cwd: REPO_ROOT, env: ChildEnv.with(), timeoutMs: 30_000 },
      )
      assert.equal(stop.status, 0, `${stop.stdout}${stop.stderr}`)
      assert.match(stop.stdout, new RegExp(`ledger-bridge: stopped PID ${bridge.pid}`))
      await until(() => bridgeDaemons(paths.runId).length === 0, 'the daemon to stop')
      await assert.rejects(fetch(bridge.url, { signal: AbortSignal.timeout(2_000) }))
      assert.equal(existsSync(bridgeRecordFile(paths)), false)
    })
  })
})

const box = (text: string, x: number, y: number, w: number, h: number): ScreenElement => ({ text, x, y, w, h })
const FLEX_HOME = [
  box('Bitcoin', 0, 0, 10, 10),
  box('This app enables signing', 0, 20, 10, 10),
  box('Quit app', 0, 40, 10, 10),
]
const REJECT = box('Reject', 32, 534, 128, 36)
/** A message prompt as the Flex pages it: three review pages, then Hold to sign. */
const MESSAGE_PAGES: ScreenElement[][] = [
  [box('Review message', 95, 262, 289, 44), box('Swipe to review', 134, 326, 212, 36), REJECT],
  [box('Path', 32, 40, 61, 36), box("84'/0'/0'/0/0", 32, 80, 186, 44), REJECT],
  [box('Message content', 32, 40, 229, 36), box('I, the owner', 32, 80, 200, 36), REJECT],
  [box('Sign message?', 110, 200, 260, 44), REJECT, box('Hold to sign', 32, 408, 209, 44)],
]

interface HoldPair {
  slot: { notify: () => void; wait: Promise<void> }
  handle: ResultHold
}

interface ResultHold {
  reached: Promise<void>
  release: () => void
}

/**
 * A Flex that shows a message prompt for each APDU it is sent and answers it only once decided on the device: 9000
 * approved, 6985 rejected. It records every press, and how many ran at once.
 */
class PromptingFlex implements SpeculosApi {
  public readonly presses: string[] = []
  public mostAtOnce = 0
  /** Each tap waits this long, so a test can act between the steps of one drive. */
  public tapMs = 30
  public afterDecisionMode: 'normal' | 'throw' | 'freeze' | 'disallowed' = 'normal'
  public failNextScreenshot = false
  public failNextScreen = false
  public failNextDecideAck: 'none' | 'deliver' | 'drop' = 'none'
  public decideSw = '9000'
  public screenshots = 0
  public screenReads = 0
  public onPress?: (hit: string) => void
  public onDecidePublished: (() => Promise<void>) | null = null
  public deferNextApduReply = false
  public waitForReplyOnDecide = false
  public unknownNextReads = 0
  private pressing = 0
  private page = -1
  private confirming = false
  private result: string | null = null
  private screenHold: { notify: () => void; wait: Promise<void> } | null = null
  private screenshotHold: { notify: () => void; wait: Promise<void> } | null = null
  private resultHold: { notify: () => void; wait: Promise<void> } | null = null
  private decideHold: { notify: () => void; wait: Promise<void> } | null = null
  private readonly pending: Array<(sw: string) => void> = []

  private makeHold(): HoldPair {
    let notify = (): void => {}
    const reached = new Promise<void>((done) => {
      notify = done
    })
    let release = (): void => {}
    const holdWait = new Promise<void>((done) => {
      release = done
    })
    return { slot: { notify, wait: holdWait }, handle: { reached, release } }
  }

  public holdNextScreen(): ResultHold {
    const { slot, handle } = this.makeHold()
    this.screenHold = slot
    return handle
  }

  public holdNextScreenshot(): ResultHold {
    const { slot, handle } = this.makeHold()
    this.screenshotHold = slot
    return handle
  }

  public holdNextResult(): ResultHold {
    const { slot, handle } = this.makeHold()
    this.resultHold = slot
    return handle
  }

  public holdNextDecide(): ResultHold {
    const { slot, handle } = this.makeHold()
    this.decideHold = slot
    return handle
  }

  public releasePendingApdu(sw: string): void {
    this.pending.shift()?.(sw)
  }

  /** Shows a new prompt and resolves with the status word once it is decided. */
  public async prompt(): Promise<string> {
    return new Promise((done) => {
      this.pending.push(done)
      if (this.page < 0 && this.result === null) {
        this.page = 0
      }
    })
  }

  public shown(): boolean {
    return this.page >= 0
  }

  public async screen(): Promise<ScreenElement[]> {
    this.screenReads += 1
    const generalHold = this.screenHold
    if (generalHold !== null) {
      this.screenHold = null
      generalHold.notify()
      await generalHold.wait
    }
    if (this.failNextScreen) {
      this.failNextScreen = false
      throw new Error('speculos screen read failed')
    }
    if (this.unknownNextReads > 0) {
      this.unknownNextReads -= 1
      return []
    }
    if (this.result !== null) {
      const hold = this.resultHold
      if (hold !== null) {
        this.resultHold = null
        hold.notify()
        await hold.wait
      }
      if (this.afterDecisionMode === 'throw') {
        throw new Error('speculos read dropped after decision')
      }
      if (this.afterDecisionMode === 'freeze') {
        return MESSAGE_PAGES[MESSAGE_PAGES.length - 1] ?? []
      }
      if (this.afterDecisionMode === 'disallowed') {
        return [box('Unexpected landing', 10, 10, 200, 30)]
      }
      return [box(this.result, 99, 304, 281, 44)]
    }
    if (this.confirming) {
      return [
        box('Reject message?', 89, 252, 302, 44),
        box('Go back to message', 98, 534, 416, 36),
        box('Yes, reject', 167, 442, 416, 36),
      ]
    }
    return this.page < 0 ? FLEX_HOME : (MESSAGE_PAGES[this.page] ?? [])
  }

  public async screenshot(): Promise<Buffer> {
    this.screenshots += 1
    const hold = this.screenshotHold
    if (hold !== null) {
      this.screenshotHold = null
      hold.notify()
      await hold.wait
    }
    if (this.failNextScreenshot) {
      this.failNextScreenshot = false
      throw new Error('screenshot exploded')
    }
    return Buffer.from('png')
  }

  public async button(): Promise<void> {}

  public async finger(x: number, y: number, delay: number): Promise<void> {
    this.pressing += 1
    this.mostAtOnce = Math.max(this.mostAtOnce, this.pressing)
    try {
      await wait(this.tapMs)
      const hit = (await this.screen()).find((e) => x >= e.x && x <= e.x + e.w && y >= e.y && y <= e.y + e.h)?.text
      const label = hit ?? (x > 380 && y > 520 ? 'next' : 'dismiss')
      this.presses.push(label)
      this.onPress?.(label)
      if (this.result !== null) {
        this.result = null
        this.page = this.pending.length > 0 ? 0 : -1
        return
      }
      if (this.confirming) {
        if (hit === 'Yes, reject') {
          this.decide('6985', 'Message rejected')
        }
        return
      }
      if (hit === 'Reject') {
        this.confirming = true
      } else if (hit === 'Hold to sign' && delay >= 2) {
        const dHold = this.decideHold
        if (dHold !== null) {
          this.decideHold = null
          dHold.notify()
          await dHold.wait
        }
        const ackMode = this.failNextDecideAck
        this.failNextDecideAck = 'none'
        if (ackMode === 'deliver') {
          this.decide(this.decideSw, 'Message signed')
          await this.onDecidePublished?.()
          throw new Error('POST /finger acknowledgment lost')
        }
        if (ackMode === 'drop') {
          throw new Error('POST /finger acknowledgment lost')
        }
        this.decide(this.decideSw, 'Message signed')
        if (this.decideSw !== '9000' || this.waitForReplyOnDecide) {
          await this.onDecidePublished?.()
        }
      } else if (hit === undefined && x > 380 && y > 520 && this.page < MESSAGE_PAGES.length - 1) {
        this.page += 1
      }
    } finally {
      this.pressing -= 1
    }
  }

  private decide(sw: string, result: string): void {
    this.confirming = false
    this.page = -1
    this.result = result
    if (this.deferNextApduReply) {
      this.deferNextApduReply = false
      return
    }
    this.pending.shift()?.(sw)
  }
}

/** A bridge on the prompting Flex, whose Speculos /apdu answers once the prompt is decided. */
async function withPromptingBridge(
  mode: 'manual' | 'auto',
  fn: (ctx: {
    bridge: Bridge
    device: PromptingFlex
    drive: string
    controlBase: string
    token: string
    control: BridgeControl
  }) => Promise<void>,
  extra: {
    promptTimeoutMs?: number
    stepTimeoutMs?: number
    onDriveQueued?: () => void
    log?: (line: string) => void
  } = {},
): Promise<void> {
  const device = new PromptingFlex()
  const speculos = await serve((req, res) => {
    req.resume()
    req.on('end', () => {
      void device.prompt().then((sw) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: sw }))
      })
    })
  })
  const sentinel = await serve(fakeSentinel)
  const token = randomBytes(32).toString('hex')
  const bridgeOptions: Parameters<typeof startBridge>[0] = {
    target: sentinel.url,
    speculosUrl: speculos.url,
    model: 'flex',
    mode,
    token,
    shim: '',
    api: device,
    pollMs: 20,
    log: extra.log ?? (() => {}),
  }
  if (extra.promptTimeoutMs !== undefined) {
    bridgeOptions.promptTimeoutMs = extra.promptTimeoutMs
  }
  if (extra.stepTimeoutMs !== undefined) {
    bridgeOptions.stepTimeoutMs = extra.stepTimeoutMs
  }
  if (extra.onDriveQueued !== undefined) {
    bridgeOptions.onDriveQueued = extra.onDriveQueued
  }
  const bridge = await startBridge(bridgeOptions)
  device.onDecidePublished = async () =>
    until(
      () => bridge.queue.currentExchange() === null || bridge.queue.currentExchange()?.reply !== null,
      'exchange reply published',
    )
  try {
    const control = bridgeControl(
      { pid: 1, drivePort: bridge.drivePort, controlPort: bridge.controlPort, token },
      20_000,
    )
    await fn({
      bridge,
      device,
      drive: `http://127.0.0.1:${bridge.drivePort}`,
      controlBase: `http://127.0.0.1:${bridge.controlPort}`,
      token,
      control,
    })
  } finally {
    await bridge.close()
    await close(sentinel.server)
    await close(speculos.server)
  }
}

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  for (const deadline = Date.now() + ms; !check();) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`)
    }
    await wait(10)
  }
}

const WireOutcomeTestSchema = z.object({
  kind: z.string(),
  detail: z.string().optional(),
  note: z.string().optional(),
  tapsSent: z.number().optional(),
  screenshot: z.string().nullable().optional(),
  last: z.object({ purpose: z.string(), ack: z.string() }).optional(),
  evidence: z.object({ kind: z.string(), sw: z.number().optional() }).optional(),
})
type WireOutcomeTest = z.infer<typeof WireOutcomeTestSchema>
const parseWire = (buf: Buffer): WireOutcomeTest => {
  const val = parseUnknown(WireOutcomeTestSchema, JSON.parse(buf.toString('utf8'))).unwrap()
  if (val === undefined) {
    throw new Error('expected wire outcome')
  }
  return val
}

// Unit-test SIGN_MESSAGE header fixture (real LedgerJS exchanges live in ledger-integration.test.ts).
const SIGN_MESSAGE_OPCODE = 'e11000000100'

describe('bridge driving', { timeout: 30_000 }, () => {
  it('never overlaps two presses sent at once, and each approves one prompt', async () => {
    await withPromptingBridge(
      'manual',
      async ({ device, drive, control }) => {
        const session = await openSession(drive)
        const first = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'the prompt')
        const presses = await Promise.all([control.press(), control.press()])
        assert.equal(presses[0].kind, 'decided')
        assert.deepEqual(await first.answer, { status: 200, text: '9000' })
        assert.equal(presses[1].kind, 'not-acted')
        assert.equal(device.mostAtOnce, 1)
        assert.equal(device.presses.filter((press) => press === 'Hold to sign').length, 1)
      },
      { promptTimeoutMs: 200 },
    )
  })

  it('rejects, once and with no approving press, a prompt whose page left before anyone pressed', async () => {
    await withPromptingBridge('manual', async ({ device, drive }) => {
      const session = await openSession(drive)
      const left = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'the prompt')
      left.drop()
      await until(() => device.presses.includes('Yes, reject'), 'the reject')
      await wait(200)
      assert.equal(device.presses.filter((press) => press === 'Yes, reject').length, 1)
      assert.equal(device.presses.includes('Hold to sign'), false)
    })
  })

  it('approves on its own in auto mode', async () => {
    await withPromptingBridge('auto', async ({ device, drive }) => {
      const session = await openSession(drive)
      assert.deepEqual(await postApdu(drive, session, SIGN_MESSAGE_OPCODE).answer, { status: 200, text: '9000' })
      assert.equal(device.presses.filter((press) => press === 'Hold to sign').length, 1)
    })
  })

  it('calls off an auto approval whose page leaves mid-drive, and rejects the prompt instead', async () => {
    await withPromptingBridge('auto', async ({ bridge, device, drive }) => {
      device.tapMs = 15
      const session = await openSession(drive)
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'next' && holds.length === 0) {
          holds.push(device.holdNextScreen())
        }
      }
      const left = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => holds.length > 0, 'the auto drive to start')
      const [holdAfterFirstNav] = holds
      assert.ok(holdAfterFirstNav !== undefined)
      await holdAfterFirstNav.reached
      left.drop()
      await until(() => bridge.queue.current()?.aborted === true, 'bridge observed page abort')
      holdAfterFirstNav.release()
      await until(() => device.presses.includes('Yes, reject'), 'the reject')
      assert.equal(device.presses.includes('Hold to sign'), false)
      assert.equal(device.presses.filter((press) => press === 'Yes, reject').length, 1)
    })
  })

  it('compatibility control: lets a manual reject during an auto drive win, never approving, and acts on that prompt', async () => {
    await withPromptingBridge('auto', async ({ bridge, device, drive, control }) => {
      device.tapMs = 15
      const session = await openSession(drive)
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'next' && holds.length === 0) {
          holds.push(device.holdNextScreen())
        }
      }
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => holds.length > 0, 'the auto drive to start')
      const [holdAfterFirstNav] = holds
      assert.ok(holdAfterFirstNav !== undefined)
      await holdAfterFirstNav.reached
      const manualReject = control.reject()
      await until(() => bridge.mode() === 'manual', 'manual reject admitted')
      holdAfterFirstNav.release()
      const rejected = await manualReject
      assert.equal(rejected.kind, 'decided')
      assert.deepEqual(await pending.answer, { status: 200, text: '6985' })
      assert.equal(device.presses.includes('Hold to sign'), false)
      assert.equal(bridge.mode(), 'manual')
      const next = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'the next prompt')
      await wait(200)
      assert.equal(device.presses.includes('Hold to sign'), false)
      assert.equal((await control.press()).kind, 'decided')
      assert.deepEqual(await next.answer, { status: 200, text: '9000' })
    })
  })

  it('compatibility control: disconnects mid-prompt immediately, rejects on device, and replugs on a new generation', async () => {
    await withPromptingBridge('manual', async ({ device, drive, control }) => {
      device.tapMs = 80
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'the prompt')
      const disc = await control.disconnect()
      assert.equal(disc.attached, false)
      assert.equal(disc.generation, 2)
      assert.deepEqual(await pending.answer, { status: 409, text: 'the Ledger was disconnected' })
      await until(() => device.presses.includes('Yes, reject'), 'the background reject')
      assert.equal(device.presses.includes('Hold to sign'), false)
      const replug = await control.fault('ok')
      assert.equal(replug.attached, true)
      assert.equal(replug.generation, 3)
      assert.equal(replug.quarantine, null)
      const session2 = await openSession(drive)
      assert.notEqual(session2, '')
    })
  })

  it('skips post-decision Flex result dismissal with zero further taps on detach/replug or owner change', async () => {
    await withPromptingBridge('manual', async ({ bridge, device, drive, control }) => {
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'the prompt')
      const hold = device.holdNextResult()
      const pressed = control.press()
      await hold.reached
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
      assert.equal(bridge.queue.current(), null)
      const pressesAtDecision = device.presses.length
      assert.equal(device.presses[pressesAtDecision - 1], 'Hold to sign')
      const disc = await control.disconnect()
      assert.equal(disc.attached, false)
      const replug = await control.fault('ok')
      assert.equal(replug.attached, true)
      hold.release()
      const result = await pressed
      assert.equal(result.kind, 'decided')
      assert.deepEqual(result.evidence, { kind: 'apdu', sw: 0x9000 })
      assert.match(result.note ?? '', /skipped remaining result cleanup/)
      assert.equal(device.presses.length, pressesAtDecision)
      assert.equal(device.presses.includes('dismiss'), false)
    })

    await withPromptingBridge('manual', async ({ bridge, device, drive, control }) => {
      const session1 = await openSession(drive)
      const pending = postApdu(drive, session1, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'the prompt')
      const hold = device.holdNextResult()
      const pressed = control.press()
      await hold.reached
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
      assert.equal(bridge.queue.current(), null)
      const pressesAtDecision = device.presses.length
      const session2 = await openSession(drive)
      assert.notEqual(session2, '')
      assert.notEqual(session2, session1)
      hold.release()
      const result = await pressed
      assert.equal(result.kind, 'decided')
      assert.deepEqual(result.evidence, { kind: 'apdu', sw: 0x9000 })
      assert.match(result.note ?? '', /skipped remaining result cleanup/)
      assert.equal(device.presses.length, pressesAtDecision)
      assert.equal(device.presses.includes('dismiss'), false)
    })
  })

  it('compatibility control: preserves decided evidence with exact input counts when post-decision cleanup throws or freezes', async () => {
    await withPromptingBridge('manual', async ({ bridge, device, drive, control }) => {
      device.afterDecisionMode = 'throw'
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const result = await control.press()
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
      assert.equal(bridge.queue.current(), null)
      assert.equal(result.kind, 'decided')
      assert.deepEqual(result.evidence, { kind: 'apdu', sw: 0x9000 })
      assert.match(result.note ?? '', /result cleanup stopped on screen read error.*speculos read dropped/)
      assert.equal(device.presses.filter((p) => p === 'Hold to sign').length, 1)
      assert.equal(device.presses.includes('dismiss'), false)
    })

    await withPromptingBridge('manual', async ({ bridge, device, drive, control }) => {
      device.afterDecisionMode = 'throw'
      const session1 = await openSession(drive)
      const pending = postApdu(drive, session1, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const hold = device.holdNextResult()
      const pressed = control.press()
      await hold.reached
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
      assert.equal(bridge.queue.current(), null)
      const session2 = await openSession(drive)
      assert.notEqual(session2, session1)
      hold.release()
      const result = await pressed
      assert.equal(result.kind, 'decided')
      assert.deepEqual(result.evidence, { kind: 'apdu', sw: 0x9000 })
      assert.match(result.note ?? '', /skipped remaining result cleanup|result cleanup stopped on screen read error/)
      assert.equal(device.presses.filter((p) => p === 'Hold to sign').length, 1)
      assert.equal(device.presses.includes('dismiss'), false)
    })

    await withPromptingBridge(
      'manual',
      async ({ bridge, device, drive, control }) => {
        device.afterDecisionMode = 'freeze'
        const session = await openSession(drive)
        const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt')
        const result = await control.press()
        assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
        assert.equal(bridge.queue.current(), null)
        assert.equal(result.kind, 'decided')
        assert.deepEqual(result.evidence, { kind: 'apdu', sw: 0x9000 })
        assert.equal(device.presses.filter((p) => p === 'Hold to sign').length, 1)
        assert.equal(device.presses.includes('dismiss'), false)
      },
      { stepTimeoutMs: 120 },
    )

    await withPromptingBridge(
      'manual',
      async ({ bridge, device, drive, control }) => {
        device.afterDecisionMode = 'freeze'
        const session = await openSession(drive)
        const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt')
        const hold = device.holdNextResult()
        const pressed = control.press()
        await hold.reached
        assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
        assert.equal(bridge.queue.current(), null)
        await control.disconnect()
        await control.fault('ok')
        hold.release()
        const result = await pressed
        assert.equal(result.kind, 'decided')
        assert.deepEqual(result.evidence, { kind: 'apdu', sw: 0x9000 })
        assert.match(result.note ?? '', /skipped remaining result cleanup/)
        assert.equal(device.presses.filter((p) => p === 'Hold to sign').length, 1)
        assert.equal(device.presses.includes('dismiss'), false)
      },
      { stepTimeoutMs: 120 },
    )
  })

  it('latches manual when a valid press follows a 409d press, and restores auto on zero-tap 409, throw, or overlapping suspensions', async () => {
    let driveQueued = 0
    await withPromptingBridge(
      'auto',
      async ({ bridge, device, drive, control }) => {
        device.tapMs = 15
        const shotHold = device.holdNextScreenshot()
        const shot = control.screenshot()
        await shotHold.reached

        const session1 = await openSession(drive)
        const stalePress = control.press()
        await until(() => driveQueued >= 2, 'stale press queued')

        const session2 = await openSession(drive)
        assert.notEqual(session2, session1)
        const pending1 = postApdu(drive, session2, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt for session 2')
        const validPress = control.press()
        await until(() => driveQueued >= 3, 'valid press queued')

        shotHold.release()
        await shot
        const staleRes = await stalePress
        assert.equal(staleRes.kind, 'not-acted')
        assert.match(staleRes.detail, /no longer owned/)
        const validResult = await validPress
        assert.equal(validResult.kind, 'decided')
        assert.deepEqual(await pending1.answer, { status: 200, text: '9000' })
        assert.equal(device.presses.filter((p) => p === 'Hold to sign').length, 1)
        assert.equal(bridge.mode(), 'manual')
        assert.equal((await control.status()).mode, 'manual')

        const pending2 = postApdu(drive, session2, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'second prompt waits for person')
        await wait(120)
        assert.equal(device.presses.filter((p) => p === 'Hold to sign').length, 1)
        assert.equal((await control.press()).kind, 'decided')
        assert.deepEqual(await pending2.answer, { status: 200, text: '9000' })
      },
      {
        onDriveQueued: () => {
          driveQueued += 1
        },
      },
    )

    let overlapQueued = 0
    await withPromptingBridge(
      'auto',
      async ({ bridge, device, drive, control }) => {
        device.tapMs = 15
        const session1 = await openSession(drive)
        const readHold = device.holdNextScreen()
        const zeroTapPress = control.press()
        await readHold.reached
        const session2 = await openSession(drive)
        assert.notEqual(session2, session1)
        readHold.release()
        const zeroTapRes = await zeroTapPress
        assert.equal(zeroTapRes.kind, 'not-acted')
        assert.match(zeroTapRes.detail, /no longer owned/)
        assert.equal(device.presses.length, 0)
        assert.equal(bridge.mode(), 'auto')
        assert.equal((await control.status()).mode, 'auto')

        const autoAfterTakeover = postApdu(drive, session2, SIGN_MESSAGE_OPCODE)
        assert.deepEqual(await autoAfterTakeover.answer, { status: 200, text: '9000' })
        assert.equal(bridge.mode(), 'auto')

        device.failNextScreenshot = true
        await assert.rejects(control.screenshot(), /500/)
        assert.equal(bridge.mode(), 'auto')

        const shotHold = device.holdNextScreenshot()
        const heldShot = control.screenshot()
        await shotHold.reached
        const beforeOverlap = overlapQueued
        const staleA = control.press()
        await until(() => overlapQueued >= beforeOverlap + 1, 'stale A queued')
        const session3 = await openSession(drive)
        assert.notEqual(session3, session2)
        const readHoldB = device.holdNextScreen()
        const currentB = control.press()
        await until(() => overlapQueued >= beforeOverlap + 2, 'current B queued')
        shotHold.release()
        await heldShot
        const resA = await staleA
        assert.equal(resA.kind, 'not-acted')
        assert.match(resA.detail, /no longer owned/)
        await readHoldB.reached
        assert.equal(bridge.mode(), 'manual')
        assert.equal((await control.status()).mode, 'manual')

        const queuedBeforeLive = overlapQueued
        const liveWhileB = postApdu(drive, session3, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'live prompt shown while B holds claim')
        await wait(60)
        assert.equal(overlapQueued, queuedBeforeLive)
        assert.equal(device.presses.filter((p) => p === 'Hold to sign').length, 1)

        const session4 = await openSession(drive)
        readHoldB.release()
        const resB = await currentB
        assert.equal(resB.kind, 'not-acted')
        assert.match(resB.detail, /no longer owned/)
        assert.equal(bridge.mode(), 'auto')
        assert.equal((await control.status()).mode, 'auto')
        assert.deepEqual(await liveWhileB.answer, { status: 409, text: 'another page now owns the Ledger' })
        await until(() => device.presses.includes('Yes, reject'), 'superseded live prompt rejected')
        const autoAfterOverlap = postApdu(drive, session4, SIGN_MESSAGE_OPCODE)
        assert.deepEqual(await autoAfterOverlap.answer, { status: 200, text: '9000' })
        assert.equal(bridge.mode(), 'auto')
      },
      {
        onDriveQueued: () => {
          overlapQueued += 1
        },
      },
    )
  })

  it('quarantines an abandoned APDU whose screen stays unknown past abandonUnknownMs', async () => {
    const sentinel = await serve(fakeSentinel)
    let releaseSpeculos = (): void => {}
    const speculos = await serve((req, res) => {
      req.resume()
      req.on('end', () => {
        releaseSpeculos = () => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: '6985' }))
        }
      })
    })
    const unknownApi: SpeculosApi = {
      screen: async () => [box('Unrecognized screen', 0, 0, 10, 10)],
      screenshot: async () => Buffer.from('png'),
      button: async () => {},
      finger: async () => {},
    }
    const token = randomBytes(32).toString('hex')
    const bridge = await startBridge({
      target: sentinel.url,
      speculosUrl: speculos.url,
      model: 'flex',
      mode: 'manual',
      token,
      shim: '',
      api: unknownApi,
      pollMs: 15,
      abandonUnknownMs: 40,
      log: () => {},
    })
    try {
      const drive = `http://127.0.0.1:${bridge.drivePort}`
      const control = bridgeControl({ pid: 1, drivePort: bridge.drivePort, controlPort: bridge.controlPort, token })
      const session = await openSession(drive)
      const pending = postApdu(drive, session, 'e11000000100')
      await until(() => bridge.queue.current() !== null, 'busy')
      pending.drop()
      await until(() => bridge.queue.quarantineStatus() !== null, 'abandoned-screen quarantine')
      assert.equal(bridge.queue.quarantineStatus()?.reason, 'abandoned-screen')
      await assert.rejects(control.fault('ok'), /409/)
    } finally {
      releaseSpeculos()
      await bridge.close()
      await close(sentinel.server)
      await close(speculos.server)
    }
  })

  it('tracks logical Exchange identity across continuations and records terminal replies before bad-sig, 409, or 499', async () => {
    const replies: Array<(data: Buffer) => void> = []
    const queue = new ApduQueue(
      async () =>
        new Promise<Buffer>((done) => {
          replies.push(done)
        }),
    )
    const opened1 = queue.openSession()
    assert.equal(opened1.ok, true)
    const s1 = opened1.session.sessionId

    assert.equal(queue.setFault('locked').ok, true)
    const lockedAns = await queue.submit({ sessionId: s1, channel: 1, apdu: Buffer.from(SIGN_MESSAGE_OPCODE, 'hex') })
    assert.equal(lockedAns.status, 200)
    assert.equal(queue.exchangeSeq, 0)
    assert.equal(queue.setFault('ok').ok, true)

    assert.equal(queue.setFault('bad-sig').ok, true)
    const rootP = queue.submit({ sessionId: s1, channel: 1, apdu: Buffer.from(SIGN_MESSAGE_OPCODE, 'hex') })
    const rootEx = queue.currentExchange()
    assert.ok(rootEx !== null)
    assert.equal(rootEx.seq, 1)
    assert.equal(queue.exchangeSeq, 1)
    replies.shift()?.(Buffer.from('e000', 'hex'))
    assert.equal((await rootP).status, 200)
    assert.equal(queue.currentExchange(), rootEx)
    assert.equal(rootEx.reply, null)

    const contP = queue.submit({ sessionId: s1, channel: 1, apdu: Buffer.from('f80100000100', 'hex') })
    assert.equal(queue.currentExchange(), rootEx)
    assert.equal(queue.exchangeSeq, 1)
    const compactSig = Buffer.concat([
      Buffer.from([31]),
      Buffer.alloc(32, 1),
      Buffer.alloc(32, 2),
      Buffer.from('9000', 'hex'),
    ])
    replies.shift()?.(compactSig)
    assert.equal((await contP).status, 200)
    assert.deepEqual(rootEx.reply, { sw: 0x9000 })
    assert.equal(queue.setFault('ok').ok, true)

    const ac = new AbortController()
    const abortP = queue.submit({ sessionId: s1, channel: 1, apdu: Buffer.from(SIGN_MESSAGE_OPCODE, 'hex') }, ac.signal)
    const abortEx = queue.currentExchange()
    assert.ok(abortEx !== null)
    assert.equal(abortEx.seq, 2)
    ac.abort()
    assert.equal((await abortP).status, 499)
    replies.shift()?.(Buffer.from('9000', 'hex'))
    await until(() => abortEx.reply !== null, 'aborted exchange reply recorded')
    assert.deepEqual(abortEx.reply, { sw: 0x9000 })

    const takeoverP = queue.submit({ sessionId: s1, channel: 1, apdu: Buffer.from(SIGN_MESSAGE_OPCODE, 'hex') })
    const takeoverEx = queue.currentExchange()
    assert.ok(takeoverEx !== null)
    assert.equal(takeoverEx.seq, 3)
    const opened2 = queue.openSession()
    assert.equal(opened2.ok, true)
    assert.equal((await takeoverP).status, 409)
    replies.shift()?.(Buffer.from('9000', 'hex'))
    await until(() => takeoverEx.reply !== null, 'takeover exchange reply recorded')
    assert.deepEqual(takeoverEx.reply, { sw: 0x9000 })

    const errP = queue.submit({
      sessionId: opened2.session.sessionId,
      channel: 1,
      apdu: Buffer.from(SIGN_MESSAGE_OPCODE, 'hex'),
    })
    const errEx = queue.currentExchange()
    assert.ok(errEx !== null)
    replies.shift()?.(Buffer.from('6b00', 'hex'))
    assert.equal((await errP).status, 200)
    assert.deepEqual(errEx.reply, { errorSw: 0x6b00 })
  })

  it('continues a multi-page full drive across an E000 continuation during navigation and decides on the final page', async () => {
    let page = 0
    let pendingReply: ((sw: string) => void) | null = null
    let holdTaps = 0
    const navContApi: SpeculosApi = {
      screen: async () =>
        page < 0
          ? FLEX_HOME
          : page >= MESSAGE_PAGES.length
            ? [box('Message signed', 99, 304, 281, 44)]
            : (MESSAGE_PAGES[page] ?? []),
      screenshot: async () => Buffer.from('png'),
      button: async () => {},
      finger: async (x, y, delay) => {
        if (page >= 0 && page < MESSAGE_PAGES.length - 1 && x > 380 && y > 520) {
          const wasFirst = page === 0
          page += 1
          if (wasFirst) {
            // Simulate firmware answering E000 during navigation to fetch the next chunk.
            const r = pendingReply
            pendingReply = null
            r?.('e000')
          }
          return
        }
        if (page >= MESSAGE_PAGES.length) {
          page = -1
          return
        }
        if (delay >= 2) {
          await until(() => pendingReply !== null, 'continuation APDU active on Speculos')
          holdTaps += 1
          page = MESSAGE_PAGES.length
          const r = pendingReply
          pendingReply = null
          r?.('9000')
        }
      },
    }
    const speculos = await serve((req, res) => {
      req.resume()
      req.on('end', () => {
        pendingReply = (sw) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: sw }))
        }
      })
    })
    const sentinel = await serve(fakeSentinel)
    const token = randomBytes(32).toString('hex')
    const bridge = await startBridge({
      target: sentinel.url,
      speculosUrl: speculos.url,
      model: 'flex',
      mode: 'manual',
      token,
      shim: '',
      api: navContApi,
      pollMs: 20,
      log: () => {},
    })
    try {
      const drive = `http://127.0.0.1:${bridge.drivePort}`
      const control = bridgeControl({ pid: 1, drivePort: bridge.drivePort, controlPort: bridge.controlPort, token })
      const session = await openSession(drive)
      const rootApdu = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => pendingReply !== null, 'root APDU waiting on Speculos')
      const drivePromise = control.press()
      const rootAns = await rootApdu.answer
      assert.deepEqual(rootAns, { status: 200, text: 'e000' })
      const contApdu = postApdu(drive, session, 'f80100000100')
      const outcome = await drivePromise
      assert.equal(outcome.kind, 'decided')
      assert.deepEqual(await contApdu.answer, { status: 200, text: '9000' })
      assert.equal(holdTaps, 1)
      assert.equal(bridge.queue.exchangeSeq, 1)
    } finally {
      await bridge.close()
      await close(sentinel.server)
      await close(speculos.server)
    }
  })

  it('reports 200 uncertain for Nano both on Review message and approves only on Sign message from device evidence', async () => {
    let page: 'review' | 'approve' | 'result' = 'review'
    let presses = 0
    const pendingApdus: Array<(sw: string) => void> = []
    const nanoApi: SpeculosApi = {
      screen: async () =>
        page === 'review'
          ? [box('Review message', 0, 0, 128, 16)]
          : page === 'approve'
            ? [box('Sign message', 0, 0, 128, 16)]
            : [box('Message signed', 0, 0, 128, 16)],
      screenshot: async () => Buffer.from('png'),
      button: async (btn) => {
        presses += 1
        if (page === 'review' && btn === 'right') {
          page = 'approve'
        } else if (page === 'approve' && btn === 'both') {
          page = 'result'
          pendingApdus.shift()?.('9000')
        }
      },
      finger: async () => {},
    }
    const speculos = await serve((req, res) => {
      req.resume()
      req.on('end', () => {
        pendingApdus.push((sw) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: sw }))
        })
      })
    })
    const sentinel = await serve(fakeSentinel)
    const token = randomBytes(32).toString('hex')
    const bridge = await startBridge({
      target: sentinel.url,
      speculosUrl: speculos.url,
      model: 'nanosp',
      mode: 'manual',
      token,
      shim: '',
      api: nanoApi,
      stepTimeoutMs: 120,
      pollMs: 20,
      log: () => {},
    })
    try {
      const drive = `http://127.0.0.1:${bridge.drivePort}`
      const controlBase = `http://127.0.0.1:${bridge.controlPort}`
      const control = bridgeControl({ pid: 1, drivePort: bridge.drivePort, controlPort: bridge.controlPort, token })
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => pendingApdus.length > 0, 'APDU waiting')

      const rawReview = await raw(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ button: 'both' }),
      })
      assert.equal(rawReview.status, 200)
      const reviewBody = parseWire(rawReview.body)
      assert.equal(reviewBody.kind, 'uncertain')
      assert.equal(reviewBody.tapsSent, 1)
      assert.deepEqual(reviewBody.last, { purpose: 'navigate', ack: 'acked' })
      assert.equal(presses, 1)
      assert.equal(bridge.queue.current() !== null, true)
      assert.equal(bridge.mode(), 'manual')

      assert.equal((await control.press('right')).kind, 'stepped')
      const decided = await control.press('both')
      assert.equal(decided.kind, 'decided')
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
    } finally {
      pendingApdus.shift()?.('6985')
      await bridge.close()
      await close(sentinel.server)
      await close(speculos.server)
    }
  })

  it('handles lost deciding ack with upstream 9000 (with and without takeover), lost ack without proof, and non-decision error SW 6B00', async () => {
    await withPromptingBridge('manual', async ({ device, drive, controlBase, token }) => {
      device.failNextDecideAck = 'deliver'
      device.afterDecisionMode = 'freeze'
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const res = await raw(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(res.status, 200)
      const body = parseWire(res.body)
      assert.equal(body.kind, 'decided')
      assert.deepEqual(body.evidence, { kind: 'apdu', sw: 0x9000 })
      assert.match(body.note ?? '', /tap acknowledgment was lost/)
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
    })

    await withPromptingBridge('manual', async ({ device, drive, controlBase, token }) => {
      device.failNextDecideAck = 'deliver'
      const session1 = await openSession(drive)
      const pending = postApdu(drive, session1, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const hold = device.holdNextDecide()
      const resP = raw(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      await hold.reached
      const session2 = await openSession(drive)
      assert.notEqual(session2, session1)
      hold.release()
      const res = await resP
      assert.equal(res.status, 200)
      const body = parseWire(res.body)
      assert.equal(body.kind, 'decided')
      assert.deepEqual(body.evidence, { kind: 'apdu', sw: 0x9000 })
      assert.match(body.note ?? '', /tap acknowledgment was lost/)
      assert.deepEqual(await pending.answer, { status: 409, text: 'another page now owns the Ledger' })
    })

    await withPromptingBridge(
      'manual',
      async ({ device, drive, controlBase, token }) => {
        device.failNextDecideAck = 'drop'
        const session = await openSession(drive)
        const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt')
        const res = await raw(`${controlBase}/press`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
        })
        assert.equal(res.status, 200)
        const body = parseWire(res.body)
        assert.equal(body.kind, 'uncertain')
        assert.deepEqual(body.last, { purpose: 'decide', ack: 'lost' })
        device.releasePendingApdu('9000')
        assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
      },
      { stepTimeoutMs: 120 },
    )

    await withPromptingBridge('manual', async ({ device, drive, control }) => {
      device.decideSw = '6b00'
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const outcome = await control.press()
      assert.equal(outcome.kind, 'uncertain')
      assert.match(outcome.detail, /0x6b00/)
      assert.deepEqual(await pending.answer, { status: 200, text: '6b00' })
    })
  })

  it('keeps auto mode on idle timeout, unsupported button, and first-read error (409 not-acted, 0 inputs), each followed by real watcher approval', async () => {
    await withPromptingBridge(
      'auto',
      async ({ bridge, device, drive, controlBase, token, control }) => {
        const res = await raw(`${controlBase}/press`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
        })
        assert.equal(res.status, 409)
        assert.equal(parseWire(res.body).kind, 'not-acted')
        assert.equal(device.presses.length, 0)
        assert.equal(bridge.mode(), 'auto')
        assert.equal((await control.status()).mode, 'auto')
        const session = await openSession(drive)
        assert.deepEqual(await postApdu(drive, session, SIGN_MESSAGE_OPCODE).answer, { status: 200, text: '9000' })
        assert.equal(bridge.mode(), 'auto')
      },
      { promptTimeoutMs: 120 },
    )

    await withPromptingBridge('auto', async ({ bridge, device, drive, controlBase, token, control }) => {
      const res = await raw(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ button: 'both' }),
      })
      assert.equal(res.status, 409)
      assert.equal(parseWire(res.body).kind, 'not-acted')
      assert.equal(device.presses.length, 0)
      assert.equal(bridge.mode(), 'auto')
      assert.equal((await control.status()).mode, 'auto')
      const session = await openSession(drive)
      assert.deepEqual(await postApdu(drive, session, SIGN_MESSAGE_OPCODE).answer, { status: 200, text: '9000' })
      assert.equal(bridge.mode(), 'auto')
    })

    await withPromptingBridge('auto', async ({ bridge, device, drive, controlBase, token, control }) => {
      device.failNextScreen = true
      const res = await raw(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(res.status, 409)
      const body = parseWire(res.body)
      assert.equal(body.kind, 'not-acted')
      assert.ok(body.screenshot !== null)
      assert.equal(device.presses.length, 0)
      assert.equal(device.screenshots, 1)
      assert.equal(bridge.mode(), 'auto')
      assert.equal((await control.status()).mode, 'auto')
      const session = await openSession(drive)
      assert.deepEqual(await postApdu(drive, session, SIGN_MESSAGE_OPCODE).answer, { status: 200, text: '9000' })
      assert.equal(bridge.mode(), 'auto')
    })
  })

  it('publishes manual on both views while deciding POST is held, serializes queued B and C without overlap, logs latch once, and returns 200 uncertain on post-nav takeover', async () => {
    let queued = 0
    const logs: string[] = []
    await withPromptingBridge(
      'auto',
      async ({ bridge, device, drive, control }) => {
        const session = await openSession(drive)
        const shotHold = device.holdNextScreenshot()
        const shot = control.screenshot()
        await shotHold.reached
        const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt')
        const decideHold = device.holdNextDecide()
        const beforeAB = queued
        const pA = control.press()
        const pB = control.press()
        await until(() => queued >= beforeAB + 2, 'A and B queued behind held screenshot before first handoff')
        shotHold.release()
        await shot
        await decideHold.reached
        // A is still waiting for its reply, and the bridge has already logged it as received.
        assert.equal(logs.filter((line) => line === 'control /press received, reply pending').length >= 1, true)
        assert.equal(bridge.mode(), 'manual')
        assert.equal((await control.status()).mode, 'manual')
        const pC = control.press()
        await until(() => queued >= beforeAB + 3, 'C queued behind held POST')
        decideHold.release()
        assert.equal((await pA).kind, 'decided')
        assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
        assert.equal((await pB).kind, 'not-acted')
        assert.equal((await pC).kind, 'not-acted')
        assert.equal(device.mostAtOnce, 1)
        assert.equal(bridge.mode(), 'manual')
        assert.equal((await control.status()).mode, 'manual')
        assert.equal(logs.filter((line) => line.includes('turned auto-approve off')).length, 1)
      },
      {
        promptTimeoutMs: 120,
        onDriveQueued: () => {
          queued += 1
        },
        log: (line) => {
          logs.push(line)
        },
      },
    )

    await withPromptingBridge('manual', async ({ device, drive, controlBase, token }) => {
      device.tapMs = 15
      const session1 = await openSession(drive)
      const pending = postApdu(drive, session1, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'next' && holds.length === 0) {
          holds.push(device.holdNextScreen())
        }
      }
      const resP = raw(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      await until(() => holds.length > 0, 'first nav armed hold')
      const [holdSecondRead] = holds
      assert.ok(holdSecondRead !== undefined)
      await holdSecondRead.reached
      const session2 = await openSession(drive)
      assert.notEqual(session2, session1)
      holdSecondRead.release()
      const res = await resP
      assert.equal(res.status, 200)
      const body = parseWire(res.body)
      assert.equal(body.kind, 'uncertain')
      assert.equal(body.tapsSent, 1)
      assert.deepEqual(body.last, { purpose: 'navigate', ack: 'acked' })
      assert.deepEqual(device.presses, ['next'])
      assert.deepEqual(await pending.answer, { status: 409, text: 'another page now owns the Ledger' })
    })
  })

  it('returns HTTP 200 decided when the latch logger throws after the first manual handoff', async () => {
    let latchLogCalls = 0
    await withPromptingBridge(
      'auto',
      async ({ bridge, device, drive, controlBase, token, control }) => {
        const session = await openSession(drive)
        const shotHold = device.holdNextScreenshot()
        const shot = control.screenshot()
        await shotHold.reached
        const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt')
        const pressP = raw(`${controlBase}/press`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
        })
        await until(() => bridge.mode() === 'manual', 'manual press admitted before screenshot release')
        shotHold.release()
        await shot
        const res = await pressP
        assert.equal(res.status, 200)
        const body = parseWire(res.body)
        assert.equal(body.kind, 'decided')
        assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
        assert.equal(bridge.mode(), 'manual')
        assert.equal((await control.status()).mode, 'manual')
        assert.equal(latchLogCalls, 1)
      },
      {
        log: (line) => {
          if (line.includes('turned auto-approve off')) {
            latchLogCalls += 1
            throw new Error('latch logger exploded')
          }
        },
      },
    )
  })

  it('returns decided with ended=null immediately on bridged pressOnce APDU-first proof even with a disallowed landing, with zero extra reads', async () => {
    await withPromptingBridge('manual', async ({ device, drive, control }) => {
      device.afterDecisionMode = 'disallowed'
      device.waitForReplyOnDecide = true
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      assert.equal((await control.press('next')).kind, 'stepped')
      assert.equal((await control.press('next')).kind, 'stepped')
      assert.equal((await control.press('next')).kind, 'stepped')
      const readsBefore = device.screenReads
      const outcome = await control.press('approve')
      assert.equal(outcome.kind, 'decided')
      assert.deepEqual(outcome.evidence, { kind: 'apdu', sw: 0x9000 })
      assert.equal(outcome.ended, null)
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
      assert.equal(device.presses.includes('dismiss'), false)
      assert.equal(device.screenReads, readsBefore + 2)
    })
  })

  it('dismisses Flex result in manual cleanup when the APDU finishes 9000 during the cleanup screen read', async () => {
    await withPromptingBridge('manual', async ({ bridge, device, drive, control }) => {
      device.deferNextApduReply = true
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'Hold to sign') {
          let seenResult = 0
          const origScreen = device.screen.bind(device)
          device.screen = async () => {
            const elements = await origScreen()
            if (elements.some((el) => el.text === 'Message signed')) {
              seenResult += 1
              if (seenResult === 1) {
                holds.push(device.holdNextResult())
              }
            }
            return elements
          }
        }
      }
      const pressP = control.press()
      await until(() => holds.length > 0, 'cleanup result read hold armed')
      const [hold] = holds
      assert.ok(hold !== undefined)
      await hold.reached
      device.releasePendingApdu('9000')
      await until(() => bridge.queue.currentExchange() === null, 'APDU completed during cleanup screen read')
      hold.release()
      const outcome = await pressP
      assert.equal(outcome.kind, 'decided')
      assert.deepEqual(outcome.evidence, { kind: 'screen', text: 'Message signed' })
      assert.equal(outcome.ended?.kind, 'idle')
      assert.equal(outcome.note, undefined)
      assert.equal(device.presses.includes('dismiss'), true)
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
    })
  })

  it('returns uncertain on pressOnce navigation when same-owner ex2 starts during landing read or takeover occurs during unknown settle loop', async () => {
    await withPromptingBridge('manual', async ({ bridge, device, drive, control }) => {
      const session = await openSession(drive)
      const ex1 = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'ex1 prompt shown')
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'next' && holds.length === 0) {
          holds.push(device.holdNextScreen())
        }
      }
      const pressP = control.press('next')
      await until(() => holds.length > 0, 'landing read hold armed')
      const [hold] = holds
      assert.ok(hold !== undefined)
      await hold.reached
      device.releasePendingApdu('9000')
      assert.deepEqual(await ex1.answer, { status: 200, text: '9000' })
      const ex2 = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => bridge.queue.exchangeSeq === 2, 'same-owner ex2 started')
      hold.release()
      const outcome = await pressP
      assert.equal(outcome.kind, 'uncertain')
      assert.equal(outcome.tapsSent, 1)
      assert.deepEqual(outcome.last, { purpose: 'navigate', ack: 'acked' })
      device.releasePendingApdu('6985')
      await ex2.answer
    })

    await withPromptingBridge('manual', async ({ device, drive, control }) => {
      const session1 = await openSession(drive)
      const ex1 = postApdu(drive, session1, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt shown')
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'next') {
          device.unknownNextReads = 1
          const origScreen = device.screen.bind(device)
          let afterNav = 0
          device.screen = async () => {
            afterNav += 1
            if (afterNav === 2) {
              holds.push(device.holdNextScreen())
            }
            return origScreen()
          }
        }
      }
      const pressP = control.press('next')
      await until(() => holds.length > 0, 'second landing read after blank frame armed')
      const [hold] = holds
      assert.ok(hold !== undefined)
      await hold.reached
      const session2 = await openSession(drive)
      assert.notEqual(session2, session1)
      hold.release()
      const outcome = await pressP
      assert.equal(outcome.kind, 'uncertain')
      assert.equal(outcome.tapsSent, 1)
      assert.deepEqual(outcome.last, { purpose: 'navigate', ack: 'acked' })
      assert.deepEqual(await ex1.answer, { status: 409, text: 'another page now owns the Ledger' })
      device.releasePendingApdu('6985')
    })
  })

  it('handles pre-tap and post-tap client abort without extra inputs, and suppresses post-close watcher reject', async () => {
    await withPromptingBridge('auto', async ({ bridge, device, drive, controlBase, token, control }) => {
      const shotHold = device.holdNextScreenshot()
      const heldShot = control.screenshot()
      await shotHold.reached
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'live prompt shown')
      const hold = device.holdNextScreen()
      const req = request(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      })
      req.on('error', () => {})
      const reqClosed = new Promise<void>((done) => {
        req.once('close', done)
      })
      req.end('{}')
      await until(() => bridge.mode() === 'manual', 'manual press admitted')
      shotHold.release()
      await heldShot
      await hold.reached
      req.destroy()
      await reqClosed
      await control.status()
      await control.status()
      hold.release()
      await until(() => bridge.mode() === 'auto', 'auto restored after pre-tap client abort')
      assert.deepEqual(await pending.answer, { status: 200, text: '9000' })
      assert.equal((await control.status()).mode, 'auto')
    })

    await withPromptingBridge('manual', async ({ device, drive, controlBase, token, control }) => {
      device.tapMs = 15
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'next' && holds.length === 0) {
          holds.push(device.holdNextScreen())
        }
      }
      const req = request(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      })
      req.on('error', () => {})
      const reqClosed = new Promise<void>((done) => {
        req.once('close', done)
      })
      req.end('{}')
      await until(() => holds.length > 0, 'first nav tap armed hold')
      const [holdSecond] = holds
      assert.ok(holdSecond !== undefined)
      await holdSecond.reached
      req.destroy()
      await reqClosed
      await control.status()
      await control.status()
      holdSecond.release()
      await control.screenshot()
      assert.deepEqual(device.presses, ['next'])
      device.releasePendingApdu('6985')
      await pending.answer
    })

    {
      const device = new PromptingFlex()
      const speculos = await serve((req, res) => {
        req.resume()
        req.on('end', () => {
          void device.prompt().then((sw) => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ data: sw }))
          })
        })
      })
      const sentinel = await serve(fakeSentinel)
      const token = randomBytes(32).toString('hex')
      const bridge = await startBridge({
        target: sentinel.url,
        speculosUrl: speculos.url,
        model: 'flex',
        mode: 'manual',
        token,
        shim: '',
        api: device,
        pollMs: 15,
        log: () => {},
      })
      try {
        const session = await openSession(`http://127.0.0.1:${bridge.drivePort}`)
        const pending = postApdu(`http://127.0.0.1:${bridge.drivePort}`, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt shown before close')
        await bridge.close()
        await wait(80)
        assert.deepEqual(device.presses, [])
        const ans = await pending.answer
        assert.ok(ans.status === 409 || ans.status === 0, `unexpected status ${ans.status}`)
      } finally {
        device.releasePendingApdu('6985')
        await close(sentinel.server)
        await close(speculos.server)
      }
    }
  })

  it('settles an acked navigation tap through delayed and blank redraw frames after client abort, and aborts immediately on detach', async () => {
    await withPromptingBridge('manual', async ({ device, drive, controlBase, token, control }) => {
      device.tapMs = 15
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const origScreen = device.screen.bind(device)
      const holds: ResultHold[] = []
      let postTapReads = 0
      let landed = false
      device.onPress = (label) => {
        if (label === 'next' && holds.length === 0) {
          holds.push(device.holdNextScreen())
          device.screen = async () => {
            postTapReads += 1
            if (postTapReads === 1) {
              await origScreen()
              return MESSAGE_PAGES[0] ?? []
            }
            if (postTapReads === 2) {
              return []
            }
            landed = true
            device.screen = origScreen
            return origScreen()
          }
        }
      }
      const req = request(`${controlBase}/press`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      })
      req.on('error', () => {})
      const reqClosed = new Promise<void>((done) => {
        req.once('close', done)
      })
      req.end('{}')
      await until(() => holds.length > 0, 'first nav tap armed delayed redraw')
      const [hold] = holds
      assert.ok(hold !== undefined)
      await hold.reached
      req.destroy()
      await reqClosed
      await control.status()
      await control.status()
      hold.release()
      await control.screenshot()
      assert.equal(landed, true)
      assert.deepEqual(
        (await device.screen()).map((e) => e.text),
        ['Path', "84'/0'/0'/0/0", 'Reject'],
      )
      assert.deepEqual(device.presses, ['next'])
      assert.equal(device.screenshots, 1)
      device.releasePendingApdu('6985')
      await pending.answer
    })

    let queuedDrives = 0
    await withPromptingBridge(
      'manual',
      async ({ bridge, device, drive, controlBase, token, control }) => {
        device.tapMs = 15
        const session = await openSession(drive)
        const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt')
        const origScreen = device.screen.bind(device)
        const origScreenshot = device.screenshot.bind(device)
        const holds: ResultHold[] = []
        let hold2: ResultHold | null = null
        let frozen = false
        let postTapReads = 0
        let readsAtBarrier = -1
        let pressesAtBarrier: string[] = []
        device.onPress = (label) => {
          if (label === 'next' && holds.length === 0) {
            holds.push(device.holdNextScreen())
            frozen = true
            device.screen = async () => {
              if (frozen) {
                postTapReads += 1
                await origScreen()
                return MESSAGE_PAGES[0] ?? []
              }
              return origScreen()
            }
          }
        }
        const req = request(`${controlBase}/press`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        })
        req.on('error', () => {})
        const reqClosed = new Promise<void>((done) => {
          req.once('close', done)
        })
        req.end('{}')
        try {
          await until(() => holds.length > 0, 'nav tap armed frozen redraw')
          const [hold1] = holds
          assert.ok(hold1 !== undefined)
          await hold1.reached
          req.destroy()
          await reqClosed
          await control.status()
          await control.status()
          hold2 = device.holdNextScreen()
          hold1.release()
          await hold2.reached
          device.screenshot = async () => {
            readsAtBarrier = postTapReads
            pressesAtBarrier = [...device.presses]
            frozen = false
            device.screen = origScreen
            device.screenshot = origScreenshot
            return origScreenshot()
          }
          const shotP = control.screenshot()
          await until(() => queuedDrives >= 2, 'screenshot queued behind manual press')
          await control.disconnect()
          hold2.release()
          await shotP
        } finally {
          holds[0]?.release()
          hold2?.release()
        }
        assert.equal(readsAtBarrier, 2)
        assert.deepEqual(pressesAtBarrier, ['next'])
        assert.equal(device.screenshots, 1)
        assert.deepEqual(await pending.answer, { status: 409, text: 'the Ledger was disconnected' })
        await until(() => device.presses.includes('Yes, reject'), 'watcher rejects after detach')
        assert.equal(device.presses.filter((p) => p === 'next').length, 1)
        assert.equal(bridge.queue.quarantineStatus(), null)
      },
      {
        stepTimeoutMs: 60_000,
        onDriveQueued: () => {
          queuedDrives += 1
        },
      },
    )
  })

  it('skips stale abandoned-reject dismissal across detach/replug (gen 2->3) and does not quarantine when replug cancels a pre-decision watcher read', async () => {
    await withPromptingBridge('manual', async ({ bridge, device, drive, control }) => {
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const holdResult = device.holdNextResult()
      await control.disconnect()
      assert.deepEqual(await pending.answer, { status: 409, text: 'the Ledger was disconnected' })
      await holdResult.reached
      const pressesBeforeReplug = device.presses.length
      assert.equal((await control.fault('ok')).generation, 3)
      holdResult.release()
      await control.screenshot()
      assert.equal(device.presses.length, pressesBeforeReplug)
      assert.equal(device.presses.includes('dismiss'), false)
      assert.equal(bridge.queue.quarantineStatus(), null)
    })

    await withPromptingBridge('manual', async ({ bridge, device, drive, control }) => {
      const session = await openSession(drive)
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => device.shown(), 'prompt')
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'Reject' && holds.length === 0) {
          holds.push(device.holdNextScreen())
        }
      }
      await control.disconnect()
      assert.deepEqual(await pending.answer, { status: 409, text: 'the Ledger was disconnected' })
      await until(() => holds.length > 0, 'abandoned watcher tapped Reject')
      const [hold] = holds
      assert.ok(hold !== undefined)
      await hold.reached
      const replugged = await control.fault('ok')
      assert.equal(replugged.generation, 3)
      assert.equal(replugged.attached, true)
      hold.release()
      await control.screenshot()
      assert.equal(bridge.queue.quarantineStatus(), null)
      const status = await control.status()
      assert.equal(status.attached, true)
      assert.equal(status.generation, 3)
      device.releasePendingApdu('6985')
    })
  })

  it('stops manual observation immediately with zero extra reads when the page aborts its APDU without a terminal reply', async () => {
    await withPromptingBridge(
      'manual',
      async ({ bridge, device, drive, control }) => {
        device.failNextDecideAck = 'drop'
        const session = await openSession(drive)
        const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt')
        const holdDecide = device.holdNextDecide()
        const pressP = control.press()
        await holdDecide.reached
        pending.drop()
        await until(() => bridge.queue.current()?.aborted === true, 'APDU aborted')
        const shotsBeforeRelease = device.screenshots
        const holdScreen = device.holdNextScreen()
        try {
          holdDecide.release()
          const outcome = await pressP
          assert.equal(outcome.kind, 'uncertain')
          assert.equal(outcome.detail, 'the prompt is no longer owned by its page before decision was confirmed')
          assert.equal(outcome.screenshot, null)
          assert.equal(device.screenshots, shotsBeforeRelease)
        } finally {
          holdScreen.release()
        }
        await until(() => device.presses.includes('Yes, reject'), 'watcher rejects abandoned prompt')
        assert.equal(bridge.queue.quarantineStatus(), null)
      },
      { stepTimeoutMs: 5_000 },
    )
  })

  it('compatibility controls: manual lost-ack then page abort yields one watcher reject (6985, no quarantine), and queued manual reject during watcher final read wins', async () => {
    await withPromptingBridge(
      'manual',
      async ({ bridge, device, drive, control }) => {
        device.failNextDecideAck = 'drop'
        const session = await openSession(drive)
        const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
        await until(() => device.shown(), 'prompt')
        const ex = bridge.queue.currentExchange()
        const res = await control.press()
        assert.equal(res.kind, 'uncertain')
        pending.drop()
        await until(() => ex?.reply !== null, 'watcher rejects abandoned prompt with 6985')
        await control.screenshot()
        assert.deepEqual(ex?.reply, { sw: 0x6985 })
        assert.equal(device.presses.filter((p) => p === 'Yes, reject').length, 1)
        assert.equal(bridge.queue.quarantineStatus(), null)
      },
      { stepTimeoutMs: 120 },
    )

    await withPromptingBridge('auto', async ({ bridge, device, drive, control }) => {
      device.tapMs = 15
      const session = await openSession(drive)
      const holds: ResultHold[] = []
      device.onPress = (label) => {
        if (label === 'next' && holds.length === 0) {
          holds.push(device.holdNextScreen())
        }
      }
      const pending = postApdu(drive, session, SIGN_MESSAGE_OPCODE)
      await until(() => holds.length > 0, 'watcher navigated to final screen')
      const [holdFinalRead] = holds
      assert.ok(holdFinalRead !== undefined)
      await holdFinalRead.reached
      const manualReject = control.reject()
      await until(() => bridge.mode() === 'manual', 'manual reject admitted')
      holdFinalRead.release()
      const rejected = await manualReject
      assert.equal(rejected.kind, 'decided')
      assert.deepEqual(await pending.answer, { status: 200, text: '6985' })
      assert.equal(device.presses.includes('Hold to sign'), false)
    })
  })
})

describe.concurrent('stopRecordedGroups', { timeout: 30_000 }, () => {
  it('reports a recorded group that is still running after its stop, and confirms gone once stopped', async () => {
    const log = openSync('/dev/null', 'w')
    const child = startGroup('sleep', ['60'], { cwd: REPO_ROOT, env: ChildEnv.with(), log })
    closeSync(log)
    const recorded = { name: 'ledger-bridge', pid: child.pid ?? 0, startedAt: processStartTime(child.pid ?? 0) ?? '' }
    const exited = new Promise<void>((done) => {
      child.on('exit', () => {
        done()
      })
    })
    try {
      const stillAlive = await stopRecordedGroups([recorded, recorded], async () => ({ state: 'stopped' }))
      assert.deepEqual(stillAlive.gone, [])
      assert.deepEqual(
        stillAlive.unresolved.map((u) => u.recorded),
        [recorded],
      )
      const stopped = await stopRecordedGroups([recorded])
      assert.deepEqual(stopped, { gone: [recorded], unresolved: [] })
      await exited
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        if (recorded.startedAt !== '') {
          await stopProcess(recorded)
        } else {
          child.kill('SIGKILL')
        }
        await exited
      }
    }
  })

  it('prunes stopped ledger-bridge rows across two stop/start cycles and keeps sentinel', async () => {
    await withDaemonRun(async (paths, target) => {
      writeJson(paths.stateFile, minimalRunState(paths.runId, target))
      writeJson(paths.processesFile, [{ name: 'sentinel', pid: 999_999, startedAt: 'never' }])
      for (let cycle = 0; cycle < 2; cycle += 1) {
        const bridge = (
          await launchBridge(paths, { mode: 'manual', target, model: 'flex', speculosUrl: 'http://127.0.0.1:9' })
        ).expect(`bridge cycle ${cycle} starts`)
        const stop = runCommandResult(
          join(REPO_ROOT, HELPER),
          ['emulator', 'stop', '--device', 'ledger', '--run', paths.runId],
          { cwd: REPO_ROOT, env: ChildEnv.with(), timeoutMs: 30_000 },
        )
        assert.equal(stop.status, 0, `${stop.stdout}${stop.stderr}`)
        assert.doesNotMatch(stop.stdout, /not running/)
        assert.match(stop.stdout, new RegExp(`ledger-bridge: stopped PID ${bridge.pid}`))
        assert.deepEqual(readProcessesFile(paths), {
          status: 'ok',
          value: [{ name: 'sentinel', pid: 999_999, startedAt: 'never' }],
        })
      }
    })
  })
})

describe.concurrent('bridgeModeNow', { timeout: 20_000 }, () => {
  it('sends the token only to a control port held by the bridge, as evidence and launch read the mode', async () => {
    const paths = runPaths(`mode-${Math.random().toString(36).slice(2, 10)}`)
    mkdirSync(paths.runDir, { recursive: true })
    const seen: Array<string | undefined> = []
    const impostor = await serve((req, res) => {
      seen.push(req.headers.authorization)
      res.end('{}')
    })
    try {
      const port = boundPort(impostor.server.address())
      // This worker holds the port, but it is not its own process group's leader, so it is not the bridge.
      const bridge = {
        name: 'ledger-bridge',
        pid: process.pid,
        startedAt: 'x',
        port,
        url: impostor.url,
        controlPort: port,
        mode: 'manual' as const,
      }
      writeJson(bridgeRecordFile(paths), {
        pid: process.pid,
        drivePort: port,
        controlPort: port,
        token: 'c'.repeat(64),
      })
      assert.deepEqual(await bridgeModeNow(paths, bridge), {
        problem: `control port ${port} is not held by the bridge (PID ${process.pid})`,
      })
      assert.deepEqual(seen, [])

      // A real bridge in this worker's group, recorded under the group's leader, answers with its mode.
      await withBridge(async (real, { token }) => {
        const leader = processGroup(process.pid) ?? 0
        writeJson(bridgeRecordFile(paths), {
          pid: leader,
          drivePort: real.drivePort,
          controlPort: real.controlPort,
          token,
        })
        const owned = { ...bridge, pid: leader, port: real.drivePort, controlPort: real.controlPort }
        assert.deepEqual(await bridgeModeNow(paths, owned, 15_000), { mode: 'manual' })
      })
    } finally {
      await close(impostor.server)
      rmSync(paths.runDir, { recursive: true, force: true })
    }
  })
})
