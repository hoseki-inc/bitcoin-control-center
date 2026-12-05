import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { withLock } from './lock'
import { ChildEnv, type ChildProcess, runAsync } from './process'
import { REPO_ROOT, processIdentity } from './run'

export const BUNDLED_HELPER_COMMANDS = [
  'launch',
  'seed',
  'doctor',
  'query',
  'fault',
  'strike',
  'evidence',
  'cleanup',
  'smoke',
  'emulator',
] as const

export type BundledHelperCommand = (typeof BUNDLED_HELPER_COMMANDS)[number]

const READY_MARKER = '.ready.json'
const STALE_STAGING_MS = 5 * 60_000
const STALE_BUNDLE_MS = 24 * 60 * 60_000

const BundleReadySchema = z.object({
  stamp: z.string().min(1),
  commands: z.array(z.string().min(1)),
  builtAt: z.string().min(1),
})

export const HELPER_ESM_BANNER = [
  "import { createRequire as __verifyCreateRequire } from 'node:module';",
  "import { fileURLToPath as __verifyFileURLToPath } from 'node:url';",
  "import { dirname as __verifyDirname } from 'node:path';",
  'const require = __verifyCreateRequire(import.meta.url);',
  'const __filename = __verifyFileURLToPath(import.meta.url);',
  'const __dirname = __verifyDirname(__filename);',
].join(' ')

const EXTERNAL_PACKAGES = ['playwright-core', 'esbuild', 'vite', 'typescript', 'vitest', 'tiny-secp256k1'] as const

export function helperBundleDirForStamp(stamp: string, repoRoot = REPO_ROOT): string {
  return join(repoRoot, 'verify-output', '.helpers', stamp)
}

export function isHelperBundleDirReady(bundleDir: string, stamp: string): boolean {
  const readyFile = join(bundleDir, READY_MARKER)
  if (!existsSync(readyFile)) {
    return false
  }
  try {
    const parsed = parseUnknown(BundleReadySchema, JSON.parse(readFileSync(readyFile, 'utf8')))
    if (parsed.isErr()) {
      return false
    }
    const marker = parsed.unwrap()
    if (marker.stamp !== stamp) {
      return false
    }
    return BUNDLED_HELPER_COMMANDS.every((cmd) => existsSync(join(bundleDir, `${cmd}.mjs`)))
  } catch {
    return false
  }
}

export function findUnexpectedBundleImportMeta(source: string): string[] {
  const withoutBanner = source.startsWith(HELPER_ESM_BANNER) ? source.slice(HELPER_ESM_BANNER.length) : source
  const withoutAllowed = withoutBanner
    .replace(/resolveRepoRoot\(verifyRepoRootOverride\(\),\s*import\.meta\.dirname\)/g, 'resolveRepoRoot()')
    .replace(/"const require = __sentinelCreateRequire\(import\.meta\.url\);"/g, '""')
    .replace(/"const __filename = __sentinelFileURLToPath\(import\.meta\.url\);"/g, '""')
  const hits: string[] = []
  const lines = withoutAllowed.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (/import\.meta\.(?:dirname|filename|url|resolve)\b/.test(line)) {
      hits.push(`line ${i + 1}: ${line.trim()}`)
    }
  }
  return hits
}

function touchBundleLastUsed(bundleDir: string): void {
  const now = new Date()
  for (const target of [join(bundleDir, READY_MARKER), bundleDir]) {
    try {
      utimesSync(target, now, now)
    } catch {
      continue
    }
  }
}

function bundleLastUsedMs(bundleDir: string): number {
  let latest = statSync(bundleDir).mtimeMs
  try {
    latest = Math.max(latest, statSync(join(bundleDir, READY_MARKER)).mtimeMs)
  } catch {
    return latest
  }
  return latest
}

export function pruneStaleHelperBundles(
  keepStamp: string,
  options: { repoRoot?: string; staleStagingMs?: number; staleBundleMs?: number; nowMs?: number } = {},
): number {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const staleStagingMs = options.staleStagingMs ?? STALE_STAGING_MS
  const staleBundleMs = options.staleBundleMs ?? STALE_BUNDLE_MS
  const nowMs = options.nowMs ?? Date.now()
  const baseDir = join(repoRoot, 'verify-output', '.helpers')
  if (!existsSync(baseDir)) {
    return 0
  }
  let removed = 0
  for (const entry of readdirSync(baseDir)) {
    if (entry === keepStamp) {
      continue
    }
    const fullPath = join(baseDir, entry)
    if (entry.startsWith('.staging-')) {
      try {
        const ageMs = nowMs - statSync(fullPath).mtimeMs
        if (ageMs >= staleStagingMs) {
          rmSync(fullPath, { recursive: true, force: true })
          removed += 1
        }
      } catch {
        continue
      }
      continue
    }
    if (entry.startsWith('.')) {
      continue
    }
    try {
      const ageMs = nowMs - bundleLastUsedMs(fullPath)
      if (ageMs >= staleBundleMs) {
        rmSync(fullPath, { recursive: true, force: true })
        removed += 1
      }
    } catch {
      continue
    }
  }
  return removed
}

export interface EnsureHelperBundlesResult {
  bundleDir: string
  hit: boolean
  durationMs: number
}

export async function ensureHelperBundles(
  stamp: string,
  options: { repoRoot?: string; onSpawn?: (child: ChildProcess) => void } = {},
): Promise<EnsureHelperBundlesResult> {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const t0 = Date.now()
  const baseDir = join(repoRoot, 'verify-output', '.helpers')
  const targetDir = helperBundleDirForStamp(stamp, repoRoot)
  if (isHelperBundleDirReady(targetDir, stamp)) {
    touchBundleLastUsed(targetDir)
    return { bundleDir: targetDir, hit: true, durationMs: Date.now() - t0 }
  }
  mkdirSync(baseDir, { recursive: true })
  const stagingDir = join(baseDir, `.staging-${stamp}-${randomBytes(4).toString('hex')}`)
  mkdirSync(stagingDir, { recursive: true })
  const esbuildBin = join(repoRoot, 'node_modules/.bin/esbuild')
  const entryPoints = BUNDLED_HELPER_COMMANDS.map((cmd) => join('tools/verify', `${cmd}.ts`))
  const args = [
    ...entryPoints,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--out-extension:.js=.mjs',
    '--tsconfig=tools/verify/tsconfig.json',
    `--banner:js=${HELPER_ESM_BANNER}`,
    ...EXTERNAL_PACKAGES.map((pkg) => `--external:${pkg}`),
    `--outdir=${stagingDir}`,
  ]
  try {
    const res = await runAsync(esbuildBin, args, {
      cwd: repoRoot,
      env: ChildEnv.with(),
      timeoutMs: 60_000,
      onSpawn: options.onSpawn,
    })
    if (res.timedOut || res.code !== 0) {
      throw new Error(
        `esbuild helper bundle failed (code=${String(res.code)} timedOut=${String(res.timedOut)}): ${res.stderr.trim() || res.stdout.trim()}`,
      )
    }
    writeFileSync(
      join(stagingDir, READY_MARKER),
      `${JSON.stringify({ stamp, commands: [...BUNDLED_HELPER_COMMANDS], builtAt: new Date().toISOString() }, null, 2)}\n`,
    )
    const published = await withLock(
      join(baseDir, `.lock-${stamp}`),
      { identify: processIdentity, timeoutMs: 30_000 },
      () => {
        if (isHelperBundleDirReady(targetDir, stamp)) {
          touchBundleLastUsed(targetDir)
          rmSync(stagingDir, { recursive: true, force: true })
          return false
        }
        if (existsSync(targetDir)) {
          rmSync(targetDir, { recursive: true, force: true })
        }
        renameSync(stagingDir, targetDir)
        return true
      },
    )
    return { bundleDir: targetDir, hit: !published, durationMs: Date.now() - t0 }
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true })
    throw error
  }
}
