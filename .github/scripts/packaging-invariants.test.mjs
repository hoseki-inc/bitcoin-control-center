import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import desktopPackageLock from '../../desktop/package-lock.json' with { type: 'json' }
import desktopPackage from '../../desktop/package.json' with { type: 'json' }

const repository = fileURLToPath(new URL('../../', import.meta.url))
/** @param {string} path */
const read = (path) => readFileSync(new URL(path, `file://${repository}`), 'utf8')

/**
 * Top-level `key: value` pairs of a flat YAML file, comments dropped.
 * @param {string} yaml
 * @returns {Map<string, string>}
 */
function topLevel(yaml) {
  /** @type {Map<string, string>} */
  const pairs = new Map()
  for (const line of yaml.split('\n')) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (match !== null) {
      pairs.set(match[1] ?? '', (match[2] ?? '').replace(/^'(.*)'$/, '$1'))
    }
  }
  return pairs
}

test('the Umbrel manifest keeps its store identity and secure context', () => {
  const app = topLevel(read('umbrel/bitcoin-control-center/umbrel-app.yml'))
  assert.equal(app.get('id'), 'bitcoin-control-center')
  assert.equal(app.get('port'), '3400')
  assert.equal(app.get('manifestVersion'), '2.0')
  assert.equal(app.get('requiresHttps'), 'true')
  assert.equal(app.get('version'), '__VERSION__', 'umbrel/build.sh fills the version; never hardcode it')
  assert.equal(app.has('submission'), false, 'submission belongs only in the getumbrel/umbrel-apps copy')
})

test('the Umbrel compose file keeps the image placeholder and the app port', () => {
  const compose = read('umbrel/bitcoin-control-center/docker-compose.yml')
  assert.match(compose, /^\s+image: __IMAGE__$/m, 'umbrel/build.sh fills the image; never hardcode it')
  assert.match(compose, /^\s+APP_PORT: 3400$/m)
})

test('no Umbrel file moves app data to dataRoot storage, which is unsafe for SQLite WAL', () => {
  for (const path of [
    'umbrel/bitcoin-control-center/umbrel-app.yml',
    'umbrel/bitcoin-control-center/docker-compose.yml',
  ]) {
    assert.doesNotMatch(read(path), /^\s*storage:/m, path)
  }
})

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

/**
 * @param {unknown} value
 * @returns {[string, unknown][]}
 */
const entries = (value) =>
  value instanceof Object ? Object.entries(value).map(([key, item]) => [key, /** @type {unknown} */ (item)]) : []

test('every package.json pins exact dependency versions', () => {
  const files = execFileSync('git', ['ls-files', '*package.json', ':!:**/node_modules/**'], {
    cwd: repository,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((path) => path.endsWith('package.json'))
  assert.ok(files.length > 0)
  /** @type {string[]} */
  const ranges = []
  for (const path of files) {
    /** @type {unknown} */
    const manifest = JSON.parse(read(path))
    for (const [field, section] of entries(manifest)) {
      if (!DEPENDENCY_FIELDS.includes(field)) {
        continue
      }
      for (const [name, version] of entries(section)) {
        const spec = String(version)
        if (/^[\^~<>*]|^latest$|\s-\s|\|\|/.test(spec)) {
          ranges.push(`${path} ${field}.${name}: ${spec}`)
        }
      }
    }
  }
  assert.deepEqual(ranges, [], 'Install with pnpm add -E (or npm install -E in desktop and start9)')
})

test('npm and pnpm save exact versions by default', () => {
  assert.match(read('.npmrc'), /^save-exact=true$/m)
})

test('Windows signing scripts and workflows never hardcode a publisher name while keeping uninstall Publisher', () => {
  const targets = [
    '.github/scripts/sign-windows.ps1',
    '.github/scripts/verify-windows-installer.ps1',
    '.github/scripts/test-windows-signing-negative.ps1',
    '.github/scripts/assemble-desktop-release.mjs',
    '.github/workflows/win-package-verify.yml',
    '.github/workflows/win-sign-rehearsal.yml',
    '.github/workflows/win-sign.yml',
    '.github/workflows/win-sign-passthrough.yml',
    '.github/workflows/release-2-build-candidates.yml',
    '.github/workflows/release-3-create-draft-release.yml',
    'desktop/scripts/win-sign-hook.mjs',
    'desktop/scripts/stage-win-sign-inputs.mjs',
  ]
  for (const path of targets) {
    const text = read(path)
    assert.doesNotMatch(text, /Hoseki,?\s*Inc\.?/i, `${path} must not hardcode Hoseki, Inc.`)
    assert.doesNotMatch(text, /CN=(?!Rehearsal-)/i, `${path} must not hardcode a certificate publisher subject`)
  }
  assert.equal(desktopPackage.author, 'Hoseki, Inc.')
})

test('desktop pins electron-builder and app-builder-lib to 26.18.0 for Windows NSIS signing handoff', () => {
  assert.equal(
    desktopPackage.devDependencies['electron-builder'],
    '26.18.0',
    'Bumping electron-builder requires rerunning the Windows signing rehearsal',
  )
  assert.equal(
    desktopPackageLock.packages['node_modules/app-builder-lib'].version,
    '26.18.0',
    'Bumping app-builder-lib requires rerunning the Windows signing rehearsal',
  )
})
