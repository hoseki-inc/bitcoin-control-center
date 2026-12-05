import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result'
import { encodeHwAppBtcSignature } from '@hoseki/packages/ui/wallet-ui/ledger/ledger-utils'
import LedgerBtcApp from '@ledgerhq/hw-app-btc'
import { pathStringToArray } from '@ledgerhq/hw-app-btc/lib/bip32'
import { AppClient } from '@ledgerhq/hw-app-btc/lib/newops/appClient'
import Transport from '@ledgerhq/hw-transport'
import TransportWebHID from '@ledgerhq/hw-transport-webhid'
import { Verifier } from 'bip322-js'
import { describe, it } from 'vitest'
import { z } from 'zod'
import { EMULATOR_PRIMARY } from '../emulator-seeds'
import { emulatorTestsEnabled, runAsync, verifyHelperEnv } from '../process'
import {
  EVIDENCE_ROOT,
  HELPER,
  REPO_ROOT,
  type RunState,
  boundPort,
  dockerDaemonProblem,
  isOurProcess,
  readRunState,
  reportsOnlyAbsence,
  runDocker,
  runPaths,
  wait,
  writeJson,
} from '../run'
import { bridgeControl, startBridge } from './ledger-bridge'
import { type SpeculosApi, classifyScreen, speculosApi } from './ledger-driver'
import { LEDGER_VENDOR_ID, installWebHidShim } from './webhid-shim'

// Opt-in: BCC_VERIFY_EMULATOR_TESTS=1 pnpm exec vitest run --root tools/verify. Builds or reuses the cached ELFs,
// starts real Speculos on Docker for each model through the CLI, and drives Ledger's own hw-app-btc against it.

const ApduAnswerSchema = z.object({ data: z.string() })

/** hw-app-btc over the Speculos REST API, one APDU at a time. */
class SpeculosTransport extends Transport {
  private readonly baseUrl: string

  public constructor(baseUrl: string) {
    super()
    this.baseUrl = baseUrl
  }

  public override async exchange(apdu: Buffer): Promise<Buffer> {
    const response = await fetch(`${this.baseUrl}/apdu`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: apdu.toString('hex') }),
    })
    const answer = parseUnknown(ApduAnswerSchema, await response.json())
    if (answer.isErr()) {
      throw new Error(`Speculos /apdu answered HTTP ${response.status} without data`)
    }
    return Buffer.from(answer.unwrap().data, 'hex')
  }
}

interface HelperOutcome {
  output: string
  failed: boolean
  code: number | null
  timedOut: boolean
}

async function helper(dir: string, args: string[], timeoutMs = 600_000): Promise<HelperOutcome> {
  const result = await runAsync(join(REPO_ROOT, HELPER), args, {
    cwd: REPO_ROOT,
    // The caller's cache and Docker settings, as helpers/verify forwards them, with this test's own temp folder.
    env: verifyHelperEnv({ TMPDIR: dir }),
    timeoutMs,
  })
  return {
    output: `${result.stdout}${result.stderr}`,
    failed: result.code !== 0,
    code: result.code,
    timedOut: result.timedOut,
  }
}

/** A run folder with a run.json, laid out where the helper looks when its temp folder is `dir`. */
function fakeRun(dir: string, runId: string): string {
  const runDir = join(dir, 'bcc-verify', createHash('sha256').update(REPO_ROOT).digest('hex').slice(0, 8), runId)
  mkdirSync(runDir, { recursive: true })
  const state: RunState = {
    runId,
    launchedAt: new Date().toISOString(),
    fresh: false,
    desktop: false,
    electron: false,
    setupPinInUi: false,
    pin: false,
    build: { commit: 'abc', tree: 't', dirty: false },
    url: 'http://127.0.0.1:9',
    sentinel: { name: 'sentinel', pid: 999_999, startedAt: 'never', port: 9 },
    fakes: { name: 'fakes', pid: 999_998, startedAt: 'never', electrumPort: 10, mempoolPort: 11, strikePort: 12 },
  }
  writeJson(join(runDir, 'run.json'), state)
  return runDir
}

/** A page with the WebHID shim, talking to the bridge at `drive`, and LedgerJS's own WebHID transport on it. */
async function shimPage(drive: string): Promise<TransportWebHID> {
  const hid = installWebHidShim({
    navigator: {},
    fetch: async (input, init) => fetch(`${drive}${input instanceof Request ? input.url : input.toString()}`, init),
  })
  assert.ok(hid !== null)
  const [device] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
  assert.ok(device !== undefined)
  // As TransportWebHID.open does, without the global navigator.hid it reads for its disconnect listener.
  await device.open()
  return new TransportWebHID(device)
}

async function withLiveRun(
  prefix: string,
  runId: string,
  body: (dir: string, runDir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const runDir = fakeRun(dir, runId)
  let bodyError: unknown
  let hasBodyError = false
  try {
    await body(dir, runDir)
  } catch (error) {
    bodyError = error
    hasBodyError = true
  }
  const cleaned = await helper(dir, ['cleanup', '--run', runId])
  const evidenceDir = join(EVIDENCE_ROOT, runId)
  if (cleaned.failed) {
    const teardownError = new Error(`cleanup of ${runId} failed (kept ${dir} and ${evidenceDir}):\n${cleaned.output}`)
    console.error(teardownError.message)
    if (hasBodyError) {
      throw new AggregateError([bodyError, teardownError], `Test failed and teardown also failed for ${runId}`)
    }
    throw teardownError
  }
  rmSync(dir, { recursive: true, force: true })
  if (!hasBodyError) {
    rmSync(evidenceDir, { recursive: true, force: true })
    return
  }
  throw bodyError
}

const MESSAGE =
  'I, the owner, affirm sole control of this account. No other third-party claims/access permitted. Ownership revocable solely by me. ID=emulator-3b'
/** Control Center's own challenge, whose 21-character ID gives the Flex a separate Message content page. */
const APP_MESSAGE =
  'I, the owner, affirm sole control of this account. No other third-party claims/access permitted. Ownership revocable solely by me. ID=9nQurUa5DFGSQVgVEYE9Y'

describe.runIf(emulatorTestsEnabled())('Ledger on Speculos (BCC_VERIFY_EMULATOR_TESTS=1)', { concurrent: true }, () => {
  it.each(['flex', 'nanosp', 'nanox', 'stax'] as const)(
    'starts %s through the CLI, matches every xpub, signs and rejects on the device, then cleans up',
    async (model) => {
      const runId = `itest-${model}-${Math.random().toString(36).slice(2, 8)}`
      await withLiveRun('verify-speculos-', runId, async (dir, runDir) => {
        const start = await helper(dir, ['emulator', 'start', '--device', 'ledger', '--model', model, '--run', runId])
        assert.equal(start.failed, false, start.output)
        assert.match(start.output, new RegExp(`Ledger ${model} is ready`))
        const recorded = readRunState({ ...runPaths(runId), stateFile: join(runDir, 'run.json') })
        const emulator = recorded.status === 'ok' ? recorded.value.emulators?.[0] : undefined
        assert.ok(emulator !== undefined)
        const status = await helper(dir, ['emulator', 'status', '--run', runId])
        assert.match(status.output, /\(running\) .* screen=idle/)

        const transport = new SpeculosTransport(`http://127.0.0.1:${emulator.apiPort}`)
        const btc = new LedgerBtcApp({ transport })
        const xpubs = {
          "m/44'/0'/0'": EMULATOR_PRIMARY.accounts.legacy.xpub,
          "m/49'/0'/0'": EMULATOR_PRIMARY.accounts.nestedSegwit.xpub,
          "m/84'/0'/0'": EMULATOR_PRIMARY.accounts.nativeSegwit.xpub,
          "m/86'/0'/0'": EMULATOR_PRIMARY.accounts.taproot.xpub,
          "m/48'/0'/0'/2'": EMULATOR_PRIMARY.multisigXpub,
        }
        for (const [path, expected] of Object.entries(xpubs)) {
          assert.equal(await btc.getWalletXpub({ path, xpubVersion: 0x0488b21e }), expected.toString(), path)
        }

        // Approve a real Sentinel-style challenge with `emulator press`, and check Sentinel's verifier accepts it.
        for (const [path, address] of [
          ["m/84'/0'/0'/0/0", 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'],
          ["m/44'/0'/0'/0/0", '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA'],
        ] as const) {
          const signing = btc.signMessage(path, Buffer.from(MESSAGE).toString('hex'))
          const press = await helper(dir, ['emulator', 'press', '--device', 'ledger', '--run', runId])
          assert.equal(press.failed, false, press.output)
          const signature = encodeHwAppBtcSignature(await signing)
          assert.equal(Verifier.verifySignature(address, MESSAGE, signature, false), true, path)
        }

        // A public key shown on the device, approved, then the same prompt rejected on the device.
        const client = new AppClient(transport)
        const shown = client.getExtendedPubkey(true, pathStringToArray("m/48'/0'/0'/2'"))
        assert.equal((await helper(dir, ['emulator', 'press', '--device', 'ledger', '--run', runId])).failed, false)
        assert.equal(await shown, EMULATOR_PRIMARY.multisigXpub.toString())
        for (const prompt of [
          async (): Promise<string> => client.getExtendedPubkey(true, pathStringToArray("m/48'/0'/0'/2'")),
          async (): Promise<object> => btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(MESSAGE).toString('hex')),
        ]) {
          // The firmware's own refusal: SW 0x6985, which hw-app-btc reports as status code 27013.
          const refused = assert.rejects(prompt(), { statusCode: 0x6985 })
          const reject = await helper(dir, ['emulator', 'reject', '--device', 'ledger', '--run', runId])
          assert.equal(reject.failed, false, reject.output)
          await refused
        }

        // Nothing waits on the device now: press refuses instead of arming a decision.
        const idle = await helper(dir, ['emulator', 'press', '--device', 'ledger', '--run', runId])
        assert.equal(idle.failed, true)
        assert.match(idle.output, /no prompt appeared/)

        const shot = await helper(dir, ['emulator', 'screenshot', '--device', 'ledger', '--run', runId])
        assert.equal(shot.failed, false, shot.output)
        const file = join(EVIDENCE_ROOT, runId, '01-ledger-screen.png')
        assert.equal(shot.output.trim(), file)
        assert.deepEqual([...readFileSync(file).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])

        const stop = await helper(dir, ['emulator', 'stop', '--device', 'ledger', '--run', runId])
        assert.equal(stop.failed, false, stop.output)
        // Gone from the daemon that ran it: that daemon answers, and reports only this ID absent, not merely exited.
        assert.ok(emulator.daemon !== undefined)
        assert.equal(dockerDaemonProblem(emulator.daemon), null)
        const absent = runDocker(['inspect', '--type', 'container', '--', emulator.containerId], emulator.daemon)
        assert.equal(reportsOnlyAbsence(absent.stderr, emulator.containerId), true, absent.stderr)
        const cleanup = await helper(dir, ['cleanup', '--run', runId])
        assert.equal(cleanup.failed, false, cleanup.output)
        assert.equal(existsSync(runDir), false)
      })
    },
    600_000,
  )

  it.each(['flex', 'nanosp', 'nanox', 'stax'] as const)(
    'drives %s from LedgerJS over WebHID through the bridge: xpubs, approve, reject, and a reload taking over',
    async (model) => {
      const runId = `ibridge-${model}-${Math.random().toString(36).slice(2, 8)}`
      await withLiveRun('verify-bridge-', runId, async (dir, runDir) => {
        const start = await helper(dir, [
          'emulator',
          'start',
          '--device',
          'ledger',
          '--model',
          model,
          '--bridge',
          '--run',
          runId,
        ])
        assert.equal(start.failed, false, start.output)
        assert.match(
          start.output,
          /Open Control Center at http:\/\/127\.0\.0\.1:\d+ to reach the Ledger \(bridge manual\)/,
        )
        const recorded = readRunState({ ...runPaths(runId), stateFile: join(runDir, 'run.json') })
        const bridge = recorded.status === 'ok' ? recorded.value.emulators?.[0]?.bridge : undefined
        assert.ok(bridge !== undefined)
        assert.match((await helper(dir, ['emulator', 'status', '--run', runId])).output, /bridge=.* manual\)/)

        const transport = await shimPage(bridge.url)
        const btc = new LedgerBtcApp({ transport })
        for (const [path, expected] of [
          ["m/84'/0'/0'", EMULATOR_PRIMARY.accounts.nativeSegwit.xpub],
          ["m/86'/0'/0'", EMULATOR_PRIMARY.accounts.taproot.xpub],
        ] as const) {
          assert.equal(await btc.getWalletXpub({ path, xpubVersion: 0x0488b21e }), expected.toString(), path)
        }

        // Approved through the bridge's control port, which owns driving once a bridge runs.
        const signing = btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex'))
        const press = await helper(dir, ['emulator', 'press', '--device', 'ledger', '--run', runId])
        assert.equal(press.failed, false, press.output)
        const signature = encodeHwAppBtcSignature(await signing)
        assert.equal(
          Verifier.verifySignature('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', APP_MESSAGE, signature, false),
          true,
        )
        const refused = assert.rejects(btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex')), {
          statusCode: 0x6985,
        })
        const reject = await helper(dir, ['emulator', 'reject', '--device', 'ledger', '--run', runId])
        assert.equal(reject.failed, false, reject.output)
        await refused

        // A second page, as after a reload, owns the device; the first page's next APDU fails as a lost device.
        const reloaded = new LedgerBtcApp({ transport: await shimPage(bridge.url) })
        const both = await Promise.allSettled([
          btc.getWalletXpub({ path: "m/84'/0'/0'", xpubVersion: 0x0488b21e }),
          reloaded.getWalletXpub({ path: "m/84'/0'/0'", xpubVersion: 0x0488b21e }),
        ])
        const [stale] = both
        assert.ok(stale.status === 'rejected')
        assert.match(stale.reason instanceof Error ? stale.reason.message : '', /write/i)
        assert.deepEqual(both[1], {
          status: 'fulfilled',
          value: EMULATOR_PRIMARY.accounts.nativeSegwit.xpub.toString(),
        })

        const shot = await helper(dir, ['emulator', 'screenshot', '--device', 'ledger', '--run', runId])
        assert.equal(shot.failed, false, shot.output)
        assert.deepEqual([...readFileSync(shot.output.trim()).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])

        const stop = await helper(dir, ['emulator', 'stop', '--device', 'ledger', '--run', runId])
        assert.equal(stop.failed, false, stop.output)
        await assert.rejects(fetch(bridge.url), 'the drive proxy is gone after stop')
        assert.equal(isOurProcess(bridge), false)
      })
    },
    600_000,
  )

  it('approves on its own with --auto-approve, until a manual press turns that off', async () => {
    const runId = `iauto-${Math.random().toString(36).slice(2, 8)}`
    await withLiveRun('verify-bridge-auto-', runId, async (dir, runDir) => {
      const start = await helper(dir, [
        'emulator',
        'start',
        '--device',
        'ledger',
        '--bridge',
        '--auto-approve',
        '--run',
        runId,
      ])
      assert.equal(start.failed, false, start.output)
      const recorded = readRunState({ ...runPaths(runId), stateFile: join(runDir, 'run.json') })
      const bridge = recorded.status === 'ok' ? recorded.value.emulators?.[0]?.bridge : undefined
      assert.ok(bridge !== undefined)
      const btc = new LedgerBtcApp({ transport: await shimPage(bridge.url) })
      const signature = encodeHwAppBtcSignature(
        await btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex')),
      )
      assert.equal(
        Verifier.verifySignature('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', APP_MESSAGE, signature, false),
        true,
      )
      const idle = await helper(dir, ['emulator', 'press', '--device', 'ledger', '--run', runId])
      assert.equal(idle.failed, true)
      assert.equal(idle.code, 1)
      assert.match(idle.output, /no prompt appeared/)
      assert.match((await helper(dir, ['emulator', 'status', '--run', runId])).output, /bridge=.* auto\)/)

      const refusing = assert.rejects(btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex')), {
        statusCode: 0x6985,
      })
      const manualReject = await helper(dir, ['emulator', 'reject', '--device', 'ledger', '--run', runId])
      assert.equal(manualReject.failed, false, manualReject.output)
      await refusing
      assert.match((await helper(dir, ['emulator', 'status', '--run', runId])).output, /bridge=.* manual\)/)

      let thirdSettled = false
      const thirdSigning = btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex')).finally(() => {
        thirdSettled = true
      })
      let waitedOnPrompt = false
      for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
        const st = await helper(dir, ['emulator', 'status', '--run', runId])
        if (st.output.includes('screen=review') && st.output.includes('manual, APDU waiting')) {
          waitedOnPrompt = true
          break
        }
        await wait(200)
      }
      assert.equal(waitedOnPrompt, true, 'expected prompt to appear and wait in manual mode')
      await wait(1_500)
      assert.equal(thirdSettled, false, 'prompt must wait in manual mode after manual reject latched manual')
      const manualApprove = await helper(dir, ['emulator', 'press', '--device', 'ledger', '--run', runId])
      assert.equal(manualApprove.failed, false, manualApprove.output)
      const sig3 = encodeHwAppBtcSignature(await thirdSigning)
      assert.equal(
        Verifier.verifySignature('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', APP_MESSAGE, sig3, false),
        true,
      )
    })
  }, 600_000)

  it('exercises locked, wrong-app recovery on the same LedgerBtcApp, bad-sig, disconnect/replug, and raw-APDU quarantine restart recovery on Flex', async () => {
    const runId = `ifault-flex-${Math.random().toString(36).slice(2, 8)}`
    await withLiveRun('verify-bridge-fault-', runId, async (dir, runDir) => {
      const start = await helper(dir, [
        'emulator',
        'start',
        '--device',
        'ledger',
        '--model',
        'flex',
        '--bridge',
        '--run',
        runId,
      ])
      assert.equal(start.failed, false, start.output)
      const recorded = readRunState({ ...runPaths(runId), stateFile: join(runDir, 'run.json') })
      const bridge = recorded.status === 'ok' ? recorded.value.emulators?.[0]?.bridge : undefined
      assert.ok(bridge !== undefined)

      // Keep the same LedgerBtcApp instance across locked, wrong-app, and ok to prove no BtcOld latch.
      const hid = installWebHidShim({
        navigator: {},
        fetch: async (input, init) =>
          fetch(`${bridge.url}${input instanceof Request ? input.url : input.toString()}`, init),
      })
      assert.ok(hid !== null)
      const [dev1] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
      assert.ok(dev1 !== undefined)
      await dev1.open()
      const btc = new LedgerBtcApp({ transport: new TransportWebHID(dev1) })

      assert.equal(
        (await helper(dir, ['emulator', 'fault', '--device', 'ledger', '--mode', 'locked', '--run', runId])).failed,
        false,
      )
      await assert.rejects(btc.getWalletXpub({ path: "m/84'/0'/0'", xpubVersion: 0x0488b21e }), { statusCode: 0x5515 })

      assert.equal(
        (await helper(dir, ['emulator', 'fault', '--device', 'ledger', '--mode', 'wrong-app', '--run', runId])).failed,
        false,
      )
      await assert.rejects(btc.getWalletXpub({ path: "m/84'/0'/0'", xpubVersion: 0x0488b21e }), { statusCode: 0x6d00 })

      assert.equal(
        (await helper(dir, ['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId])).failed,
        false,
      )
      assert.equal(
        await btc.getWalletXpub({ path: "m/84'/0'/0'", xpubVersion: 0x0488b21e }),
        EMULATOR_PRIMARY.accounts.nativeSegwit.xpub.toString(),
      )

      assert.equal(
        (await helper(dir, ['emulator', 'fault', '--device', 'ledger', '--mode', 'bad-sig', '--run', runId])).failed,
        false,
      )
      const badSigning = btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex'))
      assert.equal((await helper(dir, ['emulator', 'press', '--device', 'ledger', '--run', runId])).failed, false)
      const badSig = encodeHwAppBtcSignature(await badSigning)
      assert.equal(
        Verifier.verifySignature('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', APP_MESSAGE, badSig, false),
        false,
      )

      assert.equal(
        (await helper(dir, ['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId])).failed,
        false,
      )
      const goodSigning = btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex'))
      assert.equal((await helper(dir, ['emulator', 'press', '--device', 'ledger', '--run', runId])).failed, false)
      const goodSig = encodeHwAppBtcSignature(await goodSigning)
      assert.equal(
        Verifier.verifySignature('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', APP_MESSAGE, goodSig, false),
        true,
      )

      // Attach the rejection handler BEFORE triggering disconnect so Node never sees an unhandled rejection.
      const interrupted = assert.rejects(
        btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex')),
        /write|disconnected/i,
      )
      let sawReview = false
      let lastNonEmptyStatus = ''
      let lastOutcome = 'no status poll ran'
      const promptDeadline = Date.now() + 20_000
      while (Date.now() < promptDeadline) {
        const remaining = promptDeadline - Date.now()
        if (remaining <= 0) {
          break
        }
        const callTimeout = Math.min(remaining, 10_000)
        const st = await helper(dir, ['emulator', 'status', '--device', 'ledger', '--run', runId], callTimeout)
        if (st.output.trim() !== '') {
          lastNonEmptyStatus = st.output
        }
        lastOutcome = st.timedOut
          ? `timed out after ${callTimeout} ms`
          : `exited ${st.code ?? 'null'}${st.output.trim() === '' ? ' (empty output)' : ''}`
        if (!st.failed && st.output.includes('screen=review') && st.output.includes('Review message')) {
          sawReview = true
          break
        }
        const sleepMs = Math.min(150, promptDeadline - Date.now())
        if (sleepMs > 0) {
          await new Promise((done) => {
            setTimeout(done, sleepMs)
          })
        }
      }
      assert.equal(
        sawReview,
        true,
        `expected Review message prompt before disconnect within 20 s; final status call ${lastOutcome}; latest non-empty status:\n${lastNonEmptyStatus || '(none)'}`,
      )
      const disc = await helper(dir, ['emulator', 'disconnect', '--device', 'ledger', '--run', runId])
      assert.equal(disc.failed, false, disc.output)
      await interrupted
      assert.equal(
        (await helper(dir, ['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId])).failed,
        false,
      )
      const [dev2] = await hid.getDevices()
      assert.ok(dev2 !== undefined && dev2 !== dev1)
      await dev2.open()
      const btc2 = new LedgerBtcApp({ transport: new TransportWebHID(dev2) })
      assert.equal(
        await btc2.getWalletXpub({ path: "m/84'/0'/0'", xpubVersion: 0x0488b21e }),
        EMULATOR_PRIMARY.accounts.nativeSegwit.xpub.toString(),
      )

      const sessRes = await fetch(`${bridge.url}/__bcc_verify/ledger/session`, { method: 'POST' })
      assert.equal(sessRes.status, 200)
      const rawSession = new URLSearchParams(await sessRes.text()).get('session') ?? ''
      // Minimal E1 10 root APDU (path m/84'/0'/0'/0/0 + message len + empty merkle root) -> Speculos returns 0xE000.
      const rootPayload = 'e110000036' + '058000005480000000800000000000000000000000' + '10' + '00'.repeat(32)
      const e000Res = await fetch(`${bridge.url}/__bcc_verify/ledger/apdu`, {
        method: 'POST',
        body: new URLSearchParams({ session: rawSession, channel: '257', apdu: rootPayload }),
      })
      assert.equal(e000Res.status, 200)
      assert.match(await e000Res.text(), /e000$/i)
      const quarantinedSess = await fetch(`${bridge.url}/__bcc_verify/ledger/session`, { method: 'POST' })
      assert.equal(quarantinedSess.status, 409)
      assert.match(await quarantinedSess.text(), /the Ledger is quarantined: continuation-lost/)
      const refusedOk = await helper(dir, ['emulator', 'fault', '--device', 'ledger', '--mode', 'ok', '--run', runId])
      assert.equal(refusedOk.failed, true)
      assert.match(refusedOk.output, /quarantined/)
      assert.equal((await helper(dir, ['emulator', 'stop', '--device', 'ledger', '--run', runId])).failed, false)
      assert.equal(
        (await helper(dir, ['emulator', 'start', '--device', 'ledger', '--model', 'flex', '--bridge', '--run', runId]))
          .failed,
        false,
      )
      const recorded2 = readRunState({ ...runPaths(runId), stateFile: join(runDir, 'run.json') })
      const bridge2 = recorded2.status === 'ok' ? recorded2.value.emulators?.[0]?.bridge : undefined
      assert.ok(bridge2 !== undefined)
      const btc3 = new LedgerBtcApp({ transport: await shimPage(bridge2.url) })
      assert.equal(
        await btc3.getWalletXpub({ path: "m/84'/0'/0'", xpubVersion: 0x0488b21e }),
        EMULATOR_PRIMARY.accounts.nativeSegwit.xpub.toString(),
      )
    })
  }, 600_000)

  it.each(['flex', 'nanosp'] as const)(
    'logs logical exchangeSeq and continuation counts across multi-page signing and displayed pubkey on %s',
    async (model) => {
      const runId = `iexch-${model}-${Math.random().toString(36).slice(2, 8)}`
      await withLiveRun('verify-exchange-', runId, async (dir, runDir) => {
        const start = await helper(dir, ['emulator', 'start', '--device', 'ledger', '--model', model, '--run', runId])
        assert.equal(start.failed, false, start.output)
        const recorded = readRunState({ ...runPaths(runId), stateFile: join(runDir, 'run.json') })
        const emulator = recorded.status === 'ok' ? recorded.value.emulators?.[0] : undefined
        assert.ok(emulator !== undefined)

        const dummyTarget = createServer((_req, res) => {
          res.writeHead(200).end('ok')
        })
        await new Promise<void>((done) => {
          dummyTarget.listen(0, '127.0.0.1', done)
        })
        const targetPort = boundPort(dummyTarget.address())
        const realApi = speculosApi(`http://127.0.0.1:${emulator.apiPort}`)
        const token = randomBytes(32).toString('hex')
        const entries: string[] = []
        let continuations = 0
        let lastKey = ''
        let activeBridge: Awaited<ReturnType<typeof startBridge>> | null = null
        const recordScreen = async (tag: string): Promise<ReturnType<SpeculosApi['screen']>> => {
          const els = await realApi.screen()
          const s = classifyScreen(model, els)
          const ex = activeBridge?.queue.currentExchange()
          const seq = activeBridge?.queue.exchangeSeq ?? 0
          const key = `${tag}|seq=${seq}|cur=${ex?.seq ?? 'none'}|cont=${continuations}|${s.kind}:${JSON.stringify(s.texts)}`
          if (key !== lastKey) {
            lastKey = key
            entries.push(key)
          }
          return els
        }
        const instrumentedApi: SpeculosApi = {
          screen: async () => recordScreen('screen'),
          screenshot: async () => realApi.screenshot(),
          button: async (b) => {
            entries.push(
              `input|btn=${b}|seq=${activeBridge?.queue.exchangeSeq ?? 0}|cur=${activeBridge?.queue.currentExchange()?.seq ?? 'none'}|cont=${continuations}`,
            )
            return realApi.button(b)
          },
          finger: async (x, y, delay) => {
            entries.push(
              `input|tap=${x},${y},${delay}|seq=${activeBridge?.queue.exchangeSeq ?? 0}|cur=${activeBridge?.queue.currentExchange()?.seq ?? 'none'}|cont=${continuations}`,
            )
            return realApi.finger(x, y, delay)
          },
        }
        const bridge = await startBridge({
          target: `http://127.0.0.1:${targetPort}`,
          speculosUrl: `http://127.0.0.1:${emulator.apiPort}`,
          model,
          mode: 'manual',
          token,
          shim: '',
          api: instrumentedApi,
          log: () => {},
        })
        activeBridge = bridge
        try {
          const driveUrl = `http://127.0.0.1:${bridge.drivePort}`
          const control = bridgeControl(
            { pid: 1, drivePort: bridge.drivePort, controlPort: bridge.controlPort, token },
            60_000,
          )
          const hid = installWebHidShim({
            navigator: {},
            fetch: async (input, init) => {
              const url = input instanceof Request ? input.url : input.toString()
              const body = init?.body === undefined || init.body === null ? '' : await new Response(init.body).text()
              if (url.endsWith('/apdu')) {
                const apdu = new URLSearchParams(body).get('apdu') ?? ''
                if (apdu.toLowerCase().startsWith('f801')) {
                  continuations += 1
                }
              }
              return fetch(`${driveUrl}${url}`, init)
            },
          })
          assert.ok(hid !== null)
          const [device] = await hid.requestDevice({ filters: [{ vendorId: LEDGER_VENDOR_ID }] })
          assert.ok(device !== undefined)
          await device.open()
          const transport = new TransportWebHID(device)
          const btc = new LedgerBtcApp({ transport })
          const client = new AppClient(transport)

          continuations = 0
          entries.length = 0
          lastKey = ''
          const signP = btc.signMessage("m/84'/0'/0'/0/0", Buffer.from(APP_MESSAGE).toString('hex'))
          const signOutcome = await control.press()
          assert.equal(signOutcome.kind, 'decided')
          const sig = encodeHwAppBtcSignature(await signP)
          assert.equal(
            Verifier.verifySignature('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', APP_MESSAGE, sig, false),
            true,
          )
          console.log(`[exchange-log:${model}:signMessage] totalCont=${continuations}\n${entries.join('\n')}`)

          continuations = 0
          entries.length = 0
          lastKey = ''
          const pubP = client.getExtendedPubkey(true, pathStringToArray("m/48'/0'/0'/2'"))
          const pubOutcome = await control.press()
          assert.equal(pubOutcome.kind, 'decided')
          assert.equal(await pubP, EMULATOR_PRIMARY.multisigXpub.toString())
          console.log(`[exchange-log:${model}:getExtendedPubkey] totalCont=${continuations}\n${entries.join('\n')}`)
        } finally {
          await bridge.close()
          await new Promise<void>((done) => {
            dummyTarget.close(() => {
              done()
            })
          })
        }
      })
    },
    600_000,
  )
})
