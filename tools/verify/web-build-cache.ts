import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { withLock } from './lock'
import { REPO_ROOT, type RunState, processIdentity, sentinelBuildCacheDir, webBuildCacheDir } from './run'

const READY_FILE = '.ready.json'
const SENTINEL_BANNER = [
  "import { createRequire as __sentinelCreateRequire } from 'node:module';",
  "import { fileURLToPath as __sentinelFileURLToPath } from 'node:url';",
  "import { dirname as __sentinelDirname } from 'node:path';",
  'const require = __sentinelCreateRequire(import.meta.url);',
  'const __filename = __sentinelFileURLToPath(import.meta.url);',
  'const __dirname = __sentinelDirname(__filename);',
].join(' ')

const ReadyMarkerSchema = z.object({
  commit: z.string().min(1),
  tree: z.string().min(1),
  desktop: z.boolean(),
  builtAt: z.string().min(1),
})

const SentinelReadyMarkerSchema = z.object({
  commit: z.string().min(1),
  tree: z.string().min(1),
  builtAt: z.string().min(1),
})

export interface WebBuildCacheOptions {
  build: RunState['build']
  desktop: boolean
  outDir: string
  cacheRoot?: string
  buildInto: (stagingDir: string) => void | Promise<void>
  verifyStamp?: () => RunState['build'] | Promise<RunState['build']>
}

export interface WebBuildCacheResult {
  hit: boolean
  key: string
  cacheEntryDir: string
}

export interface SentinelBuildCacheOptions {
  build: RunState['build']
  outDir: string
  cacheRoot?: string
  nodeModulesSource?: string
  buildInto: (stagingDir: string) => void | Promise<void>
  verifyStamp?: () => RunState['build'] | Promise<RunState['build']>
}

export interface SentinelBuildCacheResult {
  hit: boolean
  key: string
  entryPoint: string
  cacheEntryDir: string
}

export function sentinelEsbuildArgs(outfile: string): string[] {
  return [
    'src/cli.ts',
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--sourcemap',
    `--banner:js=${SENTINEL_BANNER}`,
    '--external:@libsql/client',
    '--external:@react-pdf/renderer',
    '--external:react',
    '--external:react-dom',
    '--external:yoga-layout',
    `--outfile=${outfile}`,
  ]
}

export function webBuildCacheKey(build: RunState['build'], desktop: boolean): string {
  return `${build.commit.slice(0, 12)}-${build.tree}-${desktop ? 'desktop' : 'web'}`
}

export function sentinelBuildCacheKey(build: RunState['build']): string {
  return `${build.commit.slice(0, 12)}-${build.tree}-sentinel`
}

function isCacheEntryValid(entryDir: string, build: RunState['build'], desktop: boolean): boolean {
  const readyFile = join(entryDir, READY_FILE)
  const indexFile = join(entryDir, 'index.html')
  if (!existsSync(readyFile) || !existsSync(indexFile)) {
    return false
  }
  try {
    const parsed = parseUnknown(ReadyMarkerSchema, JSON.parse(readFileSync(readyFile, 'utf8')))
    if (parsed.isErr()) {
      return false
    }
    const marker = parsed.unwrap()
    return marker.commit === build.commit && marker.tree === build.tree && marker.desktop === desktop
  } catch {
    return false
  }
}

function swapIntoCache(cacheRoot: string, key: string, stagingDir: string, entryDir: string): void {
  const tombstone = join(cacheRoot, `.old-${key}-${process.pid}-${randomBytes(4).toString('hex')}`)
  let movedOld = false
  if (existsSync(entryDir)) {
    renameSync(entryDir, tombstone)
    movedOld = true
  }
  try {
    renameSync(stagingDir, entryDir)
  } catch (error) {
    if (movedOld && !existsSync(entryDir) && existsSync(tombstone)) {
      renameSync(tombstone, entryDir)
    }
    throw error
  }
  if (movedOld) {
    rmSync(tombstone, { recursive: true, force: true })
  }
}

function copyBuildEntry(entryDir: string, outDir: string): void {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  cpSync(entryDir, outDir, {
    recursive: true,
    filter: (source) => !source.endsWith(`/${READY_FILE}`) && !source.endsWith(`\\${READY_FILE}`),
  })
}

export async function prepareWebBuild(options: WebBuildCacheOptions): Promise<WebBuildCacheResult> {
  const cacheRoot = options.cacheRoot ?? webBuildCacheDir()
  const key = webBuildCacheKey(options.build, options.desktop)
  const entryDir = join(cacheRoot, key)
  if (isCacheEntryValid(entryDir, options.build, options.desktop)) {
    copyBuildEntry(entryDir, options.outDir)
    return { hit: true, key, cacheEntryDir: entryDir }
  }
  mkdirSync(cacheRoot, { recursive: true })
  const lockDir = join(cacheRoot, `${key}.lock`)
  let hit = false
  await withLock(lockDir, { identify: processIdentity }, async () => {
    if (isCacheEntryValid(entryDir, options.build, options.desktop)) {
      hit = true
      return
    }
    const stagingDir = join(cacheRoot, `.staging-${key}-${process.pid}-${randomBytes(4).toString('hex')}`)
    mkdirSync(stagingDir, { recursive: true })
    try {
      await options.buildInto(stagingDir)
      if (options.verifyStamp !== undefined) {
        const postBuild = await options.verifyStamp()
        if (postBuild.commit !== options.build.commit || postBuild.tree !== options.build.tree) {
          throw new Error(
            `Source tree changed during web build (${options.build.commit.slice(0, 8)}/${options.build.tree} -> ${postBuild.commit.slice(0, 8)}/${postBuild.tree}); refusing to publish cache entry ${key}`,
          )
        }
      }
      writeFileSync(
        join(stagingDir, READY_FILE),
        `${JSON.stringify({ commit: options.build.commit, tree: options.build.tree, desktop: options.desktop, builtAt: new Date().toISOString() }, null, 2)}\n`,
      )
      swapIntoCache(cacheRoot, key, stagingDir, entryDir)
    } catch (error) {
      rmSync(stagingDir, { recursive: true, force: true })
      throw error
    }
  })
  copyBuildEntry(entryDir, options.outDir)
  return { hit, key, cacheEntryDir: entryDir }
}

function isSentinelEntryValid(entryDir: string, build: RunState['build']): boolean {
  const readyFile = join(entryDir, READY_FILE)
  const cliFile = join(entryDir, 'cli.js')
  const drizzleDir = join(entryDir, 'drizzle')
  if (!existsSync(readyFile) || !existsSync(cliFile) || !existsSync(drizzleDir)) {
    return false
  }
  try {
    const parsed = parseUnknown(SentinelReadyMarkerSchema, JSON.parse(readFileSync(readyFile, 'utf8')))
    if (parsed.isErr()) {
      return false
    }
    const marker = parsed.unwrap()
    return marker.commit === build.commit && marker.tree === build.tree
  } catch {
    return false
  }
}

function materializeSentinelEntry(entryDir: string, outDir: string, nodeModulesSource: string): string {
  copyBuildEntry(entryDir, outDir)
  writeFileSync(join(outDir, 'package.json'), '{"type":"module"}\n')
  const linkPath = join(outDir, 'node_modules')
  rmSync(linkPath, { recursive: true, force: true })
  if (existsSync(nodeModulesSource)) {
    symlinkSync(nodeModulesSource, linkPath, 'dir')
  }
  return join(outDir, 'cli.js')
}

export async function prepareSentinelBuild(options: SentinelBuildCacheOptions): Promise<SentinelBuildCacheResult> {
  const cacheRoot = options.cacheRoot ?? sentinelBuildCacheDir()
  const key = sentinelBuildCacheKey(options.build)
  const entryDir = join(cacheRoot, key)
  const nodeModulesSource = options.nodeModulesSource ?? join(REPO_ROOT, 'node_modules')
  if (isSentinelEntryValid(entryDir, options.build)) {
    const entryPoint = materializeSentinelEntry(entryDir, options.outDir, nodeModulesSource)
    return { hit: true, key, entryPoint, cacheEntryDir: entryDir }
  }
  mkdirSync(cacheRoot, { recursive: true })
  const lockDir = join(cacheRoot, `${key}.lock`)
  let hit = false
  await withLock(lockDir, { identify: processIdentity }, async () => {
    if (isSentinelEntryValid(entryDir, options.build)) {
      hit = true
      return
    }
    const stagingDir = join(cacheRoot, `.staging-${key}-${process.pid}-${randomBytes(4).toString('hex')}`)
    mkdirSync(stagingDir, { recursive: true })
    try {
      await options.buildInto(stagingDir)
      if (options.verifyStamp !== undefined) {
        const postBuild = await options.verifyStamp()
        if (postBuild.commit !== options.build.commit || postBuild.tree !== options.build.tree) {
          throw new Error(
            `Source tree changed during Sentinel build (${options.build.commit.slice(0, 8)}/${options.build.tree} -> ${postBuild.commit.slice(0, 8)}/${postBuild.tree}); refusing to publish cache entry ${key}`,
          )
        }
      }
      writeFileSync(
        join(stagingDir, READY_FILE),
        `${JSON.stringify({ commit: options.build.commit, tree: options.build.tree, builtAt: new Date().toISOString() }, null, 2)}\n`,
      )
      swapIntoCache(cacheRoot, key, stagingDir, entryDir)
    } catch (error) {
      rmSync(stagingDir, { recursive: true, force: true })
      throw error
    }
  })
  const entryPoint = materializeSentinelEntry(entryDir, options.outDir, nodeModulesSource)
  return { hit, key, entryPoint, cacheEntryDir: entryDir }
}
