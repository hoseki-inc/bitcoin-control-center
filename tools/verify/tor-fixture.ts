import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ChildEnv, spawnDetached } from './process'
import { isPathInside } from './run'

export function dormantState(state: string, bit: 0 | 1): string {
  const records = state.split('\n').filter((line) => /^\s*Dormant\b/i.test(line))
  assert.ok(records.length <= 1 && records.every((line) => /^Dormant [01]$/.test(line)), 'Invalid Dormant record')
  assert.ok(/^TorVersion Tor .+$/m.test(state) && /^LastWritten .+$/m.test(state), 'Missing generated state')
  return records.length ? state.replace(/^Dormant [01]$/m, `Dormant ${bit}`) : `${state}\nDormant ${bit}\n`
}

type Probe = {
  socksReady: boolean
  progress: number
  timeline: number[]
  termination: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  ready: boolean
}
type History = { dormant: 1; cache: 'current' } | { dormant: 0; cache: 'expired' }
type TorInput = { mode: 'fresh'; dormant: null; cache: 'absent' } | ({ mode: 'seeded' } & History)

interface ConsensusDates {
  validAfter: string
  validUntil: string
}

export function consensusDates(consensus: string, expected: History['cache'], now = Date.now()): ConsensusDates {
  const start = Date.parse((/^valid-after (.+)$/m.exec(consensus)?.[1] ?? '') + ' UTC')
  const end = Date.parse((/^valid-until (.+)$/m.exec(consensus)?.[1] ?? '') + ' UTC')
  assert.ok(
    start < end && start <= now && (expected === 'current' ? now < end : end <= now),
    `Expected ${expected} consensus`,
  )
  return { validAfter: new Date(start).toISOString(), validUntil: new Date(end).toISOString() }
}

interface WeeklyConsensus extends ConsensusDates {
  text: string
  url: string
  checkedAt: string
  expiredForMs: number
}

export async function weeklyConsensus(
  request: (url: string) => Promise<Response> = async (url) => fetch(url, { signal: AbortSignal.timeout(120_000) }),
  now = Date.now,
): Promise<WeeklyConsensus> {
  const hourMs = 3_600_000
  const anchor = now()
  for (const hours of [48, 49, 50]) {
    const hour = new Date(anchor - hours * hourMs).toISOString().slice(0, 13).replace('T', '-')
    const url = `https://collector.torproject.org/recent/relay-descriptors/microdescs/consensus-microdesc/${hour}-00-00-consensus-microdesc`
    const response = await request(url)
    if (response.status === 404) {
      await response.body?.cancel()
      continue
    }
    assert.ok(response.ok, `Weekly check incomplete. Archive HTTP ${response.status}`)
    // CollecTor prepends one annotation outside the signed document.
    const text = (await response.text()).replace(/^@type network-status-microdesc-consensus-3 1\.0\n/, '')
    assert.ok(text.startsWith('network-status-version 3 microdesc\n') && text.includes('\ndirectory-signature '))
    const checked = now()
    const dates = consensusDates(text, 'expired', checked)
    const expiredForMs = checked - Date.parse(dates.validUntil)
    assert.ok(expiredForMs > 24 * hourMs, 'Weekly consensus must be more than 24 hours past valid-until')
    return { text, url, ...dates, checkedAt: new Date(checked).toISOString(), expiredForMs }
  }
  throw new Error('Weekly check incomplete. CollecTor returned 404 for all three hours (48, 49 and 50 hours ago).')
}

export function torInput(dir: string, expected: History = { dormant: 1, cache: 'current' }): TorInput {
  if (!existsSync(dir)) {
    return { mode: 'fresh', dormant: null, cache: 'absent' }
  }
  const state = readFileSync(join(dir, 'state'), 'utf8')
  assert.ok(dormantState(state, expected.dormant) === state, 'Unexpected saved dormancy')
  assert.ok((statSync(dir).mode & 0o077) === 0 && (statSync(join(dir, 'state')).mode & 0o077) === 0, 'Insecure fixture')
  consensusDates(readFileSync(join(dir, 'cached-microdesc-consensus'), 'utf8'), expected.cache)
  return { mode: 'seeded', ...expected }
}

// Match the original manager policy, even when the app starts cancelling dormancy.
// Drain both pipes. Only listener and bootstrap milestones may leave this function.
async function probeTor(bundle: string, dir: string): Promise<Probe> {
  const child = spawnDetached(
    join(bundle, 'Contents/Resources/tor/tor'),
    [
      '--SocksPort',
      '127.0.0.1:auto',
      '--DataDirectory',
      dir,
      '--GeoIPFile',
      '',
      '--GeoIPv6File',
      '',
      '--Log',
      'notice stdout',
      '__OwningControllerProcess',
      String(process.pid),
    ],
    { env: ChildEnv.with(), cwd: dir },
  )
  let socksReady = false
  let progress = -1
  const timeline: number[] = []
  let tail = ''
  let termination = 'child'
  let escalation: NodeJS.Timeout | undefined
  const stop = (reason: string) => {
    if (termination !== 'child') {
      return
    }
    termination = reason
    child.kill('SIGTERM')
    escalation = setTimeout(() => {
      child.kill('SIGKILL')
    }, 5000)
  }
  const deadline = setTimeout(() => {
    stop('probe deadline')
  }, 120_000)
  child.stderr?.resume()
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = tail + chunk.toString()
    tail = text.slice(-256)
    socksReady ||= text.includes('Opened Socks listener connection (ready) on 127.0.0.1:')
    for (const match of text.matchAll(/Bootstrapped (100|\d{1,2})%/g)) {
      const next = Number(match[1])
      if (next > progress) {
        progress = next
        if (timeline.length < 24) {
          timeline.push(next)
        }
      }
    }
    if (socksReady && /Bootstrapped 100%[^\n]*Done/.test(text)) {
      stop('probe ready')
    }
  })
  child.once('error', () => {
    termination = 'error'
  })
  return new Promise<Probe>((resolve) => {
    child.once('close', (exitCode, signal) => {
      clearTimeout(deadline)
      clearTimeout(escalation)
      resolve({
        socksReady,
        progress,
        timeline,
        termination,
        exitCode,
        signal,
        ready: termination === 'probe ready' && exitCode === 0,
      })
    })
  })
}

export async function freshControl(bundle: string, root: string): Promise<Probe> {
  return probeTor(bundle, mkdtempSync(join(root, 'tor-control-')))
}

export async function seedDormantTor(
  bundle: string,
  root: string,
  userData: string,
): Promise<{ input: TorInput; generated: Probe; control: Probe; reference: Probe }> {
  assert.ok(isPathInside(userData, root))
  const target = join(userData, 'tor-data')
  assert.ok(!existsSync(target), 'Refusing to replace Tor data')
  const seed = mkdtempSync(join(root, 'tor-seed-'))
  const generated = await probeTor(bundle, seed)
  assert.ok(generated.ready, 'Could not generate Tor state')
  const state = join(seed, 'state')
  const original = readFileSync(state, 'utf8')
  writeFileSync(state, dormantState(original, 1))
  torInput(seed)
  const awake = join(root, 'tor-awake')
  const idle = join(root, 'tor-idle')
  const copy = (dest: string) => {
    mkdirSync(dest, { mode: 0o700 })
    cpSync(seed, dest, { recursive: true, errorOnExist: true, force: false })
  }
  copy(awake)
  copy(idle)
  writeFileSync(join(awake, 'state'), dormantState(original, 0))
  const [control, reference] = await Promise.all([probeTor(bundle, awake), probeTor(bundle, idle)])
  const proof = { generated, control, reference }
  writeFileSync(join(root, 'tor-reference.json'), JSON.stringify(proof), { flag: 'wx' })
  assert.ok(
    control.ready &&
      reference.socksReady &&
      reference.progress === 0 &&
      reference.termination === 'probe deadline' &&
      reference.exitCode === 0,
    'Dormancy comparison inconclusive',
  )
  copy(target)
  const input = torInput(target)
  return { input, ...proof }
}
