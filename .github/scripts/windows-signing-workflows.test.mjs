import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'

const repository = fileURLToPath(new URL('../../', import.meta.url))
const jsYamlBin = fileURLToPath(new URL('../../desktop/node_modules/js-yaml/bin/js-yaml.js', import.meta.url))
const forbiddenSignTools = /\b(?:npm|pnpm|npx|node|electron-builder|makensis)\b/i
const forbiddenSetupActions = /^(?:actions\/setup-node(?:@|$)|\.\/\.github\/actions\/setup(?:$|\/))/

function asRecord(value = /** @type {unknown} */ (undefined)) {
  if (!(value instanceof Object) || Array.isArray(value)) {
    return undefined
  }
  return new Map(Object.entries(value).map(([key, item]) => [key, /** @type {unknown} */ (item)]))
}

function asArray(value = /** @type {unknown} */ (undefined)) {
  return Array.isArray(value) ? value.map((item) => /** @type {unknown} */ (item)) : []
}

function asString(value = /** @type {unknown} */ (undefined)) {
  return Object.prototype.toString.call(value) === '[object String]' ? String(value) : ''
}

function parseWorkflowYaml(text = '', label = 'workflow') {
  const json = execFileSync(process.execPath, [jsYamlBin], { input: text, encoding: 'utf8' })
  const parsed = asRecord(/** @type {unknown} */ (JSON.parse(json)))
  assert.ok(parsed !== undefined, `Failed to parse workflow ${label}`)
  return parsed
}

function loadWorkflow(name = '') {
  const path = new URL(`.github/workflows/${name}`, `file://${repository}`)
  return parseWorkflowYaml(readFileSync(path, 'utf8'), name)
}

function jobsOf(workflow = new Map()) {
  const jobs = asRecord(workflow.get('jobs'))
  assert.ok(jobs !== undefined, 'Workflow is missing jobs')
  return [...jobs.entries()].map(([id, raw]) => {
    const job = asRecord(raw)
    assert.ok(job !== undefined, `Job ${id} must be an object`)
    return { id, job }
  })
}

function stepsOf(job = new Map()) {
  return asArray(job.get('steps')).map((raw) => asRecord(raw) ?? new Map())
}

function assertPermissionsBoundary(
  rawPermissions = /** @type {unknown} */ (undefined),
  context = '',
  allowIdToken = false,
  requireContentsReadOnly = false,
) {
  if (rawPermissions === undefined) {
    assert.equal(requireContentsReadOnly, false, `${context} must declare explicit permissions: { contents: read }`)
    return
  }
  const scalar = asString(rawPermissions)
  if (scalar !== '') {
    assert.notEqual(scalar, 'write-all', `${context} must not grant write-all (implies id-token: write)`)
    assert.equal(
      requireContentsReadOnly,
      false,
      `${context} must declare explicit { contents: read }, not scalar "${scalar}"`,
    )
    assert.equal(scalar, 'read-all', `${context} has unexpected scalar permissions "${scalar}"`)
    return
  }
  const map = asRecord(rawPermissions)
  assert.ok(map !== undefined, `${context} permissions must be a valid mapping`)
  if (!allowIdToken) {
    assert.equal(map.has('id-token'), false, `${context} must not declare id-token permission`)
  }
  if (requireContentsReadOnly) {
    assert.deepEqual(
      [...map.entries()],
      [['contents', 'read']],
      `${context} must declare only contents: read permissions`,
    )
  }
}

function assertKeyFreeWorkflow(name = '', workflow = new Map()) {
  assertPermissionsBoundary(workflow.get('permissions'), name, false, true)
  for (const { id, job } of jobsOf(workflow)) {
    if (job.get('permissions') !== undefined) {
      assertPermissionsBoundary(job.get('permissions'), `${name}:${id}`, false, true)
    }
    assert.equal(job.get('secrets'), undefined, `${name}:${id} must not forward secrets`)
    assert.doesNotMatch(
      JSON.stringify(job.get('environment') ?? ''),
      /release-signing/i,
      `${name}:${id} must not reference release-signing environment`,
    )
    const withMap = asRecord(job.get('with'))
    if (withMap !== undefined) {
      assert.doesNotMatch(
        JSON.stringify(withMap.get('environment') ?? ''),
        /release-signing/i,
        `${name}:${id} must not pass release-signing environment`,
      )
    }
  }
}

function assertIsolatedSignJob(workflowName = '', jobId = '', job = new Map()) {
  const steps = stepsOf(job)
  assert.ok(steps.length > 0, `${workflowName}:${jobId} must define steps`)
  const checkoutSteps = steps.filter((step) => asString(step.get('uses')).startsWith('actions/checkout@'))
  assert.equal(checkoutSteps.length, 1, `${workflowName}:${jobId} must have exactly one checkout step`)
  const checkoutWith = asRecord(checkoutSteps[0]?.get('with'))
  assert.ok(checkoutWith !== undefined, `${workflowName}:${jobId} checkout must specify with`)
  assert.equal(checkoutWith.get('persist-credentials'), false, `${workflowName}:${jobId} must not persist credentials`)
  assert.equal(
    checkoutWith.get('sparse-checkout-cone-mode'),
    false,
    `${workflowName}:${jobId} must disable sparse-checkout cone mode`,
  )
  assert.equal(
    asString(checkoutWith.get('sparse-checkout')).trim(),
    '.github/scripts/sign-windows.ps1',
    `${workflowName}:${jobId} must sparse-checkout only .github/scripts/sign-windows.ps1`,
  )

  for (const step of steps) {
    const uses = asString(step.get('uses'))
    const run = asString(step.get('run'))
    assert.doesNotMatch(
      uses,
      forbiddenSetupActions,
      `${workflowName}:${jobId} must not set up Node or repository tooling (${uses})`,
    )
    assert.doesNotMatch(
      uses,
      forbiddenSignTools,
      `${workflowName}:${jobId} must not invoke build/packaging tools via uses (${uses})`,
    )
    assert.doesNotMatch(
      run,
      forbiddenSignTools,
      `${workflowName}:${jobId} must not run npm, pnpm, npx, node, electron-builder, or makensis`,
    )
  }
}

test('Windows sign jobs isolate checkout to sign-windows.ps1 and never run Node, npm, or packaging tools', () => {
  for (const name of ['win-sign-rehearsal.yml', 'win-sign.yml', 'win-sign-passthrough.yml']) {
    const workflow = loadWorkflow(name)
    const jobs = new Map(jobsOf(workflow).map(({ id, job }) => [id, job]))
    for (const signJobId of ['sign-inner', 'sign-installer']) {
      const signJob = jobs.get(signJobId)
      assert.ok(signJob !== undefined, `${name} must define ${signJobId}`)
      assertIsolatedSignJob(name, signJobId, signJob)
    }
  }
})

test('rehearsal, passthrough, packaging, desktop-runtime, and CI workflows stay key-free with explicit contents: read only', () => {
  for (const name of [
    'ci.yml',
    'desktop-runtime.yml',
    'win-package-verify.yml',
    'win-sign-rehearsal.yml',
    'win-sign-passthrough.yml',
  ]) {
    assertKeyFreeWorkflow(name, loadWorkflow(name))
  }
})

test('permissions boundary rejects write-all, unknown scalars, secrets forwarding, and disallowed id-token grants', () => {
  assert.throws(() => {
    assertKeyFreeWorkflow(
      'synthetic.yml',
      parseWorkflowYaml('permissions: write-all\njobs:\n  a:\n    runs-on: ubuntu-latest\n'),
    )
  }, /write-all/)
  assert.throws(() => {
    assertKeyFreeWorkflow(
      'synthetic.yml',
      parseWorkflowYaml(
        'permissions:\n  contents: read\njobs:\n  a:\n    permissions: write-all\n    runs-on: ubuntu-latest\n',
      ),
    )
  }, /write-all/)
  assert.throws(() => {
    assertKeyFreeWorkflow(
      'synthetic.yml',
      parseWorkflowYaml('permissions: read-all\njobs:\n  a:\n    runs-on: ubuntu-latest\n'),
    )
  }, /explicit \{ contents: read \}/)
  assert.throws(() => {
    assertPermissionsBoundary('custom-grant', 'synthetic.yml', false, false)
  }, /unexpected scalar permissions/)
  assert.throws(() => {
    assertKeyFreeWorkflow(
      'synthetic.yml',
      parseWorkflowYaml(
        'permissions:\n  contents: read\njobs:\n  a:\n    permissions:\n      contents: read\n      id-token: write\n    runs-on: ubuntu-latest\n',
      ),
    )
  }, /must not declare id-token/)
  assert.throws(() => {
    assertKeyFreeWorkflow(
      'synthetic.yml',
      parseWorkflowYaml(
        'permissions:\n  contents: read\njobs:\n  a:\n    uses: ./.github/workflows/other.yml\n    secrets: inherit\n',
      ),
    )
  }, /must not forward secrets/)
  assert.doesNotThrow(() => {
    assertKeyFreeWorkflow(
      'synthetic.yml',
      parseWorkflowYaml('permissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest\n'),
    )
  })
})

test('only explicitly allowed workflow:job pairs may declare id-token or reference release-signing, and none may grant write-all', () => {
  const idTokenAllowedJobs = new Set([
    'win-sign.yml:sign-inner',
    'win-sign.yml:sign-installer',
    'release-2-build-candidates.yml:win-sign',
    'release-3-create-draft-release.yml:win-sign',
    'release-3-create-draft-release.yml:publish-image',
  ])
  const releaseEnvAllowedJobs = new Set([
    'mac-sign.yml:sign',
    'startos-sign.yml:sign',
    'win-sign.yml:sign-inner',
    'win-sign.yml:sign-installer',
    'release-2-build-candidates.yml:sign',
    'release-2-build-candidates.yml:mac-sign',
    'release-2-build-candidates.yml:win-sign',
    'release-3-create-draft-release.yml:startos-sign',
    'release-3-create-draft-release.yml:mac-sign',
    'release-3-create-draft-release.yml:win-sign',
  ])
  const dir = fileURLToPath(new URL('.github/workflows', `file://${repository}`))
  const files = readdirSync(dir).filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  assert.ok(files.length > 0)
  for (const name of files) {
    const workflow = loadWorkflow(name)
    assertPermissionsBoundary(workflow.get('permissions'), name, false, false)
    for (const { id, job } of jobsOf(workflow)) {
      const pair = `${name}:${id}`
      assertPermissionsBoundary(job.get('permissions'), pair, idTokenAllowedJobs.has(pair), false)
      const envText = JSON.stringify(job.get('environment') ?? '')
      const withEnvText = JSON.stringify(asRecord(job.get('with'))?.get('environment') ?? '')
      if (/release-signing/i.test(envText) || /release-signing/i.test(withEnvText)) {
        assert.ok(releaseEnvAllowedJobs.has(pair), `${pair} is not allowed to use release-signing`)
      }
    }
  }
})

test('win-sign.yml binds outputs to verify, isolates OIDC login, and enforces branch checks', () => {
  const workflow = loadWorkflow('win-sign.yml')
  const onCall = asRecord(asRecord(workflow.get('on'))?.get('workflow_call'))
  assert.ok(onCall !== undefined)
  const outputs = asRecord(onCall.get('outputs'))
  assert.ok(outputs !== undefined)
  for (const key of ['artifact-id', 'sha256', 'signing-mode', 'publisher', 'report-sha256']) {
    const val = asString(asRecord(outputs.get(key))?.get('value'))
    assert.match(val, /^\$\{\{\s*jobs\.verify\.outputs\./, `win-sign.yml output ${key} must come from verify`)
  }
  const jobs = new Map(jobsOf(workflow).map(({ id, job }) => [id, job]))
  for (const signJobId of ['sign-inner', 'sign-installer']) {
    const job = jobs.get(signJobId)
    assert.ok(job !== undefined)
    assert.equal(
      asString(job.get('if')),
      "github.ref == 'refs/heads/main' && inputs.environment == 'release-signing'",
      `win-sign.yml:${signJobId} must gate OIDC execution on main and release-signing`,
    )
    assert.equal(asString(job.get('environment')), '${{ inputs.environment }}')
    const steps = stepsOf(job)
    const loginSteps = steps.filter((s) => asString(s.get('uses')).startsWith('azure/login@'))
    assert.equal(loginSteps.length, 1, `win-sign.yml:${signJobId} must have one pinned azure/login step`)
    assert.match(asString(loginSteps[0]?.get('uses')), /^azure\/login@[a-f0-9]{40}$/)
    assert.equal(asString(loginSteps[0]?.get('if')), "steps.config.outputs.signing_mode == 'azure'")
    const runs = steps.map((s) => asString(s.get('run'))).join('\n')
    assert.match(runs, /refs\/heads\/main/)
    assert.match(runs, /az logout/)
  }
})

test('Release 2 and Release 3 gate OIDC signing on main, isolate branch passthrough, and check output hashes', () => {
  /** @param {Map<string, unknown>} job */
  const needsList = (job) => {
    const raw = job.get('needs')
    return Array.isArray(raw) ? raw.map((item) => asString(item)) : [asString(raw)]
  }

  const r2 = loadWorkflow('release-2-build-candidates.yml')
  const r2Jobs = new Map(jobsOf(r2).map(({ id, job }) => [id, job]))
  assert.equal(asRecord(r2Jobs.get('desktop')?.get('with'))?.get('stage-win-sign-inputs'), true)
  const r2WinSign = r2Jobs.get('win-sign')
  assert.ok(r2WinSign !== undefined)
  assert.equal(
    asString(r2WinSign.get('if')),
    "github.ref == 'refs/heads/main'",
    'Release 2 win-sign must only run on main so non-main refs never get id-token: write',
  )
  assert.equal(asString(r2WinSign.get('uses')), './.github/workflows/win-sign.yml')
  assert.equal(asString(asRecord(r2WinSign.get('with'))?.get('environment')), 'release-signing')
  assert.ok(needsList(r2WinSign).includes('desktop'))
  assert.ok(needsList(r2WinSign).includes('build'))
  assert.match(asString(asRecord(r2WinSign.get('with'))?.get('signed-artifact')), /^Bitcoin-Control-Center-/)

  const r2Passthrough = r2Jobs.get('win-passthrough')
  assert.ok(r2Passthrough !== undefined, 'Release 2 must define a key-free win-passthrough job for non-main refs')
  assert.equal(asString(r2Passthrough.get('if')), "github.ref != 'refs/heads/main'")
  assert.equal(asString(r2Passthrough.get('uses')), './.github/workflows/win-sign-passthrough.yml')
  assertPermissionsBoundary(
    r2Passthrough.get('permissions'),
    'release-2-build-candidates.yml:win-passthrough',
    false,
    true,
  )
  assert.ok(needsList(r2Passthrough).includes('desktop'))
  assert.ok(needsList(r2Passthrough).includes('build'))
  assert.match(asString(asRecord(r2Passthrough.get('with'))?.get('signed-artifact')), /^Bitcoin-Control-Center-/)

  const r2Assemble = r2Jobs.get('assemble')
  assert.ok(r2Assemble !== undefined)
  assert.ok(needsList(r2Assemble).includes('win-sign'))
  assert.ok(needsList(r2Assemble).includes('win-passthrough'))
  const r2AssembleIf = asString(r2Assemble.get('if'))
  assert.match(
    r2AssembleIf,
    /github\.ref == 'refs\/heads\/main' && needs\.win-sign\.result == 'success' && needs\.win-passthrough\.result == 'skipped'/,
  )
  assert.match(
    r2AssembleIf,
    /github\.ref != 'refs\/heads\/main' && needs\.win-passthrough\.result == 'success' && needs\.win-sign\.result == 'skipped'/,
  )
  const r2AssembleText = JSON.stringify(r2Assemble.get('steps') ?? [])
  assert.match(r2AssembleText, /needs\.win-sign\.outputs\.artifact-id/)
  assert.match(r2AssembleText, /needs\.win-passthrough\.outputs\.artifact-id/)
  assert.match(r2AssembleText, /needs\.win-sign\.outputs\.sha256/)
  assert.match(r2AssembleText, /needs\.win-passthrough\.outputs\.sha256/)

  const r3 = loadWorkflow('release-3-create-draft-release.yml')
  const r3Jobs = new Map(jobsOf(r3).map(({ id, job }) => [id, job]))
  assert.equal(asRecord(r3Jobs.get('desktop')?.get('with'))?.get('stage-win-sign-inputs'), true)
  const r3WinSign = r3Jobs.get('win-sign')
  assert.ok(r3WinSign !== undefined)
  assert.equal(
    asString(r3WinSign.get('if')),
    "github.ref == 'refs/heads/main'",
    'Release 3 win-sign must gate OIDC execution on main',
  )
  assert.equal(asString(r3WinSign.get('uses')), './.github/workflows/win-sign.yml')
  for (const dep of ['source', 'verify', 'desktop']) {
    assert.ok(needsList(r3WinSign).includes(dep), `Release 3 win-sign must need ${dep}`)
  }
  assert.equal(asString(asRecord(r3WinSign.get('with'))?.get('environment')), 'release-signing')
  assert.match(asString(asRecord(r3WinSign.get('with'))?.get('signed-artifact')), /^Bitcoin-Control-Center-/)

  const r3Assemble = r3Jobs.get('assemble')
  assert.ok(r3Assemble !== undefined)
  assert.ok(needsList(r3Assemble).includes('win-sign'))
  const r3AssembleText = JSON.stringify(r3Assemble.get('steps') ?? [])
  assert.match(r3AssembleText, /needs\.win-sign\.outputs\.artifact-id/)
  assert.match(r3AssembleText, /needs\.win-sign\.outputs\.sha256/)
  assert.match(r3AssembleText, /--append-notes artifacts\/GITHUB_RELEASE_NOTES\.md/)

  const r3Publish = r3Jobs.get('publish')
  assert.ok(r3Publish !== undefined)
  assert.ok(needsList(r3Publish).includes('win-sign'))
  const r3PublishText = JSON.stringify(r3Publish.get('steps') ?? [])
  assert.match(r3PublishText, /needs\.win-sign\.outputs\.sha256/)
  assert.match(r3PublishText, /needs\.win-sign\.outputs\.signing-mode/)
})

test('win-package-verify.yml validates unknown steps, builds both upgrade fixtures, and verifies hash-bound inputs', () => {
  const workflow = loadWorkflow('win-package-verify.yml')
  const jobs = new Map(jobsOf(workflow).map(({ id, job }) => [id, job]))

  const invalidStep = jobs.get('invalid-step')
  assert.ok(invalidStep !== undefined, 'win-package-verify.yml must reject unknown step values')
  assert.match(asString(invalidStep.get('if')), /inputs\.step != 'package' && inputs\.step != 'verify'/)
  assert.ok(
    stepsOf(invalidStep).some((step) => /\bexit 1\b/.test(asString(step.get('run')))),
    'invalid-step must exit 1',
  )

  const pkg = jobs.get('package')
  assert.ok(pkg !== undefined)
  const pkgRuns = stepsOf(pkg)
    .map((step) => asString(step.get('run')))
    .join('\n')
  assert.match(pkgRuns, /bash desktop\/build\.sh --win-installer desktop\/release\/win-unpacked/)
  assert.match(pkgRuns, /-c\.extraMetadata\.version=0\.0\.1/)
  assert.match(pkgRuns, /-c\.buildVersion=0\.0\.1/)
  assert.match(pkgRuns, /same-version-baseline-revision\\n'\s+>>\s+release\/win-unpacked\/LICENSE\.electron\.txt/)
  assert.doesNotMatch(pkgRuns, /[^>]>\s*release\/win-unpacked\/LICENSE\.electron\.txt/)
  assert.match(pkgRuns, /Bitcoin-Control-Center-same-version-fixture-win-x64/)
  assert.match(pkgRuns, /git diff --exit-code/)

  const verify = jobs.get('verify')
  assert.ok(verify !== undefined)
  const downloads = stepsOf(verify)
    .filter((step) => asString(step.get('uses')).startsWith('actions/download-artifact@'))
    .map((step) => asRecord(step.get('with')) ?? new Map())
  const downloadedIds = downloads.map((w) => asString(w.get('artifact-ids')))
  for (const expected of [
    '${{ inputs.signed-id }}',
    '${{ inputs.installer-id }}',
    '${{ inputs.upgrade-fixture-id }}',
    '${{ inputs.same-version-fixture-id }}',
    '${{ inputs.unsigned-installer-id }}',
  ]) {
    assert.ok(downloadedIds.includes(expected), `verify must download ${expected} by artifact-ids`)
  }
})

test('win-sign-rehearsal.yml runs test-mode signing and all asserted negative tests without Node/npm', () => {
  const workflow = loadWorkflow('win-sign-rehearsal.yml')
  const jobs = new Map(jobsOf(workflow).map(({ id, job }) => [id, job]))

  const signInnerRuns = stepsOf(jobs.get('sign-inner') ?? new Map())
    .map((step) => asString(step.get('run')))
    .join('\n')
  const signInstallerRuns = stepsOf(jobs.get('sign-installer') ?? new Map())
    .map((step) => asString(step.get('run')))
    .join('\n')
  assert.match(signInnerRuns, /sign-windows\.ps1 -Mode test -Target inner/)
  assert.match(signInstallerRuns, /sign-windows\.ps1 -Mode test -Target installer/)

  const negative = jobs.get('negative-tests')
  assert.ok(negative !== undefined, 'win-sign-rehearsal.yml must define negative-tests')
  const negativeRuns = stepsOf(negative)
    .map((step) => asString(step.get('run')))
    .join('\n')
  assert.doesNotMatch(negativeRuns, forbiddenSignTools)
  assert.match(negativeRuns, /test-windows-signing-unit\.ps1\b/)
  for (const name of [
    'tamper-installer',
    'tamper-tor',
    'swap-uninstaller',
    'corrupt-manifest',
    'corrupt-tar',
    'extra-pe',
    'tamper-non-pe',
  ]) {
    assert.match(
      negativeRuns,
      new RegExp(`test-windows-signing-negative\\.ps1 -Case ${name}\\b`),
      `negative-tests must execute -Case ${name}`,
    )
  }
})

test('all Windows signing and rehearsal uploaded artifacts use the Bitcoin-Control-Center- prefix for PR cleanup', () => {
  for (const name of [
    'desktop-runtime.yml',
    'win-package-verify.yml',
    'win-sign-rehearsal.yml',
    'win-sign.yml',
    'win-sign-passthrough.yml',
  ]) {
    const workflow = loadWorkflow(name)
    const signedArtifactInput = asRecord(
      asRecord(asRecord(asRecord(workflow.get('on'))?.get('workflow_call'))?.get('inputs'))?.get('signed-artifact'),
    )
    const defaultSignedArtifact = asString(signedArtifactInput?.get('default'))
    for (const { id, job } of jobsOf(workflow)) {
      for (const step of stepsOf(job)) {
        if (!asString(step.get('uses')).startsWith('actions/upload-artifact@')) {
          continue
        }
        const rawName = asString(asRecord(step.get('with'))?.get('name'))
        const artifactName =
          rawName === '${{ inputs.signed-artifact }}' && defaultSignedArtifact !== '' ? defaultSignedArtifact : rawName
        assert.match(
          artifactName,
          /^Bitcoin-Control-Center-/,
          `${name}:${id} uploaded artifact "${artifactName}" must start with Bitcoin-Control-Center-`,
        )
      }
    }
  }
})
