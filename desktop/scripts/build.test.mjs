import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import packageLock from '../package-lock.json' with { type: 'json' }

test('reads the Windows libSQL prebuild version without relying on package exports', () => {
  const script = readFileSync(new URL('../build.sh', import.meta.url), 'utf8')
  const expression = /^\s*LIBSQL_VERSION="\$\(node -p "([^"]+)"\)"$/m.exec(script)?.[1]
  assert.ok(
    expression !== undefined && expression !== '',
    'The build script must resolve the Windows libSQL prebuild version',
  )

  const version = execFileSync(process.execPath, ['-p', expression], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    encoding: 'utf8',
  }).trim()

  assert.equal(version, packageLock.packages['node_modules/libsql'].optionalDependencies['@libsql/win32-x64-msvc'])
})

test('supports --mac-dir ad-hoc bundle builds without requiring Windows Tor binaries', () => {
  const script = readFileSync(new URL('../build.sh', import.meta.url), 'utf8')
  assert.match(script, /--mac\|--mac-dir\|--win\|--all/)
  assert.match(script, /electron-builder --mac --arm64 --dir/)
  assert.match(script, /NEED_MAC_TOR=true/)
  assert.match(script, /NEED_WIN_TOR=true/)
})

test('scopes desktop/node_modules lock-hash caching strictly to --mac-dir', () => {
  const script = readFileSync(new URL('../build.sh', import.meta.url), 'utf8')
  const macDirInstallBlock =
    /if \[\[ "\$TARGET" == --mac-dir \]\]; then\n([\s\S]*?)\nelse\n([\s\S]*?)\nfi\ncorepack pnpm build:desktop:app/.exec(
      script,
    )
  assert.ok(macDirInstallBlock !== null, 'Expected a dedicated --mac-dir install branch before build:desktop:app')
  const macDirBranch = macDirInstallBlock[1] ?? ''
  const releaseBranch = macDirInstallBlock[2] ?? ''
  const outsideBlock = script.replace(macDirInstallBlock[0], '')

  assert.match(macDirBranch, /LOCK_HASH=/)
  assert.match(macDirBranch, /\.bcc-lock-sha256/)
  assert.doesNotMatch(releaseBranch, /shasum|LOCK_HASH|\.bcc-lock-sha256/)
  assert.doesNotMatch(outsideBlock, /shasum|LOCK_HASH|\.bcc-lock-sha256/)
})

test('repackages the signed tree with the pinned NSIS hook before any app rebuild', () => {
  const script = readFileSync(new URL('../build.sh', import.meta.url), 'utf8')
  const config = readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')
  assert.equal(packageLock.packages['node_modules/app-builder-lib'].version, '26.18.0')
  assert.match(config, /signtoolOptions:\s+sign: .\/scripts\/win-sign-hook.mjs\s+signingHashAlgorithms: \[sha256\]/)
  assert.match(
    script.split('corepack pnpm')[0] ?? '',
    /--win-installer[\s\S]*--prepackaged[\s\S]*stage-artifact.mjs win[\s\S]*exit 0/,
  )
  assert.match(script, /BCC_WIN_SIGN_HOOK="capture=/)
})

test('keeps Windows rehearsal jobs key-free and independent of the release publisher', () => {
  for (const workflow of ['ci', 'desktop-runtime', 'win-package-verify', 'win-sign-rehearsal']) {
    const text = readFileSync(new URL(`../../.github/workflows/${workflow}.yml`, import.meta.url), 'utf8')
    const config = execFileSync(
      process.execPath,
      [fileURLToPath(new URL('../node_modules/js-yaml/bin/js-yaml.js', import.meta.url))],
      { input: text, encoding: 'utf8' },
    )
    assert.doesNotMatch(config, /id-token|release-signing|Hoseki, Inc\.|CN=(?!Rehearsal-)/i)
    if (workflow === 'win-sign-rehearsal') {
      assert.doesNotMatch(config, /\b(?:npm|pnpm|node|electron-builder|makensis)\b/)
      assert.match(config, /sign-windows\.ps1 -Mode test -Target inner/)
      assert.match(config, /sign-windows\.ps1 -Mode test -Target installer/)
    }
  }
  for (const script of ['sign-windows', 'verify-windows-installer']) {
    const text = readFileSync(new URL(`../../.github/scripts/${script}.ps1`, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /Hoseki, Inc\.|CN=(?!Rehearsal-)/i)
  }
})

test('waits for Windows smoke exit code and retries temp cleanup without masking smoke results', () => {
  const smoke = readFileSync(new URL('./smoke.mjs', import.meta.url), 'utf8')
  const workflow = readFileSync(new URL('../../.github/workflows/desktop-runtime.yml', import.meta.url), 'utf8')
  assert.match(smoke, /rmSync\(data,\s*\{[^}]*maxRetries:\s*10,\s*retryDelay:\s*500\s*\}\)/)
  assert.match(workflow, /smoke\.mjs \(Join-Path \$app 'resources'\) \| Out-Host/)
})
