import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright-core'
import { readArgs } from './args'
import { VERIFY_PIN } from './client'
import { ChildEnv, runCommandResult, startGroup, verifyHelperEnv } from './process'
import { enterDesktopPin, readTorStatus } from './round-drivers/recipes-desktop'
import {
  EVIDENCE_ROOT,
  HELPER,
  REPO_ROOT,
  type RunState,
  isMacScreenLocked,
  isOurProcess,
  newRunId,
  portOwnedBy,
  processStartTime,
  quitProcessCleanly,
  readBundleProvenance,
  readRunState,
  recordProcess,
  requireJsonFile,
  runPaths,
  verifyCapableBundleProblem,
  wait,
  writeRunState,
} from './run'
import { observeTor } from './smoke-helpers'
import { consensusDates, dormantState, freshControl, torInput, weeklyConsensus } from './tor-fixture'

const { values } = readArgs(
  { app: { type: 'string' }, previous: { type: 'string' } },
  {
    usage: 'helpers/verify tor-history --app <candidate.app> [--previous <released.app>]',
    flags: {
      app: 'Packaged Mac candidate.',
      previous:
        'Start with this published bundle and seed dormancy. Otherwise restart the candidate with expired directory data.',
    },
  },
)
assert.ok(process.platform === 'darwin' && !isMacScreenLocked(), 'Requires an unlocked Mac')
assert.ok(values.app !== undefined, 'Pass --app')
const candidate = resolve(values.app)
const previous = values.previous
const paths = runPaths(newRunId())
const folder = join(EVIDENCE_ROOT, paths.runId)
assert.ok(!existsSync(paths.runDir) && !existsSync(folder))
console.log('Tor history', paths.runId)

function helper(command: string, ...args: string[]) {
  const result = runCommandResult(HELPER, [command, '--run', paths.runId, ...args], {
    cwd: REPO_ROOT,
    env: verifyHelperEnv(),
    timeoutMs: 600_000,
  })
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, command + '.log'), result.stdout + result.stderr, { flag: 'a' })
  assert.equal(result.status, 0, result.error ?? `See ${command}.log`)
}

function records(dataDir: string, port: number) {
  const db = new DatabaseSync(join(dataDir, 'sentinel.db'), { readOnly: true })
  try {
    const accounts = db
      .prepare('SELECT id,display_name,status FROM accounts WHERE deleted_at IS NULL ORDER BY id')
      .all()
    const statements = db
      .prepare('SELECT id,user_name,status,opening_date,closing_date FROM statements ORDER BY id')
      .all()
    const connection = db
      .prepare(
        "SELECT id,nickname,port FROM desktop_connection_profiles WHERE host='127.0.0.1' AND protocol='tcp' AND tor_enabled=0 AND id=(SELECT value FROM settings WHERE key='desktop_active_connection')",
      )
      .get()
    assert.equal(connection?.['port'], port)
    assert.ok(accounts.some((row) => row['display_name'] === 'Verify Savings'))
    assert.ok(statements.some((row) => row['user_name'] === 'Verify Seed'))
    return { accounts, statements, connection }
  } finally {
    db.close()
  }
}

async function exercise(state: RunState, phase: 'before' | 'after') {
  const { cdpPort, userDataDir, appBundle, dataDir } = state
  assert.ok(cdpPort !== undefined && userDataDir !== undefined && appBundle !== undefined && dataDir !== undefined)
  const dir = join(userDataDir, 'tor-data')
  const save = (name: string, text: string) => {
    writeFileSync(join(folder, phase + '-' + name), text)
  }
  save('bundle.json', JSON.stringify(state.bundle))
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { noDefaults: true })
  try {
    const page = browser.contexts()[0]?.pages()[0]
    assert.ok(page)
    page.setDefaultTimeout(60_000)
    await page.waitForURL(state.url + '/**')
    if (phase === 'before') {
      await page.reload()
    }
    const pin = page.getByLabel('PIN, 6 digits', { exact: true })
    const home = page.getByRole('link', { name: 'Home', exact: true })
    if (phase === 'before') {
      await pin.or(home).waitFor()
    }
    if (phase === 'after' || (await pin.isVisible())) {
      await pin.waitFor()
      await page.screenshot({ path: join(folder, phase + '-locked.png') })
      await enterDesktopPin(pin, VERIFY_PIN)
    }
    await home.waitFor()
    await page.locator('a[href="/statements"]').first().click()
    await page.getByRole('button', { name: /^View statement created / }).click()
    await page.getByText('Verify Seed', { exact: true }).first().waitFor()
    await page.screenshot({ path: join(folder, phase + '-statement.png') })
    const stored = records(dataDir, state.fakes.electrumPort)
    save('stored.json', JSON.stringify(stored, null, 2))
    await page.locator('a[aria-label="Settings"]').click()
    await page.getByRole('button', { name: 'New connection' }).click()
    const sw = page.locator('label.chakra-switch[data-tor]')
    await page.locator('label.chakra-switch[data-tor="off"]').waitFor()
    const input = torInput(dir, previous === undefined ? { dormant: 0, cache: 'expired' } : undefined)
    assert.equal(input.mode, phase === 'before' ? 'fresh' : 'seeded')
    await page.locator('label[for="connection-tor"]').click()
    const result = await observeTor({
      input,
      torMode: 'online',
      pollStatus: async () => readTorStatus(page),
      control: async () => freshControl(appBundle, paths.runDir),
      save: (facts) => {
        save('tor.json', facts)
      },
    })
    assert.equal(result.status.state, 'ready', result.diagnosticSummary)
    assert.equal(result.status.socksReady, true)
    assert.equal(result.status.attempt, 1)
    await page.locator('label.chakra-switch[data-tor="ready"]').waitFor()
    assert.ok(await page.locator('#connection-tor').isChecked())
    await sw.scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(folder, phase + '-ready.png') })
    save('ready.aria.txt', await page.locator('body').ariaSnapshot())
    return stored
  } finally {
    await browser.close()
  }
}

async function quit(state: RunState, log: string) {
  const result = await quitProcessCleanly(state.sentinel, 60_000)
  assert.ok(result.wasRunning && result.exited && !result.survivors.length)
  assert.match(readFileSync(join(paths.logsDir, log), 'utf8'), /verify-shutdown:clean/)
}

// Keep the original fakes, PIN, database, preferred port and verify config.
// Calling launch again would initialize a new profile or rewrite settings.
async function reopen(state: RunState, userData: string) {
  const app = previous === undefined ? state.appBundle : join(paths.runDir, 'candidate.app')
  assert.ok(app !== undefined && state.cdpPort !== undefined)
  if (previous !== undefined) {
    const copy = runCommandResult('ditto', [candidate, app], { env: ChildEnv.with(), timeoutMs: 180_000 })
    assert.equal(copy.status, 0)
  }
  assert.equal(verifyCapableBundleProblem(app), null)
  const info = readBundleProvenance(app)
  assert.ok(info?.commit != null && state.bundle?.commit != null)
  if (previous !== undefined) {
    assert.notEqual(info.commit, state.bundle.commit)
    assert.equal(state.bundle.dirty, false)
  }
  const log = openSync(join(paths.logsDir, 'return.log'), 'wx')
  const { pid } = startGroup(
    join(app, 'Contents/MacOS/Bitcoin Control Center'),
    [
      `--user-data-dir=${userData}`,
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${state.cdpPort}`,
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
    ],
    { env: ChildEnv.with({ BCC_VERIFY_CONFIG: join(paths.runDir, 'verify-config.json') }), cwd: REPO_ROOT, log },
  )
  closeSync(log)
  assert.ok(pid !== undefined)
  const startedAt = processStartTime(pid)
  assert.ok(startedAt !== null)
  const proc = { pid, startedAt, name: 'electron' }
  await recordProcess(paths, proc)
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    assert.ok(isOurProcess(proc), 'Candidate exited')
    const portFile = join(userData, 'port')
    const port = existsSync(portFile) ? Number(readFileSync(portFile, 'utf8')) : 0
    if (port > 0 && portOwnedBy(port, pid) && portOwnedBy(state.cdpPort, pid)) {
      const url = `http://127.0.0.1:${port}`
      const pages = await fetch(`http://127.0.0.1:${state.cdpPort}/json/list`)
        .then(async (r) => r.text())
        .catch(() => '')
      if (pages.includes(url)) {
        const next: RunState = {
          ...state,
          url,
          appBundle: app,
          bundle: { ...info, origin: 'app', source: candidate },
          sentinel: { ...proc, port },
          launchedAt: new Date().toISOString(),
        }
        await writeRunState(paths, next)
        return next
      }
    }
    await wait(250)
  }
  throw new Error('Candidate did not reopen the profile')
}

async function prepare(dir: string) {
  const state = join(dir, 'state')
  const cache = join(dir, 'cached-microdesc-consensus')
  consensusDates(readFileSync(cache, 'utf8'), 'current')
  writeFileSync(state, dormantState(readFileSync(state, 'utf8'), previous === undefined ? 0 : 1))
  if (previous === undefined) {
    const { text, ...archive } = await weeklyConsensus()
    writeFileSync(join(folder, 'archive.json'), JSON.stringify(archive))
    writeFileSync(cache, text)
  }
}

try {
  helper('launch', '--electron', '--app', previous ?? candidate)
  helper('seed')
  helper('doctor')
  const state = requireJsonFile(readRunState(paths))
  assert.ok(state?.userDataDir !== undefined)
  const dir = join(state.userDataDir, 'tor-data')
  const before = await exercise(state, 'before')
  helper('doctor')
  await quit(state, 'electron.log')
  await prepare(dir)
  const next = await reopen(state, state.userDataDir)
  helper('doctor')
  const after = await exercise(next, 'after')
  assert.deepEqual(after, before)
  helper('doctor')
  await quit(next, 'return.log')
  const dates = consensusDates(readFileSync(join(dir, 'cached-microdesc-consensus'), 'utf8'), 'current')
  writeFileSync(join(folder, 'current.json'), JSON.stringify(dates))
} finally {
  helper('cleanup')
}
console.log('PASS', folder)
