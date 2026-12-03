import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { describe, it } from 'vitest'
import { z } from 'zod'
import { ChildEnv, runAsync, startGroup } from './process'
import { FakesRecordSchema, HELPER, REPO_ROOT, readJsonFile, wait } from './run'

const RUN = 'fault-test'

const AnswerSchema = z.object({ result: z.unknown().optional(), error: z.unknown().optional() })
type Answer = z.infer<typeof AnswerSchema>

const ReleasePayloadSchema = z.object({ tag: z.string() })
const ErrnoSchema = z.object({ code: z.string() })

interface Fakes {
  fault: (target: string, mode: string) => Promise<string>
  electrum: (method: string, params?: readonly unknown[]) => Promise<Answer | string>
  mempool: (path: string, headers?: Readonly<Record<string, string>>) => Promise<number | string>
  mempoolJson: (path: string, headers?: Readonly<Record<string, string>>) => Promise<{ status: number; body: unknown }>
  requestLog: () => string
}

async function mempoolRequest(
  port: number,
  path: string,
  headers?: Readonly<Record<string, string>>,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function withFakes(test: (fakes: Fakes) => Promise<void>, extraArgs: readonly string[] = []): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'verify-fakes-'))
  const env = ChildEnv.with({ TMPDIR: dir })
  // run.ts names the checkout's folder under bcc-verify by a hash, and this temp folder holds only it.
  const runDir = (): string => {
    const root = join(dir, 'bcc-verify')
    return join(root, (existsSync(root) ? readdirSync(root)[0] : undefined) ?? 'missing', RUN)
  }
  const log = openSync(join(dir, 'fakes.log'), 'w')
  const leader =
    startGroup(
      join(REPO_ROOT, 'node_modules/.bin/tsx'),
      ['--tsconfig', 'tools/verify/tsconfig.json', 'tools/verify/fakes.ts', '--run', RUN, ...extraArgs],
      { cwd: REPO_ROOT, env, log },
    ).pid ?? 0
  try {
    let ports = { electrumPort: 0, mempoolPort: 0 }
    for (let tries = 0; ports.electrumPort === 0; tries++) {
      assert.ok(tries < 200, 'The fakes did not start')
      const found = readJsonFile(FakesRecordSchema, join(runDir(), 'fakes.json'))
      ports = found.status === 'ok' ? found.value : ports
      await wait(100)
    }
    await test({
      fault: async (target, mode) => {
        const res = await runAsync(join(REPO_ROOT, HELPER), ['fault', '--run', RUN, target, mode], {
          cwd: REPO_ROOT,
          env,
          timeoutMs: 30_000,
        })
        if (res.timedOut || res.code !== 0) {
          throw new Error(
            `fault ${target} ${mode} failed (code=${String(res.code)} timedOut=${String(res.timedOut)}): ${res.stdout}${res.stderr}`,
          )
        }
        return `${res.stdout}${res.stderr}`
      },
      electrum: async (method, params = []) =>
        new Promise((done) => {
          const socket = connect(ports.electrumPort, '127.0.0.1')
          let buffer = ''
          socket.on('error', (error: NodeJS.ErrnoException) => {
            done(error.code ?? error.message)
          })
          socket.on('data', (chunk) => {
            buffer += chunk.toString()
            if (buffer.includes('\n')) {
              socket.destroy()
              done(parseUnknown(AnswerSchema, JSON.parse(buffer)).unwrapOr({}))
            }
          })
          socket.write(`${JSON.stringify({ id: 1, method, params })}\n`)
        }),
      mempool: async (path, headers) => {
        try {
          return (await mempoolRequest(ports.mempoolPort, path, headers)).status
        } catch (error) {
          return parseUnknown(ErrnoSchema, error)
            .map((parsed) => parsed.code)
            .unwrapOr('failed')
        }
      },
      mempoolJson: async (path, headers) => {
        const response = await mempoolRequest(ports.mempoolPort, path, headers)
        return { status: response.status, body: JSON.parse(response.text) }
      },
      requestLog: () => readFileSync(join(runDir(), 'logs', 'fake-requests.log'), 'utf8'),
    })
  } finally {
    closeSync(log)
    process.kill(-leader, 'SIGTERM')
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('helpers/verify fault', { timeout: 60_000 }, () => {
  it('fails mempool requests with a server error, then restores them', async () => {
    await withFakes(async ({ fault, mempool, requestLog }) => {
      assert.equal(await mempool('/api/v1/prices'), 200)
      assert.match(await fault('mempool', 'error'), /Faults now: mempool error\./)
      assert.equal(await mempool('/api/v1/prices'), 500)
      assert.match(await fault('mempool', 'ok'), /The fakes behave normally\./)
      assert.equal(await mempool('/api/v1/prices'), 200)
      assert.match(requestLog(), /mempool GET \/api\/v1\/prices 500 FAULT error/)
      assert.doesNotMatch(requestLog(), / ERROR|UNHANDLED/)
    })
  })

  it('refuses connections while a fake is down, and listens again on the same port', async () => {
    await withFakes(async ({ fault, electrum, mempool }) => {
      assert.equal(await mempool('/api/v1/prices'), 200)
      await fault('mempool', 'down')
      assert.match(String(await mempool('/api/v1/prices')), /^ECONN(RESET|REFUSED)$/)
      assert.equal(await mempool('/api/v1/prices'), 'ECONNREFUSED')
      await fault('electrum', 'down')
      assert.equal(await electrum('server.ping'), 'ECONNREFUSED')
      await fault('electrum', 'ok')
      await fault('mempool', 'ok')
      assert.deepEqual(await electrum('server.ping'), { result: null })
      assert.equal(await mempool('/api/v1/prices'), 200)
    })
  })

  it("keeps Electrum's keepalives answering while every data request fails", async () => {
    await withFakes(async ({ fault, electrum, requestLog }) => {
      const history = ['blockchain.scripthash.get_history', ['00'.repeat(32)]] as const
      await fault('electrum', 'error')
      assert.deepEqual(await electrum('server.ping'), { result: null })
      assert.deepEqual(await electrum(...history), {
        error: { code: -32603, message: 'Verify fault: the server failed this request' },
      })
      await fault('electrum', 'ok')
      assert.deepEqual(await electrum(...history), { result: [] })
      assert.match(requestLog(), /electrum blockchain\.scripthash\.get_history FAULT error/)
    })
  })

  it('refuses an unknown target or mode', async () => {
    await withFakes(async ({ fault }) => {
      await assert.rejects(async () => fault('price', 'down'))
      await assert.rejects(async () => fault('electrum', 'broken'))
    })
  })

  it('serves /latest.json with the configured release tag and default when omitted', async () => {
    await withFakes(async ({ mempoolJson }) => {
      const { status, body } = await mempoolJson('/latest.json')
      assert.equal(status, 200)
      assert.deepEqual(parseUnknown(ReleasePayloadSchema, body).unwrap(), { tag: 'v0.0.0_0' })
    })

    await withFakes(
      async ({ mempoolJson, fault, mempool, requestLog }) => {
        const { status, body } = await mempoolJson('/latest.json', {
          'user-agent': 'BitcoinControlCenter/1.4.5 (mac)',
        })
        assert.equal(status, 200)
        assert.deepEqual(parseUnknown(ReleasePayloadSchema, body).unwrap(), { tag: 'v99.0.0_0' })
        await mempoolJson('/latest.json', { 'user-agent': 'BitcoinControlCenter/1.4.5_1 (start9)' })
        await mempoolJson('/latest.json', { 'user-agent': 'BitcoinControlCenter' })
        await mempoolJson('/latest.json?v=secret-query', { 'user-agent': 'RogueAgent/9.9 secret-ua' })
        await fault('mempool', 'error')
        assert.equal(await mempool('/latest.json?fault-secret=1', { 'user-agent': 'FaultSecretUA/1.0' }), 500)
        await fault('mempool', 'ok')

        const log = requestLog()
        assert.match(log, /mempool GET \/latest\.json 200 ua=tagged:1\.4\.5:mac/)
        assert.match(log, /mempool GET \/latest\.json 200 ua=tagged:1\.4\.5_1:start9/)
        assert.match(log, /mempool GET \/latest\.json 200 ua=plain/)
        assert.match(log, /mempool GET \/latest\.json 200 ua=invalid query=unexpected/)
        assert.match(log, /mempool GET \/latest\.json 500 FAULT error\n/)
        assert.equal(log.includes('secret-query'), false)
        assert.equal(log.includes('secret-ua'), false)
        assert.equal(log.includes('fault-secret'), false)
        assert.equal(log.includes('FaultSecretUA'), false)
      },
      ['--release-tag', 'v99.0.0_0'],
    )
  })
})
