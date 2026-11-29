import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { prepareSentinelBuild, prepareWebBuild, sentinelBuildCacheKey, webBuildCacheKey } from './web-build-cache'

describe('webBuildCache', () => {
  it('reuses a cached build for the same commit, tree and desktop mode, and rebuilds when tree or mode changes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-web-cache-'))
    try {
      const cacheRoot = join(root, 'cache')
      const out1 = join(root, 'out1')
      const out2 = join(root, 'out2')
      const out3 = join(root, 'out3')
      const out4 = join(root, 'out4')
      let builds = 0
      const buildA = { commit: '1234567890abcdef', tree: 'aaaa1111bbbb2222', dirty: false }
      const buildB = { commit: '1234567890abcdef', tree: 'cccc3333dddd4444', dirty: true }

      const first = await prepareWebBuild({
        build: buildA,
        desktop: false,
        outDir: out1,
        cacheRoot,
        buildInto: (staging) => {
          builds += 1
          writeFileSync(join(staging, 'index.html'), `<html>build-${builds}</html>`)
        },
      })
      assert.equal(first.hit, false)
      assert.equal(builds, 1)
      assert.equal(readFileSync(join(out1, 'index.html'), 'utf8'), '<html>build-1</html>')
      assert.equal(existsSync(join(out1, '.ready.json')), false)

      const second = await prepareWebBuild({
        build: buildA,
        desktop: false,
        outDir: out2,
        cacheRoot,
        buildInto: () => {
          builds += 1
        },
      })
      assert.equal(second.hit, true)
      assert.equal(builds, 1)
      assert.equal(readFileSync(join(out2, 'index.html'), 'utf8'), '<html>build-1</html>')

      const desktop = await prepareWebBuild({
        build: buildA,
        desktop: true,
        outDir: out3,
        cacheRoot,
        buildInto: (staging) => {
          builds += 1
          writeFileSync(join(staging, 'index.html'), `<html>desktop-${builds}</html>`)
        },
      })
      assert.equal(desktop.hit, false)
      assert.equal(builds, 2)
      assert.notEqual(webBuildCacheKey(buildA, false), webBuildCacheKey(buildA, true))
      assert.equal(readFileSync(join(out3, 'index.html'), 'utf8'), '<html>desktop-2</html>')

      const changedTree = await prepareWebBuild({
        build: buildB,
        desktop: false,
        outDir: out4,
        cacheRoot,
        buildInto: (staging) => {
          builds += 1
          writeFileSync(join(staging, 'index.html'), `<html>tree-b-${builds}</html>`)
        },
      })
      assert.equal(changedTree.hit, false)
      assert.equal(builds, 3)
      assert.equal(readFileSync(join(out4, 'index.html'), 'utf8'), '<html>tree-b-3</html>')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('serializes concurrent builds for the same key so only one build executes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-web-cache-conc-'))
    try {
      const cacheRoot = join(root, 'cache')
      const build = { commit: 'abcdef1234567890', tree: '9999888877776666', dirty: false }
      let builds = 0
      const results = await Promise.all(
        [0, 1, 2, 3].map(async (index) =>
          prepareWebBuild({
            build,
            desktop: false,
            outDir: join(root, `out-${index}`),
            cacheRoot,
            buildInto: async (staging) => {
              builds += 1
              await new Promise((done) => {
                setTimeout(done, 50)
              })
              writeFileSync(join(staging, 'index.html'), '<html>shared</html>')
            },
          }),
        ),
      )
      assert.equal(builds, 1)
      assert.equal(results.filter((entry) => !entry.hit).length, 1)
      assert.equal(results.filter((entry) => entry.hit).length, 3)
      for (const index of [0, 1, 2, 3]) {
        assert.equal(readFileSync(join(root, `out-${index}`, 'index.html'), 'utf8'), '<html>shared</html>')
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('caches Sentinel bundles by commit and tree stamp and invalidates on tree change', async () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-sentinel-cache-'))
    try {
      const cacheRoot = join(root, 'cache')
      const fakeNm = join(root, 'nm')
      mkdirSync(fakeNm, { recursive: true })
      const buildA = { commit: '1122334455667788', tree: 'aaaa1111bbbb2222', dirty: false }
      const buildB = { commit: '1122334455667788', tree: 'cccc3333dddd4444', dirty: true }
      let builds = 0
      const out1 = join(root, 's1')
      const first = await prepareSentinelBuild({
        build: buildA,
        outDir: out1,
        cacheRoot,
        nodeModulesSource: fakeNm,
        buildInto: (staging) => {
          builds += 1
          writeFileSync(join(staging, 'cli.js'), `export const v = ${builds}\n`)
          mkdirSync(join(staging, 'drizzle'), { recursive: true })
          writeFileSync(join(staging, 'drizzle', 'meta.json'), '{}')
        },
      })
      assert.equal(first.hit, false)
      assert.equal(first.key, sentinelBuildCacheKey(buildA))
      assert.equal(existsSync(first.entryPoint), true)
      assert.equal(existsSync(join(out1, 'package.json')), true)
      assert.equal(existsSync(join(out1, 'node_modules')), true)
      assert.equal(existsSync(join(out1, '.ready.json')), false)

      const out2 = join(root, 's2')
      const second = await prepareSentinelBuild({
        build: buildA,
        outDir: out2,
        cacheRoot,
        nodeModulesSource: fakeNm,
        buildInto: () => {
          builds += 1
        },
      })
      assert.equal(second.hit, true)
      assert.equal(builds, 1)

      const out3 = join(root, 's3')
      const third = await prepareSentinelBuild({
        build: buildB,
        outDir: out3,
        cacheRoot,
        nodeModulesSource: fakeNm,
        buildInto: (staging) => {
          builds += 1
          writeFileSync(join(staging, 'cli.js'), `export const v = ${builds}\n`)
          mkdirSync(join(staging, 'drizzle'), { recursive: true })
        },
      })
      assert.equal(third.hit, false)
      assert.equal(builds, 2)
      assert.equal(readFileSync(third.entryPoint, 'utf8'), 'export const v = 2\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses to publish web or Sentinel cache entries when the source stamp changes mid-build', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bcc-web-cache-stamp-'))
    const cacheRoot = join(root, 'cache')
    const buildA = { commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', tree: '1111111111111111', dirty: false }
    const buildB = { commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', tree: '2222222222222222', dirty: true }
    try {
      await assert.rejects(
        prepareWebBuild({
          build: buildA,
          desktop: false,
          outDir: join(root, 'out-web'),
          cacheRoot,
          buildInto: (staging) => {
            writeFileSync(join(staging, 'index.html'), '<html>stale</html>')
          },
          verifyStamp: () => buildB,
        }),
        /Source tree changed during web build/,
      )
      assert.equal(existsSync(join(cacheRoot, webBuildCacheKey(buildA, false))), false)

      await assert.rejects(
        prepareSentinelBuild({
          build: buildA,
          outDir: join(root, 'out-sentinel'),
          cacheRoot,
          buildInto: (staging) => {
            writeFileSync(join(staging, 'cli.js'), 'export {}')
            mkdirSync(join(staging, 'drizzle'), { recursive: true })
          },
          verifyStamp: () => buildB,
        }),
        /Source tree changed during Sentinel build/,
      )
      assert.equal(existsSync(join(cacheRoot, sentinelBuildCacheKey(buildA))), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
