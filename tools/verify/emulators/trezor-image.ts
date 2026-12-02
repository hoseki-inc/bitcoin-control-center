import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Err, Ok, type Result } from '@hoseki/packages/result'
import { parseUnknown } from '@hoseki/packages/result/lib/parse'
import { z } from 'zod'
import { withLock } from '../lock'
import {
  type DockerCommandRunner,
  type DockerDaemon,
  REPO_ROOT,
  type TrezorModel,
  processIdentity,
  runDocker,
} from '../run'

// Single pin table for the official Trezor core emulator binaries (firmware 2.13.1) and the local runtime image.
// Binaries are cached per (arch, model) on the host, checked against their pinned SHA-256 on every download and
// every cache hit, and copied into each container with `docker cp` (never bind-mounted).

export const TREZOR_FIRMWARE_VERSION = '2.13.1'
export const TREZOR_FIRMWARE_TAG = `core/v${TREZOR_FIRMWARE_VERSION}`
export const TREZOR_FIRMWARE_REPO = 'https://github.com/trezor/trezor-firmware.git'
export const TREZOR_FIRMWARE_COMMIT = '4289e23b317e98ab6a5e8237723e0cd57f44934c'
export const TREZOR_TREZORLIB_VERSION = '0.20.3'

export const TREZOR_BASE_IMAGE =
  'debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0'
export const TREZOR_APT_SNAPSHOT = '20261123T000000Z'
export const TREZOR_IMAGE_REPO = 'bcc-verify-trezor-runtime'

export const TREZOR_ARCHES = ['arm64', 'amd64'] as const
export type TrezorArch = (typeof TREZOR_ARCHES)[number]

export const TREZOR_INTERNAL_MODELS: Readonly<Record<TrezorModel, 'T3T1' | 'T3B1' | 'T2T1'>> = {
  safe5: 'T3T1',
  safe3: 'T3B1',
  modelt: 'T2T1',
}

export const TREZOR_EMU_BASE_URL = 'https://data.trezor.io/dev/firmware/releases/emulators-new'

/** Pinned SHA-256 of each unmodified official 2.13.1 Unix emulator ELF, per (arch, model). */
export const PINNED_TREZOR_EMU_SHA256: Readonly<Record<TrezorArch, Readonly<Record<TrezorModel, string>>>> = {
  arm64: {
    safe5: '187acee1c3178f2509db9123d7663a31de3271dde871256be82b69de3d01c1b0',
    safe3: '9fff3256d26ac566abc928fdd51a5e0c04c3218808b5111ab36f393e63274792',
    modelt: '6068cd7b73e9d256e2695449f214516598dab99c9f21d6d7dae41fa0a8f54ad8',
  },
  amd64: {
    safe5: 'd3354da1ba54ac018c2c86c2686598e403ef235fc052a233c101ef461692729f',
    safe3: '05f30ffdf553ef7c5f9293f9f3b062f2f42a11fb5d3e167d886f81f73ac4e9e8',
    modelt: 'b19a32726e42a39170e4cd10c60772c38a87d3ef69faff30e8b7e0bba5bd2623',
  },
}

export const TREZOR_IMAGE_CONTEXT_DIR = join(REPO_ROOT, 'tools', 'verify', 'emulators', 'trezor-image')
const IMAGE_INPUT_FILES = ['Dockerfile', 'requirements.lock', 'agent.py'] as const

const CACHE_LOCK_TIMEOUT_MS = 10 * 60_000
const IMAGE_BUILD_LOCK_TIMEOUT_MS = 20 * 60_000

export function trezorEmuUrl(model: TrezorModel, arch: TrezorArch): string {
  const internal = TREZOR_INTERNAL_MODELS[model]
  const suffix = arch === 'arm64' ? '-arm' : ''
  return `${TREZOR_EMU_BASE_URL}/${internal}/trezor-emu-core-${internal}-v${TREZOR_FIRMWARE_VERSION}${suffix}`
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Content hash of every build input for the local Trezor runtime image. */
export function trezorRuntimeImageTag(contextDir: string = TREZOR_IMAGE_CONTEXT_DIR): string {
  const hash = createHash('sha256')
  hash.update(`base=${TREZOR_BASE_IMAGE}\n`)
  hash.update(`snapshot=${TREZOR_APT_SNAPSHOT}\n`)
  hash.update(`repo=${TREZOR_FIRMWARE_REPO}\n`)
  hash.update(`commit=${TREZOR_FIRMWARE_COMMIT}\n`)
  for (const name of IMAGE_INPUT_FILES) {
    hash.update(`file=${name}\n`)
    hash.update(readFileSync(join(contextDir, name)))
    hash.update('\n')
  }
  return hash.digest('hex').slice(0, 16)
}

export function trezorRuntimeImageRef(contextDir: string = TREZOR_IMAGE_CONTEXT_DIR): string {
  return `${TREZOR_IMAGE_REPO}:${trezorRuntimeImageTag(contextDir)}`
}

export function trezorFirmwareLabel(model: TrezorModel): string {
  return `trezor-core ${TREZOR_FIRMWARE_VERSION} (${TREZOR_INTERNAL_MODELS[model]}, ${TREZOR_FIRMWARE_COMMIT.slice(0, 8)})`
}

const ManifestSchema = z.object({
  version: z.string(),
  arch: z.enum(TREZOR_ARCHES),
  model: z.string(),
  internalModel: z.string(),
  url: z.string(),
  sha256: z.string(),
  size: z.number().int().positive(),
  downloadedAt: z.string(),
})
type Manifest = z.infer<typeof ManifestSchema>

export interface TrezorEmuCachePaths {
  dir: string
  binary: string
  manifest: string
  /** Held while this (arch, model) is checked or downloaded. Sits beside the target, never inside it. */
  lockDir: string
}

export function trezorEmuCachePaths(cacheDir: string, arch: TrezorArch, model: TrezorModel): TrezorEmuCachePaths {
  const keyDir = join(cacheDir, `core-v${TREZOR_FIRMWARE_VERSION}`)
  const dir = join(keyDir, `linux-${arch}`, model)
  return {
    dir,
    binary: join(dir, 'trezor-emu'),
    manifest: join(dir, 'manifest.json'),
    lockDir: join(keyDir, `.lock-linux-${arch}-${model}`),
  }
}

function publish(file: string, bytes: Buffer | string): void {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temp, bytes)
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

function cachedBinaryStatus(cache: TrezorEmuCachePaths, expected: string): 'ok' | 'missing' | 'mismatch' {
  if (!existsSync(cache.binary)) {
    return 'missing'
  }
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(cache.manifest, 'utf8'))
  } catch {
    return 'mismatch'
  }
  const parsed = parseUnknown(ManifestSchema, manifest)
  return parsed.isOk() && parsed.unwrap().sha256 === expected && sha256Hex(readFileSync(cache.binary)) === expected
    ? 'ok'
    : 'mismatch'
}

export type BinaryFetcher = (url: string) => Promise<Result<Buffer, string>>

export const fetchBinaryOverHttp: BinaryFetcher = async (url) => {
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) })
    if (!response.ok) {
      return Err(`Download ${url} failed with HTTP ${response.status}`)
    }
    return Ok(Buffer.from(await response.arrayBuffer()))
  } catch (error) {
    return Err(`Download ${url} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export interface EnsureTrezorEmuOptions {
  cacheDir: string
  arch: TrezorArch
  model: TrezorModel
  log?: (line: string) => void
  pins?: Readonly<Record<TrezorArch, Readonly<Partial<Record<TrezorModel, string>>>>>
}

/**
 * Returns the host path to the verified Trezor emulator ELF for `(arch, model)`, downloading on miss.
 * Every cache hit and every download is SHA-256 verified against the pin table; corrupted cache files are
 * removed and re-downloaded, and mismatched downloads are refused without caching.
 */
export async function ensureTrezorEmu(
  options: EnsureTrezorEmuOptions,
  fetcher: BinaryFetcher = fetchBinaryOverHttp,
): Promise<Result<string, string>> {
  const log = options.log ?? console.log
  const expected = (options.pins ?? PINNED_TREZOR_EMU_SHA256)[options.arch][options.model]
  if (expected === undefined) {
    return Err(
      `No pinned Trezor emulator SHA-256 for ${options.model} on linux/${options.arch}; refusing to download unpinned binary.`,
    )
  }
  const cache = trezorEmuCachePaths(options.cacheDir, options.arch, options.model)
  mkdirSync(cache.dir, { recursive: true })
  return withLock(cache.lockDir, { identify: processIdentity, timeoutMs: CACHE_LOCK_TIMEOUT_MS }, async () => {
    const found = cachedBinaryStatus(cache, expected)
    if (found === 'ok') {
      return Ok(cache.binary)
    }
    if (found === 'mismatch') {
      log(`Cached ${cache.binary} does not match its pinned SHA-256; removing and re-downloading`)
      rmSync(cache.binary, { force: true })
      rmSync(cache.manifest, { force: true })
    }
    const url = trezorEmuUrl(options.model, options.arch)
    log(`Downloading Trezor emulator ${TREZOR_FIRMWARE_VERSION} (${options.model}) for linux/${options.arch}`)
    const downloaded = await fetcher(url)
    if (downloaded.isErr()) {
      return Err(downloaded.unwrapErr())
    }
    const bytes = downloaded.unwrap()
    const actual = sha256Hex(bytes)
    if (actual !== expected) {
      return Err(
        `Downloaded Trezor emulator for ${options.model} on linux/${options.arch} has SHA-256 ${actual}, not the pinned ${expected}; refusing to cache or run it`,
      )
    }
    const manifest: Manifest = {
      version: TREZOR_FIRMWARE_VERSION,
      arch: options.arch,
      model: options.model,
      internalModel: TREZOR_INTERNAL_MODELS[options.model],
      url,
      sha256: actual,
      size: bytes.byteLength,
      downloadedAt: new Date().toISOString(),
    }
    publish(cache.binary, bytes)
    publish(cache.manifest, `${JSON.stringify(manifest, null, 2)}\n`)
    return Ok(cache.binary)
  })
}

export function trezorDockerArch(
  daemon: DockerDaemon,
  docker: DockerCommandRunner = runDocker,
): Result<TrezorArch, string> {
  const result = docker(['version', '--format', '{{.Server.Arch}}'], daemon)
  const arch = result.stdout.trim()
  const known = TREZOR_ARCHES.find((candidate) => candidate === arch)
  if (known !== undefined) {
    return Ok(known)
  }
  const stderr = result.stderr.trim()
  return Err(
    `Docker reports server platform ${JSON.stringify(arch)}; expected arm64 or amd64${stderr === '' ? '' : ` (docker said: ${stderr})`}`,
  )
}

export interface EnsureTrezorImageOptions {
  cacheDir: string
  arch: TrezorArch
  daemon: DockerDaemon
  contextDir?: string
  log?: (line: string) => void
}

/**
 * Ensures the content-hashed local Trezor runtime image exists on `daemon` for `arch`, building it locally
 * under a per-(arch, tag) lock when absent. Never publishes.
 */
export async function ensureTrezorRuntimeImage(
  options: EnsureTrezorImageOptions,
  docker: DockerCommandRunner = runDocker,
): Promise<Result<string, string>> {
  const log = options.log ?? console.log
  const contextDir = options.contextDir ?? TREZOR_IMAGE_CONTEXT_DIR
  const tag = trezorRuntimeImageTag(contextDir)
  const imageRef = `${TREZOR_IMAGE_REPO}:${tag}`
  mkdirSync(options.cacheDir, { recursive: true })
  const lockDir = join(options.cacheDir, `.lock-image-${options.arch}-${tag}`)
  return withLock(lockDir, { identify: processIdentity, timeoutMs: IMAGE_BUILD_LOCK_TIMEOUT_MS }, async () => {
    const inspected = docker(['image', 'inspect', '--format', '{{.Architecture}}', imageRef], options.daemon)
    if (inspected.error === null && inspected.status === 0 && inspected.stdout.trim() === options.arch) {
      return Ok(imageRef)
    }
    log(`Building local Trezor runtime image ${imageRef} for linux/${options.arch}`)
    const built = docker(
      [
        'build',
        '--platform',
        `linux/${options.arch}`,
        '--build-arg',
        `BASE_IMAGE=${TREZOR_BASE_IMAGE}`,
        '--build-arg',
        `APT_SNAPSHOT=${TREZOR_APT_SNAPSHOT}`,
        '--build-arg',
        `TREZOR_FIRMWARE_REPO=${TREZOR_FIRMWARE_REPO}`,
        '--build-arg',
        `TREZOR_FIRMWARE_COMMIT=${TREZOR_FIRMWARE_COMMIT}`,
        '-t',
        imageRef,
        contextDir,
      ],
      options.daemon,
    )
    if (built.error !== null || built.status !== 0) {
      const detail = (
        built.stderr !== '' ? built.stderr : built.stdout !== '' ? built.stdout : (built.error ?? 'docker build failed')
      ).trim()
      return Err(`Could not build Trezor runtime image ${imageRef}: ${detail.slice(-400)}`)
    }
    return Ok(imageRef)
  })
}
