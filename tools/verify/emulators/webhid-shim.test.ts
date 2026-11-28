import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import TransportWebHID from '@ledgerhq/hw-transport-webhid'
import createHIDframing from '@ledgerhq/hw-transport-webhid/lib/hid-framing'
import { describe, it } from 'vitest'
import { bundleShim } from './ledger-bridge'
import {
  ApduAssembler,
  LEDGER_VENDOR_ID,
  SHIM_ROUTE,
  ShimConnectionEvent,
  type ShimDevice,
  type ShimHid,
  type ShimInputReport,
  type ShimScope,
  installWebHidShim,
  responseFrames,
} from './webhid-shim'

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const frameOf = (event: Event): Buffer => {
  assert.ok('data' in event && event.data instanceof DataView)
  return Buffer.from(event.data.buffer)
}
const urlOf = (input: RequestInfo | URL): string => (input instanceof Request ? input.url : input.toString())

interface FakeBridge {
  fetch: typeof fetch
  sent: URLSearchParams[]
}

/** A bridge double: answers each APDU with `answer`, or with `status` when set, and logs what the shim sent. */
function fakeBridge(answer: string, status = 200): FakeBridge {
  const sent: URLSearchParams[] = []
  const fake = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input)
    if (url === `${SHIM_ROUTE}/session` && init?.method === 'POST') {
      return new Response('session=s1&generation=1')
    }
    if (url === `${SHIM_ROUTE}/session`) {
      return new Response('attached=1&model=flex&productId=28689&productName=Ledger+Flex')
    }
    if (url === `${SHIM_ROUTE}/apdu`) {
      sent.push(init?.body instanceof URLSearchParams ? init.body : new URLSearchParams())
      return new Response(answer, { status })
    }
    return new Response('not found', { status: 404 })
  }
  return { fetch: fake, sent }
}

/** The shim a fresh page installs. */
function install(scope: ShimScope): ShimHid {
  const hid = installWebHidShim(scope)
  assert.ok(hid !== null)
  return hid
}

async function shimDevice(scope: ShimScope): Promise<ShimDevice> {
  const [device] = await install(scope).requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
  assert.ok(device !== undefined)
  await device.open()
  return device
}

/** Ledger's HID framing for one APDU on `channel`, as DMK writes it: the same layout as LedgerJS, written out by hand. */
function dmkFrames(channel: number, apdu: Uint8Array): Array<Uint8Array<ArrayBuffer>> {
  const payload = Buffer.concat([Buffer.from([apdu.length >> 8, apdu.length & 0xff]), apdu])
  const frames: Array<Uint8Array<ArrayBuffer>> = []
  for (let offset = 0, seq = 0; offset < payload.length; offset += 59, seq += 1) {
    const frame = new Uint8Array(64)
    frame.set([channel >> 8, channel & 0xff, 0x05, seq >> 8, seq & 0xff])
    frame.set(payload.subarray(offset, offset + 59), 5)
    frames.push(frame)
  }
  return frames
}

/** Where a test's EventSource double hands the test its way to send the bridge's events. */
interface StateStream {
  send?: (data: string) => void
}

const GET_VERSION = Uint8Array.from([0xb0, 0x01, 0x00, 0x00, 0x00])

/** A storage double that survives a reload, as localStorage does. */
function storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const store = new Map<string, string>()
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value)
    },
    removeItem: (key) => {
      store.delete(key)
    },
  }
}

describe('WebHID shim framing', { timeout: 15_000 }, () => {
  // Channels (LEDGER-DMK.md and @ledgerhq/hw-transport-webhid 6.36): older LedgerJS framing used a fixed 0x0101; LedgerJS
  // now, and DMK, pick a random one. Listeners: LedgerJS uses addEventListener, DMK sets oninputreport.
  it('answers the fixed 0x0101 channel of older LedgerJS framing through oninputreport, as DMK listens', async () => {
    const bridge = fakeBridge('01059000')
    const device = await shimDevice({ navigator: {}, fetch: bridge.fetch })
    const reports: Buffer[] = []
    device.oninputreport = (event: ShimInputReport) => {
      reports.push(frameOf(event))
    }
    for (const frame of dmkFrames(0x0101, GET_VERSION)) {
      await device.sendReport(0, frame)
    }
    const [sent] = bridge.sent
    assert.ok(sent !== undefined)
    assert.equal(sent.get('channel'), String(0x0101))
    assert.equal(sent.get('apdu'), hex(GET_VERSION))
    assert.equal(reports.length, 1)
    const frame = reports[0] ?? Buffer.alloc(0)
    assert.equal(frame.length, 64)
    assert.equal(hex(frame.subarray(0, 9)), '010105000000040105')
    assert.equal(hex(frame.subarray(9, 11)), '9000')
  })

  it('answers a random channel, as LedgerJS and DMK pick, to addEventListener (LedgerJS) and oninputreport (DMK) alike', async () => {
    const channel = 0xbeef
    const framing = createHIDframing(channel, 64)
    const bridge = fakeBridge('9000')
    const device = await shimDevice({ navigator: {}, fetch: bridge.fetch })
    const viaListener: Buffer[] = []
    const viaHandler: Buffer[] = []
    device.addEventListener('inputreport', (event) => {
      viaListener.push(frameOf(event))
    })
    device.oninputreport = (event: ShimInputReport) => {
      viaHandler.push(Buffer.from(event.data.buffer))
    }
    for (const block of framing.makeBlocks(Buffer.from(GET_VERSION))) {
      await device.sendReport(0, block)
    }
    assert.equal(bridge.sent[0]?.get('channel'), String(channel))
    assert.deepEqual(viaListener, viaHandler)
    const acc = viaHandler.reduce<ReturnType<typeof framing.reduceResponse>>(
      (sum, chunk) => framing.reduceResponse(sum, chunk),
      null,
    )
    assert.equal(framing.getReducedResult(acc)?.toString('hex'), '9000')
  })

  it('splits a 113-byte answer over two frames the LedgerJS framer joins back', async () => {
    const answer = Buffer.alloc(113, 0xab)
    answer.writeUInt16BE(0x9000, 111)
    const channel = 0x1234
    const framing = createHIDframing(channel, 64)
    // A long APDU too, so the shim joins the host's frames before sending.
    const long = Buffer.alloc(150, 0x11)
    const bridge = fakeBridge(answer.toString('hex'))
    const device = await shimDevice({ navigator: {}, fetch: bridge.fetch })
    const frames: Buffer[] = []
    device.oninputreport = (event: ShimInputReport) => {
      frames.push(Buffer.from(event.data.buffer))
    }
    for (const block of framing.makeBlocks(long)) {
      await device.sendReport(0, block)
    }
    assert.equal(bridge.sent.length, 1)
    assert.equal(bridge.sent[0]?.get('apdu'), long.toString('hex'))
    assert.deepEqual(
      frames.map((frame) => [frame.length, frame.readUInt16BE(0), frame.readUInt16BE(3)]),
      [
        [64, channel, 0],
        [64, channel, 1],
      ],
    )
    const acc = frames.reduce<ReturnType<typeof framing.reduceResponse>>(
      (sum, chunk) => framing.reduceResponse(sum, chunk),
      null,
    )
    assert.equal(framing.getReducedResult(acc)?.toString('hex'), answer.toString('hex'))
    assert.deepEqual(
      responseFrames(channel, answer).map((frame) => hex(frame)),
      frames.map((frame) => hex(frame)),
    )
  })

  it('refuses a continuation frame on another channel instead of mixing two APDUs', () => {
    const assembler = new ApduAssembler()
    const [first, second] = dmkFrames(0x0101, new Uint8Array(100))
    assert.ok(first !== undefined && second !== undefined)
    assert.equal(assembler.push(first), null)
    const stray = second.slice()
    stray.set([0x02, 0x02], 0)
    assert.throws(() => assembler.push(stray), /HID frame 1 on channel 514 does not continue/)
    // After the refusal it starts over cleanly.
    assert.equal(assembler.push(first), null)
    assert.equal(assembler.push(second)?.apdu.length, 100)
  })

  it('rejects sendReport with a NetworkError naming the write when the bridge refuses a stale page', async () => {
    const bridge = fakeBridge('another page now owns the Ledger', 409)
    const device = await shimDevice({ navigator: {}, fetch: bridge.fetch })
    const [frame] = dmkFrames(0x0101, GET_VERSION)
    assert.ok(frame !== undefined)
    await assert.rejects(device.sendReport(0, frame), { name: 'NetworkError', message: /write/ })
  })

  it('rejects sendReport with a NetworkError naming the write when the bridge cannot be reached', async () => {
    const unreachable: typeof fetch = async (input, init) =>
      urlOf(input).endsWith('/apdu')
        ? Promise.reject(new TypeError('Failed to fetch'))
        : fakeBridge('').fetch(input, init)
    const device = await shimDevice({ navigator: {}, fetch: unreachable })
    const [frame] = dmkFrames(0x0101, GET_VERSION)
    assert.ok(frame !== undefined)
    await assert.rejects(device.sendReport(0, frame), (error: Error) => {
      assert.ok(error instanceof DOMException)
      return error.name === 'NetworkError' && error.message.includes('write')
    })
  })

  it('turns the bridge saying the Ledger is gone into an HID disconnect for an open device', async () => {
    // An EventSource double: the test sends the bridge's `state` events through it.
    const stream: StateStream = {}
    class FakeEventSource extends EventTarget {
      public constructor(_url: string) {
        super()
        stream.send = (data: string): void => {
          this.dispatchEvent(new MessageEvent('state', { data }))
        }
      }
    }
    const navigator = {}
    const hid = install({
      navigator,
      fetch: fakeBridge('9000').fetch,
      EventSource: FakeEventSource,
    })
    const [device] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
    assert.ok(device !== undefined)
    await device.open()
    const disconnects: Array<{ type: string; device: unknown }> = []
    hid.addEventListener('disconnect', (event) => {
      disconnects.push({ type: event.type, device: 'device' in event ? event.device : null })
    })
    let handler = 0
    hid.ondisconnect = () => {
      handler += 1
    }
    const emit = stream.send
    assert.ok(emit !== undefined)
    // The same generation, still attached: nothing happens.
    emit('generation=1&attached=1')
    assert.deepEqual(disconnects, [])
    emit('generation=2&attached=0')
    assert.deepEqual(disconnects, [{ type: 'disconnect', device }])
    assert.equal(handler, 1)
    assert.equal(device.opened, false)
    await assert.rejects(device.sendReport(0, new Uint8Array(64)), { name: 'InvalidStateError' })
  })

  it('lists the device after a grant, keeps it over a reload through storage, and needs no user activation', async () => {
    const localStorage = storage()
    const bridge = fakeBridge('9000')
    const hid = install({ navigator: {}, fetch: bridge.fetch, localStorage })
    assert.deepEqual(await hid.getDevices(), [])
    // No navigator.userActivation anywhere in this scope: the chooser still answers.
    const [device] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
    assert.equal(device?.productId, 0x7011)
    assert.deepEqual(await hid.requestDevice({ filters: [{ vendorId: 0x1209 }] }), [])
    const reloaded = install({ navigator: {}, fetch: bridge.fetch, localStorage })
    assert.equal((await reloaded.getDevices()).length, 1)
  })

  it('evicts an unopened cached device on lose(), refuses to reopen a lost device, and drops grant on forget()', async () => {
    const localStorage = storage()
    let attached = true
    let gen = 1
    const fetchFake: typeof fetch = async (input, init) => {
      const url = urlOf(input)
      if (url === `${SHIM_ROUTE}/session` && init?.method === 'POST') {
        const sentGen = init.body instanceof URLSearchParams ? init.body.get('generation') : null
        if (!attached || (sentGen !== null && sentGen !== String(gen))) {
          return new Response('generation mismatch', { status: 409 })
        }
        return new Response(`session=s${gen}&generation=${gen}`)
      }
      if (url === `${SHIM_ROUTE}/session`) {
        return new Response(
          `attached=${attached ? '1' : '0'}&model=flex&productId=28689&productName=Ledger+Flex&generation=${gen}`,
        )
      }
      return new Response('9000')
    }
    const hid = install({ navigator: {}, fetch: fetchFake, localStorage })
    const disconnects: ShimDevice[] = []
    hid.addEventListener('disconnect', (e) => {
      if (e instanceof ShimConnectionEvent) {
        disconnects.push(e.device)
      }
    })
    const connects: ShimDevice[] = []
    hid.addEventListener('connect', (e) => {
      if (e instanceof ShimConnectionEvent) {
        connects.push(e.device)
      }
    })
    const [first] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
    assert.ok(first !== undefined)
    attached = false
    gen = 2
    hid.lose()
    hid.lose()
    assert.deepEqual(disconnects, [first])
    assert.equal(hid.currentDevice(), null)
    await assert.rejects(first.open(), { name: 'NetworkError' })
    assert.deepEqual(await hid.getDevices(), [])

    attached = true
    gen = 3
    const [replugged] = await hid.getDevices()
    assert.ok(replugged !== undefined && replugged !== first)
    await replugged.open()
    assert.equal(replugged.opened, true)
    await assert.rejects(first.open(), { name: 'NetworkError' })

    await replugged.close()
    await replugged.forget()
    assert.equal(hid.currentDevice(), null)
    assert.deepEqual(await hid.getDevices(), [])
    await assert.rejects(replugged.open(), { name: 'NetworkError' })
    assert.equal(replugged.opened, false)
    assert.deepEqual(connects, [])
  })

  it('invalidates a held open() when forget() runs mid-flight and recovers from a transient open failure on the same generation', async () => {
    let failSessionPost: 'ok' | 'http-503' | 'body-error' | 'held' = 'held'
    let failSessionGet = false
    let releaseHeldPost = (): void => {}
    let notifyPostEntered = (): void => {}
    const postEntered = new Promise<void>((done) => {
      notifyPostEntered = done
    })
    let postCount = 0
    const fetchFake: typeof fetch = async (input, init) => {
      const url = urlOf(input)
      if (url === `${SHIM_ROUTE}/session` && init?.method === 'POST') {
        postCount += 1
        if (failSessionPost === 'http-503') {
          return new Response('unavailable', { status: 503 })
        }
        if (failSessionPost === 'body-error') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new TypeError('network body dropped'))
            },
          })
          return new Response(stream, { status: 200 })
        }
        if (failSessionPost === 'held') {
          notifyPostEntered()
          return new Promise<Response>((done) => {
            releaseHeldPost = () => {
              done(new Response('session=s-held&generation=1'))
            }
          })
        }
        return new Response(`session=s${postCount}&generation=1`)
      }
      if (url === `${SHIM_ROUTE}/session`) {
        if (failSessionGet) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new TypeError('session get body dropped'))
            },
          })
          return new Response(stream, { status: 200 })
        }
        return new Response('attached=1&model=flex&productId=28689&productName=Ledger+Flex&generation=1')
      }
      return new Response('', { status: 404 })
    }
    const hid = install({ navigator: {}, fetch: fetchFake, localStorage: storage() })
    let connectEvents = 0
    hid.addEventListener('connect', () => {
      connectEvents += 1
    })

    const [first] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
    assert.ok(first !== undefined)
    const heldOpen = first.open()
    await postEntered
    await first.forget()
    releaseHeldPost()
    await assert.rejects(heldOpen, { name: 'NetworkError' })
    assert.equal(first.opened, false)
    assert.deepEqual(await hid.getDevices(), [])

    failSessionPost = 'http-503'
    const [second] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
    assert.ok(second !== undefined && second !== first)
    await assert.rejects(second.open(), { name: 'NetworkError' })
    assert.equal(second.opened, false)

    failSessionPost = 'body-error'
    const [third] = await hid.getDevices()
    assert.ok(third !== undefined && third !== second)
    await assert.rejects(third.open(), { name: 'NetworkError' })
    assert.equal(third.opened, false)

    failSessionPost = 'ok'
    const [fourth] = await hid.getDevices()
    assert.ok(fourth !== undefined && fourth !== third)
    await fourth.open()
    assert.equal(fourth.opened, true)

    failSessionGet = true
    assert.deepEqual(await hid.getDevices(), [])
    assert.deepEqual(await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] }), [])
    assert.equal(fourth.opened, false)
    assert.equal(connectEvents, 0)
  })

  it('aborts a held /apdu response body on lose() with write NetworkError and emits zero stale frames', async () => {
    let resolveBody = (): void => {}
    let streamAborted = false
    let notifyStreamStarted = (): void => {}
    const streamStarted = new Promise<void>((done) => {
      notifyStreamStarted = done
    })
    const fetchFake: typeof fetch = async (input, init) => {
      const url = urlOf(input)
      if (url === `${SHIM_ROUTE}/session` && init?.method === 'POST') {
        return new Response('session=s1&generation=1')
      }
      if (url === `${SHIM_ROUTE}/session`) {
        return new Response('attached=1&model=flex&productId=28689&productName=Ledger+Flex&generation=1')
      }
      if (url === `${SHIM_ROUTE}/apdu`) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              streamAborted = true
              controller.error(new DOMException('Aborted', 'AbortError'))
            })
            resolveBody = () => {
              if (!streamAborted) {
                controller.enqueue(new TextEncoder().encode('9000'))
                controller.close()
              }
            }
            notifyStreamStarted()
          },
        })
        return new Response(stream, { status: 200 })
      }
      return new Response('', { status: 404 })
    }
    const hid = install({ navigator: {}, fetch: fetchFake })
    const [device] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
    assert.ok(device !== undefined)
    await device.open()
    let reports = 0
    device.oninputreport = () => {
      reports += 1
    }
    const [frame] = dmkFrames(0x0101, GET_VERSION)
    assert.ok(frame !== undefined)
    const write = device.sendReport(0, frame)
    await streamStarted
    hid.lose()
    await assert.rejects(write, { name: 'NetworkError', message: /write/ })
    assert.equal(streamAborted, true)
    resolveBody()
    assert.equal(reports, 0)
  })

  it('integrates with real TransportWebHID.create(): disconnect mid-exchange rejects with zero read() calls and replug recovers', async () => {
    let attached = true
    let gen = 1
    let releaseApdu = (): void => {}
    let notifyApduEntered = (): void => {}
    const apduEntered = new Promise<void>((done) => {
      notifyApduEntered = done
    })
    const fetchFake: typeof fetch = async (input, init) => {
      const url = urlOf(input)
      if (url === `${SHIM_ROUTE}/session` && init?.method === 'POST') {
        return attached ? new Response(`session=s${gen}&generation=${gen}`) : new Response('gone', { status: 409 })
      }
      if (url === `${SHIM_ROUTE}/session`) {
        return new Response(
          `attached=${attached ? '1' : '0'}&model=flex&productId=28689&productName=Ledger+Flex&generation=${gen}`,
        )
      }
      if (url === `${SHIM_ROUTE}/apdu`) {
        if (gen === 1) {
          notifyApduEntered()
          return new Promise<Response>((done, fail) => {
            init?.signal?.addEventListener('abort', () => {
              fail(new DOMException('Aborted', 'AbortError'))
            })
            releaseApdu = () => {
              done(new Response('gone', { status: 409 }))
            }
          })
        }
        return new Response('9000')
      }
      return new Response('', { status: 404 })
    }
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const fakeNav = {}
    const fakeWin = { navigator: fakeNav }
    Object.defineProperty(globalThis, 'navigator', { value: fakeNav, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true, writable: true })
    try {
      const hid = install({ navigator: fakeNav, fetch: fetchFake, localStorage: storage() })
      const transport = await TransportWebHID.create()
      assert.ok(transport instanceof TransportWebHID)
      let transportDisconnects = 0
      transport.on('disconnect', () => {
        transportDisconnects += 1
      })
      let readCalls = 0
      const origRead = transport.read.bind(transport)
      transport.read = async () => {
        readCalls += 1
        return origRead()
      }
      const exchange = transport.exchange(Buffer.from(GET_VERSION))
      await apduEntered
      attached = false
      gen = 2
      hid.lose()
      releaseApdu()
      await assert.rejects(exchange, { name: 'DisconnectedDeviceDuringOperation' })
      assert.equal(readCalls, 0)
      assert.equal(transportDisconnects, 1)

      attached = true
      gen = 3
      const transport2 = await TransportWebHID.create()
      assert.ok(transport2 instanceof TransportWebHID)
      assert.notEqual(transport2.device, transport.device)
      const ok = await transport2.exchange(Buffer.from(GET_VERSION))
      assert.equal(ok.toString('hex'), '9000')
    } finally {
      if (prevNavigator !== undefined) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator)
      } else {
        Reflect.deleteProperty(globalThis, 'navigator')
      }
      if (prevWindow !== undefined) {
        Object.defineProperty(globalThis, 'window', prevWindow)
      } else {
        Reflect.deleteProperty(globalThis, 'window')
      }
    }
  })
})

/** Runs in the page realm: picks the Ledger, opens it, sends GET VERSION on 0x0101, and resolves with the answer. */
const EXCHANGE = `(async () => {
  const [device] = await navigator.hid.requestDevice({ filters: [{ vendorId: 0x2c97 }] })
  await device.open()
  let answer = null
  device.oninputreport = (event) => { answer = new Uint8Array(event.data.buffer) }
  const frame = new Uint8Array(64)
  frame.set([0x01, 0x01, 0x05, 0x00, 0x00, 0x00, 0x05, 0xb0, 0x01, 0x00, 0x00, 0x00])
  await device.sendReport(0, frame)
  return Array.from(answer.subarray(0, 9), (b) => b.toString(16).padStart(2, '0')).join('')
})()`

describe('WebHID shim bundle', { timeout: 30_000 }, () => {
  it('runs in a bare browser-like realm with no Node or tsx helpers, and drives an APDU', async () => {
    const code = await bundleShim()
    assert.doesNotMatch(code, /\brequire\(|\bprocess\.|__dirname|import\.meta|__name\(/)
    const bridge = fakeBridge('9000')
    // Only what a page has: no require, process, Buffer or module.
    const page = {
      navigator: {},
      fetch: bridge.fetch,
      AbortController,
      Event,
      EventTarget,
      DOMException,
      URLSearchParams,
    }
    runInNewContext(code, page, { filename: 'webhid-shim.js' })
    assert.ok('hid' in page.navigator)
    const { hid } = page.navigator
    assert.notEqual(hid, undefined)
    const answer: unknown = await Promise.resolve(runInNewContext(EXCHANGE, page))
    assert.equal(answer, '010105000000029000')
    assert.equal(bridge.sent[0]?.get('apdu'), hex(GET_VERSION))
    // A second run of the same script in the page leaves the first shim in place.
    runInNewContext(code, page)
    assert.equal(page.navigator.hid, hid)
  })
})
